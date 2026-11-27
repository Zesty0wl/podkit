#!/usr/bin/env python3
"""
Export a Docker PodKit (Flask) instance into a migration bundle for PodKit on Cloudflare.

Run it INSIDE the old container, which already has Python 3.11, duckdb and cryptography:

    docker exec -i <container> python - --out /var/lib/podkit/podkit-export < tools/migrate/export.py

It only reads the data directory. podkit.db is copied with SQLite's online-backup API (safe while the
app is running, WAL included) and stats_duckdb.db is opened read-only. Nothing in the data directory
is changed apart from the bundle directory it writes.

The bundle (see MIGRATING.md for the full format):

    manifest.json          format/app/schema versions, counts, show, checksums, warnings
    podcast.json           the show row, in the new column names (UTC timestamps)
    settings.json          integration settings; decrypted secrets in a separate "secrets" list
    episodes.jsonl         one JSON object per line
    users.jsonl            no password hashes (users set a password from a one-time link)
    api_tokens.jsonl       SHA-256 hashes, unchanged, so MCP clients keep working
    zen_responses.jsonl, zen_prompts.jsonl, social_posts.jsonl, youtube_videos.jsonl
    downloads.jsonl.gz     every DuckDB download row in the new column set, timestamps in UTC
    media.jsonl            every file under media/: key, size, mtime, sha256, content type

Time zones (evidence in MIGRATING.md, "How times are converted"):
  * created_at/updated_at/last_login/last_used_at and YouTube video dates are UTC (datetime.utcnow()).
  * downloads.timestamp in DuckDB, social_post.scheduled_at/posted_at and the youtube settings
    timestamps are container-local wall-clock time (TZ=Europe/London): converted to UTC here.
  * episode.published_at is mixed ("publish now" = UTC, scheduled = local) but the old feed always
    printed it as +0000, so for episodes already out it is kept verbatim (with a Z) and every
    <pubDate> stays identical. Episodes still waiting to go live are converted from local time, so
    they (and their social posts) are released at the same moment the old scheduler would have.

A delta export (--since) only contains rows that can change after the main import: download rows,
social posts and YouTube videos. Use it right after cut-over to catch up.

Standard library only, plus duckdb (stats) and cryptography (secrets), both already in the image.
"""

import argparse
import base64
import datetime as dt
import gzip
import hashlib
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import time

FORMAT = 'podkit-export'
FORMAT_VERSION = 1
UTC = dt.timezone.utc
DEFAULT_APP_SECRET = 'dev-secret-key-change-in-production'

# Settings that hold secrets in plaintext in the old app (everything else is in *_enc fields).
PLAINTEXT_SECRET_KEYS = ('podcastindex_api_key', 'podcastindex_api_secret')
# Settings documents that are not carried over (the new app has no equivalent).
DROPPED_SETTINGS = ('cloudflare',)
# youtube settings fields written with datetime.now() (local time).
YOUTUBE_LOCAL_TIME_FIELDS = ('last_sync_at', 'last_error_at', 'last_auth_check_at', 'auth_lost_at')

CONTENT_TYPES = {
    '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.aac': 'audio/aac',
    '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.flac': 'audio/flac',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
    '.gif': 'image/gif', '.svg': 'image/svg+xml', '.avif': 'image/avif',
    '.vtt': 'text/vtt', '.srt': 'application/x-subrip', '.txt': 'text/plain; charset=utf-8',
    '.json': 'application/json', '.html': 'text/html; charset=utf-8', '.pdf': 'application/pdf',
}
SKIP_MEDIA_SUFFIXES = ('.tmp', '.part', '.partial', '.swp', '.DS_Store')


def log(msg):
    print(msg, file=sys.stderr, flush=True)


# ---------------------------------------------------------------------------
# Time zones
# ---------------------------------------------------------------------------

def _last_sunday(year, month):
    d = dt.date(year, month + 1, 1) - dt.timedelta(days=1) if month < 12 else dt.date(year, 12, 31)
    return d - dt.timedelta(days=(d.weekday() + 1) % 7)


class Zone:
    """local<->UTC conversion. Uses zoneinfo when the tz database is present; for Europe/London it
    falls back to the EU summer-time rule (in force since 1996), so the script works on a bare
    python:alpine image without tzdata."""

    def __init__(self, name):
        self.name = name
        self.zi = None
        try:
            from zoneinfo import ZoneInfo
            self.zi = ZoneInfo(name)
        except Exception:
            if name in ('UTC', 'Etc/UTC', 'GMT', 'Etc/GMT', 'Z'):
                self.rule = 'utc'
            elif name in ('Europe/London', 'GB', 'Europe/Belfast', 'Europe/Jersey', 'Europe/Guernsey', 'Europe/Isle_of_Man'):
                self.rule = 'uk'
            else:
                raise SystemExit(f'No time zone database for {name!r}. Install tzdata (pip install tzdata) or pass --timezone.')

    # EU rule: summer time from 01:00 UTC on the last Sunday of March to 01:00 UTC on the last Sunday of October.
    def _uk_window(self, year):
        start = dt.datetime.combine(_last_sunday(year, 3), dt.time(1, 0))
        end = dt.datetime.combine(_last_sunday(year, 10), dt.time(1, 0))
        return start, end  # naive UTC

    def utc_to_local(self, utc_naive):
        if self.zi:
            return utc_naive.replace(tzinfo=UTC).astimezone(self.zi).replace(tzinfo=None)
        if self.rule == 'utc':
            return utc_naive
        start, end = self._uk_window(utc_naive.year)
        return utc_naive + (dt.timedelta(hours=1) if start <= utc_naive < end else dt.timedelta(0))

    def local_to_utc(self, local_naive, fold=0):
        if self.zi:
            return local_naive.replace(tzinfo=self.zi, fold=fold).astimezone(UTC).replace(tzinfo=None)
        if self.rule == 'utc':
            return local_naive
        start, end = self._uk_window(local_naive.year)
        # Local wall-clock boundaries: spring gap [01:00, 02:00), autumn overlap [01:00, 02:00).
        gap_start, gap_end = start, start + dt.timedelta(hours=1)
        ov_start, ov_end = end, end + dt.timedelta(hours=1)
        if gap_end <= local_naive < ov_start:
            bst = True
        elif ov_start <= local_naive < ov_end:
            bst = fold == 0
        elif gap_start <= local_naive < gap_end:
            bst = fold == 1  # non-existent time: PEP 495 semantics
        else:
            bst = False
        return local_naive - (dt.timedelta(hours=1) if bst else dt.timedelta(0))

    def is_ambiguous(self, local_naive):
        return self.local_to_utc(local_naive, 0) != self.local_to_utc(local_naive, 1)


def parse_dt(value):
    """SQLite/DuckDB datetime (str or datetime) -> naive datetime, or None."""
    if value is None or value == '':
        return None
    if isinstance(value, dt.datetime):
        d = value
    elif isinstance(value, dt.date):
        d = dt.datetime.combine(value, dt.time())
    else:
        s = str(value).strip().replace('Z', '+00:00')
        try:
            d = dt.datetime.fromisoformat(s)
        except ValueError:
            try:
                d = dt.datetime.strptime(s[:19], '%Y-%m-%d %H:%M:%S')
            except ValueError:
                return None
    if d.tzinfo is not None:
        d = d.astimezone(UTC).replace(tzinfo=None)
    return d


def iso_z(d):
    return d.replace(microsecond=0).isoformat() + 'Z' if d else None


def utc_iso(value):
    """A value the old app wrote with utcnow(): keep the instant, add the Z."""
    return iso_z(parse_dt(value))


def local_iso(value, zone):
    """A value the old app wrote with now() (container-local time): convert to UTC."""
    d = parse_dt(value)
    if d is None:
        return None
    if isinstance(value, str) and ('+' in value[10:] or value.endswith('Z')):
        return iso_z(d)  # already had an offset
    return iso_z(zone.local_to_utc(d))


# ---------------------------------------------------------------------------
# Secrets: Fernet keyed from sha256(APP_SECRET_KEY), stored url-safe-base64 encoded once more
# (app/cloudflare_service.py: _get_fernet / encrypt_token / decrypt_token).
# ---------------------------------------------------------------------------

class SecretBox:
    def __init__(self, secret_key):
        self.fernet = None
        self.error = None
        if not secret_key:
            self.error = 'APP_SECRET_KEY is not set'
            return
        try:
            from cryptography.fernet import Fernet
        except Exception as e:  # pragma: no cover - the image always has it
            self.error = f'cryptography is not installed ({e})'
            return
        key = hashlib.sha256(secret_key.encode()).digest()
        self.fernet = Fernet(base64.urlsafe_b64encode(key))

    def decrypt(self, stored):
        if not stored:
            return ''
        if not self.fernet:
            raise ValueError(self.error)
        return self.fernet.decrypt(base64.urlsafe_b64decode(stored.encode())).decode()


# ---------------------------------------------------------------------------
# SQLite helpers (tolerate older schema versions: missing tables or columns)
# ---------------------------------------------------------------------------

def snapshot_sqlite(path, tmp_dir):
    """Consistent copy of a live SQLite database (WAL included) via the online-backup API."""
    src = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=30)
    fd, copy = tempfile.mkstemp(prefix='podkit-db-', suffix='.sqlite', dir=tmp_dir)
    os.close(fd)
    dst = sqlite3.connect(copy)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    return copy


def table_exists(conn, table):
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone() is not None


def columns(conn, table):
    return {r[1] for r in conn.execute(f'PRAGMA table_info("{table}")')}


def select_rows(conn, table, order='id'):
    """All rows of a table as dicts; [] if the table doesn't exist."""
    if not table_exists(conn, table):
        return []
    conn.row_factory = sqlite3.Row
    cols = columns(conn, table)
    order_sql = f' ORDER BY "{order}"' if order in cols else ''
    rows = [dict(r) for r in conn.execute(f'SELECT * FROM "{table}"{order_sql}')]
    conn.row_factory = None
    return rows


def schema_version(conn):
    try:
        r = conn.execute('SELECT MAX(version) FROM schema_migrations').fetchone()
        return int(r[0]) if r and r[0] is not None else 0
    except sqlite3.Error:
        return 0


def jload(text, fallback):
    if text is None or text == '':
        return fallback
    if isinstance(text, (dict, list)):
        return text
    try:
        v = json.loads(text)
        return v if isinstance(v, type(fallback)) else fallback
    except (TypeError, ValueError):
        return fallback


def b(v):
    return 1 if v in (1, True, '1', 'true', 'True') else 0


def s(v, default=''):
    return default if v is None else str(v)


def n(v):
    if v is None or v == '':
        return None
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------------------
# Bundle writer
# ---------------------------------------------------------------------------

class Bundle:
    def __init__(self, out_dir):
        self.dir = out_dir
        self.files = {}
        os.makedirs(out_dir, exist_ok=True)
        try:
            os.chmod(out_dir, 0o700)
        except OSError:
            pass

    def _finish(self, name, rows):
        path = os.path.join(self.dir, name)
        h = hashlib.sha256()
        with open(path, 'rb') as f:
            for chunk in iter(lambda: f.read(1 << 20), b''):
                h.update(chunk)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        self.files[name] = {'sha256': h.hexdigest(), 'bytes': os.path.getsize(path), 'rows': rows}

    def write_json(self, name, obj):
        with open(os.path.join(self.dir, name), 'w', encoding='utf-8') as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
            f.write('\n')
        self._finish(name, None)

    def write_jsonl(self, name, rows):
        count = 0
        opener = gzip.open if name.endswith('.gz') else open
        with opener(os.path.join(self.dir, name), 'wt', encoding='utf-8') as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False, separators=(',', ':')))
                f.write('\n')
                count += 1
        self._finish(name, count)
        return count

    def remove(self, name):
        p = os.path.join(self.dir, name)
        if os.path.exists(p):
            os.remove(p)


# ---------------------------------------------------------------------------
# Exporters
# ---------------------------------------------------------------------------

def export_podcast(row, zone, media_dir, warnings):
    if not row:
        raise SystemExit('No podcast row in podkit.db; is this a PodKit data directory?')
    artwork = row.get('artwork_path') or None
    artwork_version = file_mtime(media_dir, artwork)
    return {
        'title': s(row.get('title'), 'My Podcast'),
        'description': s(row.get('description')),
        'author': s(row.get('author')),
        'email': s(row.get('email')),
        'website_url': s(row.get('website_url')),
        'language': s(row.get('language'), 'en') or 'en',
        'copyright': s(row.get('copyright')),
        'artwork_key': artwork,
        'artwork_version': artwork_version,
        'explicit': b(row.get('explicit')),
        'categories': jload(row.get('categories'), []),
        'base_url': s(row.get('base_url')).rstrip('/'),
        'guid': row.get('guid') or None,
        'podcast_type': row.get('podcast_type') if row.get('podcast_type') in ('episodic', 'serial') else 'episodic',
        'podtrac_enabled': b(row.get('podtrac_enabled')),
        'podtrac_prefix': s(row.get('podtrac_prefix'), 'https://dts.podtrac.com/redirect.mp3/'),
        'op3_enabled': b(row.get('op3_enabled')),
        'op3_prefix': s(row.get('op3_prefix'), 'https://op3.dev/e/'),
        'setup_completed': 1,
        'description_footer': s(row.get('description_footer')),
        'feed_redirect_enabled': b(row.get('feed_redirect_enabled')),
        'feed_redirect_url': s(row.get('feed_redirect_url')),
        'feed_redirect_type': n(row.get('feed_redirect_type')) or 301,
        'new_feed_url_enabled': b(row.get('new_feed_url_enabled')),
        'new_feed_url': s(row.get('new_feed_url')),
        'funding_url': s(row.get('funding_url')),
        'funding_text': s(row.get('funding_text')),
        'location_name': s(row.get('location_name')),
        'location_geo': s(row.get('location_geo')),
        'location_osm': s(row.get('location_osm')),
        'persons': jload(row.get('persons'), []),
        'timezone': zone.name,
        'website_theme': s(row.get('website_theme'), 'classic') or 'classic',
        'created_at': utc_iso(row.get('created_at')),
        'updated_at': utc_iso(row.get('updated_at')),
    }


def file_mtime(media_dir, rel):
    """The ?v= cache-buster the old feed put on artwork URLs (int(os.path.getmtime))."""
    if not rel:
        return None
    try:
        return int(os.path.getmtime(os.path.join(media_dir, rel)))
    except OSError:
        return None


def export_settings(raw, secrets_box, zone, warnings):
    settings = jload(raw, {})
    secrets = []
    dropped = {}

    for key in DROPPED_SETTINGS:
        if key in settings:
            doc = settings.pop(key)
            if isinstance(doc, dict):
                dropped[key] = {k: v for k, v in doc.items() if k not in ('api_token',) and not k.endswith('_enc')}
            else:
                dropped[key] = None

    def walk(obj, path):
        if not isinstance(obj, dict):
            return
        for k in list(obj.keys()):
            v = obj[k]
            if isinstance(v, dict):
                walk(v, path + [k])
            elif k.endswith('_enc') and isinstance(v, str):
                del obj[k]
                if not v:
                    continue
                name = '.'.join(path + [k[:-4]])
                try:
                    secrets.append({'path': path + [k], 'name': name, 'value': secrets_box.decrypt(v)})
                except Exception as e:
                    why = secrets_box.error or f'{type(e).__name__}: wrong {"secret key" if type(e).__name__ == "InvalidToken" else "value"}'
                    warnings.append(f'Could not decrypt {name} ({why}); it was not exported. Re-enter it after the import.')

    walk(settings, [])

    for key in PLAINTEXT_SECRET_KEYS:
        if key in settings:
            v = settings.pop(key)
            if v:
                secrets.append({'path': [key], 'name': key, 'value': str(v)})

    # AssemblyAI key that only lives in the container environment (older installs).
    env_aai = os.environ.get('ASSEMBLYAI_API_KEY', '')
    if env_aai and not any(x['name'] == 'ai_settings.assemblyai_api_key' for x in secrets):
        secrets.append({'path': ['ai_settings', 'assemblyai_api_key_enc'], 'name': 'ai_settings.assemblyai_api_key', 'value': env_aai})

    yt = settings.get('youtube')
    if isinstance(yt, dict):
        for f in YOUTUBE_LOCAL_TIME_FIELDS:
            if yt.get(f):
                yt[f] = local_iso(yt[f], zone)

    return {'settings': settings, 'secrets': secrets, 'dropped': dropped}


def export_users(rows):
    out = []
    for r in rows:
        role = r.get('role') if r.get('role') in ('admin', 'editor', 'report') else 'report'
        username = s(r.get('username')).strip()
        if not username:
            continue
        out.append({
            'id': r['id'],
            'username': username,
            'email': (s(r.get('email')).strip() or f'{username}@localhost'),
            'role': role,
            'is_active': b(r.get('is_active', 1)),
            'last_login_at': utc_iso(r.get('last_login')),
            'created_at': utc_iso(r.get('created_at')),
            'created_by': n(r.get('created_by')),
        })
    return out


def export_api_tokens(rows):
    return [{
        'id': r['id'],
        'user_id': n(r.get('user_id')),
        'name': s(r.get('name'), 'MCP token'),
        'token_hash': s(r.get('token_hash')).lower(),
        'token_prefix': s(r.get('token_prefix')),
        'read_only': b(r.get('read_only')),
        'revoked': b(r.get('revoked')),
        'last_used_at': utc_iso(r.get('last_used_at')),
        'created_at': utc_iso(r.get('created_at')),
    } for r in rows if r.get('token_hash')]


def episode_guid(r, base_url):
    # Same fallback as the old feed (app/rss.py): permalink when the row has no GUID.
    return r.get('guid') or f"{base_url}/episode/{r.get('slug') or r['id']}"


def export_episodes(rows, base_url, zone, media_dir, warnings, now_local):
    out = []
    for r in rows:
        status = r.get('status') if r.get('status') in ('draft', 'scheduled', 'published', 'archived') else 'draft'
        pub = parse_dt(r.get('published_at'))
        if pub is not None and status == 'scheduled' and pub > now_local:
            # Not live yet: the old scheduler releases it when this LOCAL time arrives
            # (app/scheduler.py compares with datetime.now()), so convert to that real instant. Its
            # social posts (scheduled_at, also local) shift with it and still go out together.
            published_at = iso_z(zone.local_to_utc(pub))
            if published_at != iso_z(pub):
                warnings.append(
                    f"Episode {r['id']} ({r.get('slug')}) is scheduled for {pub:%Y-%m-%d %H:%M} {zone.name} time; "
                    f"imported as {published_at}, the same moment. Its feed pubDate will read {published_at[11:16]} +0000 "
                    f"instead of the {pub:%H:%M} +0000 the old feed would have shown.")
        else:
            # Already live: kept verbatim. The old feed printed this naive value as "+0000", so every
            # <pubDate> stays identical.
            published_at = iso_z(pub)
        ep_type = r.get('episode_type') if r.get('episode_type') in ('full', 'trailer', 'bonus') else 'full'
        artwork = r.get('artwork_path') or None
        meta = {}
        v = file_mtime(media_dir, artwork)
        if v:
            meta['artwork_version'] = v
        speakers = jload(r.get('transcript_speakers'), {})
        out.append({
            'id': r['id'],
            'title': s(r.get('title'), f"Episode {r['id']}"),
            'slug': s(r.get('slug')) or f"episode-{r['id']}",
            'guid': episode_guid(r, base_url),
            'description': s(r.get('description')),
            'audio_key': r.get('audio_file_path') or None,
            'audio_size': n(r.get('audio_file_size')) or 0,
            'audio_mime_type': s(r.get('audio_mime_type'), 'audio/mpeg') or 'audio/mpeg',
            'duration_seconds': n(r.get('duration_seconds')) or 0,
            'artwork_key': artwork,
            'transcript_key': r.get('transcript_path') or None,
            'episode_number': n(r.get('episode_number')),
            'season_number': n(r.get('season_number')),
            'episode_type': ep_type,
            'explicit': b(r.get('explicit')),
            'status': status,
            'published_at': published_at,
            'transcript_job_id': r.get('transcript_job_id') or None,
            'transcript_job_status': s(r.get('transcript_job_status')),
            'transcript_speakers': speakers,
            'soundbites': jload(r.get('soundbites'), []),
            'persons': jload(r.get('persons'), []),
            'location_name': s(r.get('location_name')),
            'location_geo': s(r.get('location_geo')),
            'location_osm': s(r.get('location_osm')),
            'meta': meta,
            'created_at': utc_iso(r.get('created_at')),
            'updated_at': utc_iso(r.get('updated_at')),
        })
    return out


def export_zen_responses(rows):
    return [{
        'id': r['id'],
        'response_type': s(r.get('response_type'), 'unknown'),
        'prompt_summary': s(r.get('prompt_summary')),
        'response_text': s(r.get('response_text')),
        'model_used': s(r.get('model_used')),
        'prompt_tokens': n(r.get('prompt_tokens')) or 0,
        'completion_tokens': n(r.get('completion_tokens')) or 0,
        'total_tokens': n(r.get('total_tokens')) or 0,
        'created_at': utc_iso(r.get('created_at')),
    } for r in rows]


def export_zen_prompts(rows):
    return [{
        'prompt_type': s(r.get('prompt_type')),
        'prompt_text': s(r.get('prompt_text')),
        'updated_at': utc_iso(r.get('updated_at')),
    } for r in rows if r.get('prompt_type')]


SOCIAL_STATUSES = ('draft', 'scheduled', 'publishing', 'posted', 'failed', 'cancelled')


def export_social_posts(rows, zone):
    return [{
        'id': r['id'],
        'episode_id': n(r.get('episode_id')),
        'platform': s(r.get('platform')),
        'text': s(r.get('text')),
        'comment_text': s(r.get('comment_text')),
        'include_artwork': b(r.get('include_artwork', 1)),
        'status': r.get('status') if r.get('status') in SOCIAL_STATUSES else 'draft',
        'source': s(r.get('source'), 'manual') or 'manual',
        'publisher': s(r.get('publisher'), 'omnipost') or 'omnipost',
        'omnipost_account_id': r.get('omnipost_account_id') or None,
        'omnipost_account_name': s(r.get('omnipost_account_name')),
        'omnipost_post_id': r.get('omnipost_post_id') or None,
        'publish_attempt': n(r.get('publish_attempt')) or 1,
        'publish_batch_id': r.get('publish_batch_id') or None,
        'first_reply_status': s(r.get('first_reply_status')),
        'first_reply_url': s(r.get('first_reply_url')),
        'scheduled_at': local_iso(r.get('scheduled_at'), zone),  # server-local (models.py)
        'posted_at': local_iso(r.get('posted_at'), zone),        # datetime.now()
        'post_url': s(r.get('post_url')),
        'error': s(r.get('error')),
        'created_at': utc_iso(r.get('created_at')),
        'updated_at': utc_iso(r.get('updated_at')),
    } for r in rows if n(r.get('episode_id')) is not None]


def export_youtube_videos(rows):
    out = []
    for r in rows:
        st = r.get('synced_through')
        st = parse_dt(st).date().isoformat() if st else None
        out.append({
            'video_id': s(r.get('video_id')),
            'title': s(r.get('title')),
            'published_at': utc_iso(r.get('published_at')),  # from the YouTube API (UTC)
            'duration_seconds': n(r.get('duration_seconds')) or 0,
            'episode_id': n(r.get('episode_id')),
            'match_source': s(r.get('match_source')),
            'synced_through': st,
            'total_views': n(r.get('total_views')) or 0,
            'updated_at': utc_iso(r.get('updated_at')),
        })
    return out


# ---------------------------------------------------------------------------
# DuckDB downloads
# ---------------------------------------------------------------------------

DUCK_COLUMNS = ('id', 'timestamp', 'date', 'hour', 'filename', 'episode_slug', 'episode_guid', 'ip_address',
                'country_code', 'country_name', 'city', 'user_agent', 'referrer', 'platform', 'device_type',
                'device_name', 'bytes_start', 'bytes_end', 'bytes_total', 'bytes_downloaded',
                'is_unique_download', 'is_complete_download', 'is_metadata_request')


def id_expr(cols):
    """The row id: the `id` column where the table has one, otherwise DuckDB's built-in rowid. The
    live PodKit `downloads` table has no id column; it is append-only, so rowid keeps rows in insert
    order and stays stable between a full export and a later --since export."""
    return '"id"' if 'id' in cols else '(rowid + 1)'  # rowid starts at 0; ids start at 1


def duck_select(cols):
    return ', '.join(
        (f'{id_expr(cols)} AS "id"' if c == 'id' else f'"{c}"') if (c in cols or c == 'id') else f'NULL AS "{c}"'
        for c in DUCK_COLUMNS
    )


def open_duckdb(path, attempts=30):
    import duckdb
    last = None
    for i in range(attempts):
        try:
            return duckdb.connect(path, read_only=True)
        except Exception as e:  # the app holds a write lock for a moment every minute
            last = e
            time.sleep(min(2.0, 0.2 * (i + 1)))
    raise SystemExit(f'Could not open {path} read-only: {last}')


def duck_columns(con):
    return {r[0] for r in con.execute(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'downloads'").fetchall()}


class EpisodeIndex:
    def __init__(self, episodes):
        self.by_guid = {e['guid']: e['id'] for e in episodes}
        self.by_slug = {e['slug']: e['id'] for e in episodes}
        self.by_file = {e['audio_key']: e['id'] for e in episodes if e['audio_key']}

    def lookup(self, guid, slug, filename):
        return self.by_guid.get(guid) or self.by_slug.get(slug) or self.by_file.get(filename)


def download_rows(con, cols, zone, index, since_local, stats):
    """Media (non-YouTube) rows in id order, converted to the new schema. Local -> UTC with DST
    disambiguation: rows are appended in time order, so inside the repeated autumn hour a jump
    backwards means the clocks have gone back."""
    idx = id_expr(cols)
    sel = duck_select(cols)
    where = "platform IS DISTINCT FROM 'youtube'"
    params = []
    if since_local is not None:
        r = con.execute(f'SELECT MIN({idx}) FROM downloads WHERE {where} AND timestamp >= ?', [since_local]).fetchone()
        if r[0] is None:
            return
        where += f' AND {idx} >= ?'
        params.append(r[0])
    cur = con.execute(f'SELECT {sel} FROM downloads WHERE {where} ORDER BY {idx}', params)
    fold_state = {}
    while True:
        batch = cur.fetchmany(10000)
        if not batch:
            break
        for row in batch:
            d = dict(zip(DUCK_COLUMNS, row))
            ts = parse_dt(d['timestamp'])
            if ts is None:
                stats['skipped'] += 1
                continue
            fold = 0
            if zone.is_ambiguous(ts):
                st = fold_state.setdefault(ts.date(), {'max': ts, 'switched': False})
                if not st['switched'] and ts < st['max'] - dt.timedelta(minutes=10):
                    st['switched'] = True
                st['max'] = max(st['max'], ts)
                fold = 1 if st['switched'] else 0
                stats['ambiguous'] += 1
            utc = zone.local_to_utc(ts, fold)
            local = zone.utc_to_local(utc)
            stats['media'] += 1
            yield convert_download(d, utc, local.date().isoformat(), local.hour, index, 'media', 1, d['id'])


def youtube_rows(con, cols, zone, index, youtube_from, stats):
    """YouTube views: one row per view, as in DuckDB (source 'youtube', views 1, filename
    'youtube:<video id>', which the new YouTube sync replaces by video and date range). Their date is
    the YouTube (Pacific) day and the time of day is synthetic, so date/hour are kept as they are."""
    if 'platform' not in cols:
        return
    sel = duck_select(cols)
    where = "platform = 'youtube'"
    params = []
    if youtube_from is not None:
        where += ' AND date >= CAST(? AS DATE)'
        params.append(youtube_from)
    cur = con.execute(f'SELECT {sel} FROM downloads WHERE {where} ORDER BY {id_expr(cols)}', params)
    while True:
        batch = cur.fetchmany(10000)
        if not batch:
            break
        for row in batch:
            d = dict(zip(DUCK_COLUMNS, row))
            ts = parse_dt(d['timestamp'])
            day = d['date'].isoformat() if hasattr(d['date'], 'isoformat') else str(d['date'])
            utc = zone.local_to_utc(ts) if ts else dt.datetime.fromisoformat(day)
            stats['youtube_views'] += 1
            stats['youtube_rows'] += 1
            yield convert_download(d, utc, day, int(d['hour'] or 0), index, 'youtube', 1, None)


def convert_download(d, utc, day, hour, index, source, views, legacy_id):
    guid = d.get('episode_guid') or None
    slug = d.get('episode_slug') or None
    filename = s(d.get('filename'))
    out = {
        'ts': iso_z(utc),
        'date': day,
        'hour': hour,
        'episode_id': index.lookup(guid, slug, filename),
        'episode_guid': guid,
        'episode_slug': slug,
        'filename': filename,
        'ip': s(d.get('ip_address')),
        'country_code': s(d.get('country_code')),
        'country_name': s(d.get('country_name')),
        'city': s(d.get('city')),
        'user_agent': s(d.get('user_agent')),
        'referrer': s(d.get('referrer')),
        'platform': s(d.get('platform'), 'other') or 'other',
        'device_type': s(d.get('device_type'), 'unknown') or 'unknown',
        'device_name': s(d.get('device_name')),
        'bytes_start': n(d.get('bytes_start')) or 0,
        'bytes_end': n(d.get('bytes_end')) or 0,
        'bytes_total': n(d.get('bytes_total')) or 0,
        'bytes_downloaded': n(d.get('bytes_downloaded')) or 0,
        'is_unique': b(d.get('is_unique_download')),
        'is_complete': b(d.get('is_complete_download')),
        'is_metadata': b(d.get('is_metadata_request')),
        'source': source,
        'views': views,
    }
    if legacy_id is not None:
        out['lid'] = int(legacy_id)
    return out


# ---------------------------------------------------------------------------
# Media inventory
# ---------------------------------------------------------------------------

def load_previous_media(out_dir):
    prev = {}
    p = os.path.join(out_dir, 'media.jsonl')
    if os.path.exists(p):
        with open(p, encoding='utf-8') as f:
            for line in f:
                try:
                    r = json.loads(line)
                    prev[r['key']] = r
                except (ValueError, KeyError):
                    pass
    return prev


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(4 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def media_inventory(media_dir, out_dir, do_hash, referenced, stats):
    prev = load_previous_media(out_dir)
    out_abs = os.path.abspath(out_dir)
    entries = []
    for root, dirs, files in os.walk(media_dir):
        dirs[:] = sorted(d for d in dirs if not d.startswith('.') and os.path.abspath(os.path.join(root, d)) != out_abs)
        for name in sorted(files):
            if name.startswith('.') or name.endswith(SKIP_MEDIA_SUFFIXES):
                continue
            full = os.path.join(root, name)
            if os.path.islink(full) or not os.path.isfile(full):
                continue
            key = os.path.relpath(full, media_dir).replace(os.sep, '/')
            st = os.stat(full)
            ext = os.path.splitext(name)[1].lower()
            entry = {'key': key, 'size': st.st_size, 'mtime': int(st.st_mtime),
                     'content_type': CONTENT_TYPES.get(ext, 'application/octet-stream'),
                     'referenced': key in referenced}
            old = prev.get(key)
            if old and old.get('size') == entry['size'] and old.get('mtime') == entry['mtime'] and old.get('sha256'):
                entry['sha256'] = old['sha256']
                stats['hash_reused'] += 1
            elif do_hash:
                entry['sha256'] = sha256_file(full)
                stats['hashed'] += 1
            stats['files'] += 1
            stats['bytes'] += st.st_size
            entries.append(entry)
    return entries


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def read_app_version(path='/app/app/version.py'):
    # Read the file rather than importing it: importing the app package would start the Flask app
    # (and run its schema migrations).
    import re
    try:
        with open(path, encoding='utf-8') as f:
            m = re.search(r'__version__\s*=\s*[\'"]([^\'"]+)', f.read())
        return m.group(1) if m else 'unknown'
    except OSError:
        return 'unknown'


def parse_args(argv):
    p = argparse.ArgumentParser(description='Export a Docker PodKit instance for PodKit on Cloudflare.')
    p.add_argument('--data-dir', default=os.environ.get('DATA_PATH', '/var/lib/podkit'),
                   help='PodKit data directory (default: $DATA_PATH or /var/lib/podkit)')
    p.add_argument('--out', help='Bundle directory to write (default: <data-dir>/podkit-export, or podkit-export-delta for --since)')
    p.add_argument('--since', help='Delta export: only rows that changed at or after this ISO time (UTC unless it has an offset)')
    p.add_argument('--timezone', default=os.environ.get('TZ') or 'Europe/London',
                   help='Time zone the container ran in (default: $TZ or Europe/London)')
    p.add_argument('--secret-key-env', default='APP_SECRET_KEY', help='Environment variable holding the app secret key')
    p.add_argument('--no-secrets', action='store_true', help='Do not decrypt or export any secrets')
    p.add_argument('--app-dir', default='/app', help='Where the old app code is (default: /app in the container)')
    p.add_argument('--no-hash', action='store_true', help='Skip SHA-256 of media files (size + mtime only)')
    p.add_argument('--no-media', action='store_true', help='Skip the media inventory')
    p.add_argument('--now', help=argparse.SUPPRESS)  # tests: fixed "now" (UTC ISO)
    return p.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    data_dir = os.path.abspath(args.data_dir)
    db_path = os.path.join(data_dir, 'podkit.db')
    duck_path = os.path.join(data_dir, 'stats_duckdb.db')
    media_dir = os.path.join(data_dir, 'media')
    if not os.path.exists(db_path):
        raise SystemExit(f'{db_path} not found. Pass --data-dir.')
    delta = bool(args.since)
    out_dir = os.path.abspath(args.out or os.path.join(data_dir, 'podkit-export-delta' if delta else 'podkit-export'))
    if out_dir == data_dir or out_dir == media_dir:
        raise SystemExit('--out must be a new directory, not the data or media directory.')

    zone = Zone(args.timezone)
    now_utc = parse_dt(args.now) if args.now else dt.datetime.now(UTC).replace(tzinfo=None)
    now_local = zone.utc_to_local(now_utc)
    since_utc = parse_dt(args.since) if delta else None
    if delta and since_utc is None:
        raise SystemExit(f'--since {args.since!r} is not an ISO date-time')

    warnings = []
    bundle = Bundle(out_dir)
    for stale in ('podcast.json', 'settings.json', 'episodes.jsonl', 'users.jsonl', 'api_tokens.jsonl',
                  'zen_responses.jsonl', 'zen_prompts.jsonl', 'social_posts.jsonl', 'youtube_videos.jsonl',
                  'downloads.jsonl.gz', 'manifest.json'):
        bundle.remove(stale)

    started = time.time()
    snap = snapshot_sqlite(db_path, out_dir)
    try:
        con = sqlite3.connect(snap)
        schema = schema_version(con)
        podcast_row = (select_rows(con, 'podcast') or [None])[0]
        podcast = export_podcast(podcast_row, zone, media_dir, warnings)
        base_url = podcast['base_url']
        episodes = export_episodes(select_rows(con, 'episode'), base_url, zone, media_dir, warnings, now_local)
        counts = {}

        if not delta:
            bundle.write_json('podcast.json', podcast)
            # Same fallback as the old app (app/config.py), so a container without APP_SECRET_KEY still works.
            box = SecretBox(None if args.no_secrets else os.environ.get(args.secret_key_env) or DEFAULT_APP_SECRET)
            if args.no_secrets:
                box.error = 'secrets export disabled (--no-secrets)'
            settings = export_settings(podcast_row.get('settings'), box, zone, warnings)
            bundle.write_json('settings.json', settings)
            counts['secrets'] = len(settings['secrets'])
            counts['episodes'] = bundle.write_jsonl('episodes.jsonl', episodes)
            users = export_users(select_rows(con, 'user'))
            counts['users'] = bundle.write_jsonl('users.jsonl', users)
            counts['api_tokens'] = bundle.write_jsonl('api_tokens.jsonl', export_api_tokens(select_rows(con, 'api_token')))
            counts['zen_responses'] = bundle.write_jsonl('zen_responses.jsonl', export_zen_responses(select_rows(con, 'zen_response')))
            counts['zen_prompts'] = bundle.write_jsonl('zen_prompts.jsonl', export_zen_prompts(select_rows(con, 'zen_prompt')))
            social = select_rows(con, 'social_post')
            videos = select_rows(con, 'youtube_video', order='video_id')
        else:
            settings = None
            social = [r for r in select_rows(con, 'social_post')
                      if (parse_dt(r.get('updated_at')) or parse_dt(r.get('created_at')) or dt.datetime.min) >= since_utc]
            videos = [r for r in select_rows(con, 'youtube_video', order='video_id')
                      if (parse_dt(r.get('updated_at')) or dt.datetime.min) >= since_utc]
        counts['social_posts'] = bundle.write_jsonl('social_posts.jsonl', export_social_posts(social, zone))
        counts['youtube_videos'] = bundle.write_jsonl('youtube_videos.jsonl', export_youtube_videos(videos))
        con.close()
    finally:
        os.remove(snap)

    # Downloads (DuckDB)
    dl_stats = {'media': 0, 'youtube_rows': 0, 'youtube_views': 0, 'ambiguous': 0, 'skipped': 0}
    youtube_from = None
    downloads_present = os.path.exists(duck_path)
    if downloads_present:
        try:
            import duckdb  # noqa: F401
        except ImportError:
            raise SystemExit('duckdb is not installed here; run the script inside the PodKit container.')
        dcon = open_duckdb(duck_path)
        try:
            dcols = duck_columns(dcon)
            if not dcols:
                warnings.append('stats_duckdb.db has no downloads table; no listening stats exported.')
                downloads_present = False
            else:
                index = EpisodeIndex(episodes)
                since_local = None
                if delta:
                    since_local = zone.utc_to_local(since_utc) - dt.timedelta(hours=2)
                    # The YouTube sync re-imports the last 14 days on every run.
                    youtube_from = (since_local.date() - dt.timedelta(days=15)).isoformat()

                def all_rows():
                    yield from download_rows(dcon, dcols, zone, index, since_local, dl_stats)
                    yield from youtube_rows(dcon, dcols, zone, index, youtube_from, dl_stats)

                bundle.write_jsonl('downloads.jsonl.gz', all_rows())
        finally:
            dcon.close()
    else:
        warnings.append('stats_duckdb.db not found; no listening stats exported.')
    counts['downloads_media'] = dl_stats['media']
    counts['downloads_youtube_rows'] = dl_stats['youtube_rows']
    counts['downloads_youtube_views'] = dl_stats['youtube_views']
    if dl_stats['skipped']:
        warnings.append(f"{dl_stats['skipped']} download rows had no timestamp and were skipped.")

    # Media inventory
    media_stats = {'files': 0, 'bytes': 0, 'hashed': 0, 'hash_reused': 0}
    if delta:
        pass  # media is frozen during the migration; the main export already listed it
    elif not args.no_media and os.path.isdir(media_dir):
        referenced = set()
        if podcast['artwork_key']:
            referenced.add(podcast['artwork_key'])
        for e in episodes:
            for k in ('audio_key', 'artwork_key', 'transcript_key'):
                if e[k]:
                    referenced.add(e[k])
        media = media_inventory(media_dir, out_dir, not args.no_hash, referenced, media_stats)
        bundle.write_jsonl('media.jsonl', media)
        present = {m['key'] for m in media}
        missing = sorted(k for k in referenced if k not in present)
        for k in missing:
            warnings.append(f'Referenced media file is missing from media/: {k}')
        counts['media_files'] = media_stats['files']
        counts['media_bytes'] = media_stats['bytes']
        counts['media_unreferenced'] = sum(1 for m in media if not m['referenced'])
    elif not args.no_media:
        warnings.append('media/ directory not found; no media inventory written.')

    version = read_app_version(os.path.join(args.app_dir, 'app', 'version.py'))

    manifest = {
        'format': FORMAT,
        'format_version': FORMAT_VERSION,
        'kind': 'delta' if delta else 'full',
        'created_at': iso_z(now_utc),
        'since': iso_z(since_utc) if delta else None,
        'youtube_from': youtube_from,
        'source': {
            'app_version': version,
            'schema_version': schema,
            'timezone': zone.name,
            'tz_database': 'zoneinfo' if zone.zi else 'built-in rule',
            'downloads_present': downloads_present,
            'data_dir': data_dir,
        },
        'show': {'title': podcast['title'], 'base_url': base_url, 'guid': podcast['guid']},
        'counts': counts,
        'dropped_settings': settings['dropped'] if settings else {},
        'secret_names': [x['name'] for x in settings['secrets']] if settings else [],
        'warnings': warnings,
        'files': bundle.files,
    }
    with open(os.path.join(out_dir, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write('\n')

    log(f"PodKit export ({manifest['kind']}) of \"{podcast['title']}\" -> {out_dir}")
    log(f"  app {version}, schema {schema}, time zone {zone.name} ({manifest['source']['tz_database']})")
    for k, v in counts.items():
        log(f'  {k:<24} {v}')
    if dl_stats['ambiguous']:
        log(f"  {dl_stats['ambiguous']} download timestamps fell in a repeated autumn hour (resolved by row order)")
    if not delta and not args.no_media and media_stats['files']:
        log(f"  media: {media_stats['files']} files, {media_stats['bytes'] / 1e9:.2f} GB "
            f"({media_stats['hashed']} hashed, {media_stats['hash_reused']} reused from the last export)")
    if settings:
        log(f"  secrets exported: {', '.join(manifest['secret_names']) or 'none'}")
        if settings['dropped']:
            log(f"  not migrated: {', '.join(settings['dropped'])} settings (not needed on Cloudflare)")
    for w in warnings:
        log(f'  WARNING: {w}')
    log(f'  done in {time.time() - started:.1f}s. The bundle contains plaintext secrets and personal data: '
        f'copy it over SSH and delete it when the migration is finished.')
    return manifest


if __name__ == '__main__':
    main()
