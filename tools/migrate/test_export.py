"""
Tests for tools/migrate/export.py against tiny synthetic data directories.

Needs Python 3.11 with duckdb and cryptography (the same as the PodKit image):

    uv venv --python 3.11 .venv-migrate && VIRTUAL_ENV=.venv-migrate uv pip install duckdb==1.1.3 cryptography
    .venv-migrate/bin/python -m unittest tools/migrate/test_export.py -v

Without duckdb the stats tests are skipped and the SQLite half still runs.
"""

import base64
import datetime as dt
import gzip
import hashlib
import importlib.util
import json
import os
import sqlite3
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('podkit_export', os.path.join(HERE, 'export.py'))
export = importlib.util.module_from_spec(spec)
spec.loader.exec_module(export)

try:
    import duckdb  # noqa: F401
    HAVE_DUCKDB = True
except ImportError:
    HAVE_DUCKDB = False

try:
    from cryptography.fernet import Fernet
    HAVE_CRYPTO = True
except ImportError:
    HAVE_CRYPTO = False

APP_KEY = 'test-app-secret-key'


def encrypt(plain):
    """The old app's encrypt_token()."""
    f = Fernet(base64.urlsafe_b64encode(hashlib.sha256(APP_KEY.encode()).digest()))
    return base64.urlsafe_b64encode(f.encrypt(plain.encode())).decode()


def make_sqlite(path, schema):
    """Old PodKit database at schema 12 (v0.1.x) or 21 (v0.5.x)."""
    c = sqlite3.connect(path)
    c.execute('PRAGMA journal_mode=WAL')
    c.execute('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, description TEXT, applied_at TIMESTAMP)')
    for v in range(1, schema + 1):
        c.execute('INSERT INTO schema_migrations VALUES (?, ?, ?)', (v, f'm{v}', '2026-01-01'))
    podcast_cols = ('id INTEGER PRIMARY KEY, title TEXT, description TEXT, author TEXT, email TEXT, website_url TEXT, '
                    'language TEXT, copyright TEXT, artwork_path TEXT, explicit BOOLEAN, categories TEXT, base_url TEXT, '
                    'podtrac_enabled BOOLEAN, podtrac_prefix TEXT, op3_enabled BOOLEAN, op3_prefix TEXT, '
                    'setup_completed BOOLEAN, settings TEXT, created_at DATETIME, updated_at DATETIME, '
                    'website_theme TEXT, funding_url TEXT, funding_text TEXT, location_name TEXT, location_geo TEXT, '
                    'location_osm TEXT, persons TEXT')
    if schema >= 21:
        podcast_cols += (', guid TEXT, podcast_type TEXT, description_footer TEXT, feed_redirect_enabled BOOLEAN, '
                         'feed_redirect_url TEXT, feed_redirect_type INTEGER, new_feed_url_enabled BOOLEAN, new_feed_url TEXT')
    c.execute(f'CREATE TABLE podcast ({podcast_cols})')
    settings = {
        'ai_settings': {'provider': 'anthropic', 'anthropic_api_key_enc': encrypt('sk-ant-test'),
                        'openai_api_key_enc': 'not-a-valid-token'},
        'cloudflare': {'api_token': encrypt('cf-token'), 'zone_id': 'z1', 'domain': 'example.com', 'enabled': True},
        'distribution_spotify_url': 'https://open.spotify.com/show/x',
        'excluded_download_ips': ['1.2.3.4'],
        'mcp': {'enabled': True},
    }
    if schema >= 21:
        settings.update({
            'youtube': {'client_id': 'cid', 'client_secret_enc': encrypt('yt-secret'), 'refresh_token_enc': encrypt('yt-refresh'),
                        'enabled': True, 'last_sync_at': '2026-07-01T12:00:00'},
            'social_settings': {'backfill_enabled': True, 'omnipost': {'api_url': 'https://omni', 'api_token_enc': encrypt('omni-token'), 'enabled': True}},
            'vault': {'api_key_enc': encrypt('vault-key'), 'enabled': True},
            'podcastindex_api_key': 'PIKEY', 'podcastindex_api_secret': 'PISECRET', 'podcastindex_feed_id': 7,
        })
    values = dict(id=1, title='Test Show', description='d', author='a', email='e@example.com', website_url='',
                  language='en', copyright='', artwork_path='podcast/cover.jpg', explicit=0,
                  categories='[{"category": "Music"}]', base_url='https://show.example/', podtrac_enabled=0,
                  podtrac_prefix='', op3_enabled=1, op3_prefix='https://op3.dev/e/', setup_completed=1,
                  settings=json.dumps(settings), created_at='2025-01-01 10:00:00', updated_at='2026-01-01 10:00:00',
                  website_theme='riffology', funding_url='', funding_text='', location_name='', location_geo='',
                  location_osm='', persons='[{"name": "Host"}]')
    if schema >= 21:
        values.update(guid='show-guid', podcast_type='episodic', description_footer='<p>f</p>', feed_redirect_enabled=0,
                      feed_redirect_url='', feed_redirect_type=301, new_feed_url_enabled=0, new_feed_url='')
    c.execute(f'INSERT INTO podcast ({",".join(values)}) VALUES ({",".join("?" * len(values))})', list(values.values()))

    ep_cols = ('id INTEGER PRIMARY KEY, title TEXT, slug TEXT, description TEXT, audio_file_path TEXT, audio_file_size INTEGER, '
               'audio_mime_type TEXT, duration_seconds INTEGER, artwork_path TEXT, transcript_path TEXT, episode_number INTEGER, '
               'season_number INTEGER, episode_type TEXT, explicit BOOLEAN, status TEXT, published_at DATETIME, '
               'created_at DATETIME, updated_at DATETIME, guid TEXT, soundbites TEXT, persons TEXT, location_name TEXT, '
               'location_geo TEXT, location_osm TEXT, transcript_job_id TEXT, transcript_job_status TEXT, transcript_speakers TEXT')
    c.execute(f'CREATE TABLE episode ({ep_cols})')
    eps = [
        # published "now" in summer (utcnow) -> verbatim
        (1, 'One', 'one', 'one.mp3', 1000, 'g-1', 'published', '2026-07-01 13:00:00.000000', 'one.jpg'),
        # no guid: falls back to the permalink, like the old feed
        (2, 'Two', 'two', 'two.mp3', 2000, None, 'published', '2026-08-03 05:00:00.000000', None),
        # scheduled for a future London 05:00 in summer -> 04:00Z, the moment the old scheduler would release it
        (3, 'Three', 'three', 'three.mp3', 3000, 'g-3', 'scheduled', '2027-06-07 05:00:00.000000', None),
        (4, 'Draft', 'draft', None, 0, 'g-4', 'draft', None, None),
    ]
    for (i, title, slug, audio, size, guid, status, pub, art) in eps:
        c.execute('INSERT INTO episode (id, title, slug, description, audio_file_path, audio_file_size, audio_mime_type, '
                  'duration_seconds, artwork_path, episode_type, explicit, status, published_at, created_at, updated_at, guid, '
                  'soundbites, persons, transcript_speakers) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                  (i, title, slug, '<p>x</p>', audio, size, 'audio/mpeg', 60, art, 'full', 0, status, pub,
                   '2026-01-01 00:00:00', '2026-01-02 00:00:00', guid, '[]', '[]',
                   '{"mapping": {"A": "Neil"}}' if i == 1 else '{"detected": ["A", "B"], "names": ["Chris", "Neil"], "utterance_count": 9}'))

    c.execute('CREATE TABLE user (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT, email TEXT, role TEXT, '
              'is_active BOOLEAN, last_login DATETIME, created_at DATETIME, created_by INTEGER, session_token TEXT)')
    c.execute("INSERT INTO user VALUES (1, 'admin', 'pbkdf2:sha256:x', 'admin@example.com', 'admin', 1, '2026-01-01 09:00:00', '2025-01-01 09:00:00', NULL, 'tok')")
    c.execute("INSERT INTO user VALUES (2, 'reporter', 'pbkdf2:sha256:y', 'reporter@localhost', 'report', 0, NULL, '2025-02-01 09:00:00', 1, NULL)")
    c.execute('CREATE TABLE zen_response (id INTEGER PRIMARY KEY, response_type TEXT, prompt_summary TEXT, response_text TEXT, '
              'model_used TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, total_tokens INTEGER, created_at DATETIME)')
    c.execute("INSERT INTO zen_response VALUES (1, 'performance_insights', 's', '# Hi', 'm', 1, 2, 3, '2026-03-01 10:00:00')")
    c.execute('CREATE TABLE zen_prompt (id INTEGER PRIMARY KEY, prompt_type TEXT, prompt_text TEXT, updated_at DATETIME)')
    c.execute("INSERT INTO zen_prompt VALUES (1, 'episode_description', 'Write it', '2026-03-01 10:00:00')")
    c.execute('CREATE TABLE download_log (id INTEGER PRIMARY KEY)')
    if schema >= 21:
        c.execute('CREATE TABLE social_post (id INTEGER PRIMARY KEY, episode_id INTEGER, platform TEXT, text TEXT, include_artwork BOOLEAN, '
                  'status TEXT, scheduled_at DATETIME, posted_at DATETIME, post_url TEXT, error TEXT, created_at DATETIME, '
                  'updated_at DATETIME, comment_text TEXT, source TEXT, publisher TEXT, omnipost_account_id TEXT, '
                  'omnipost_account_name TEXT, omnipost_post_id TEXT, publish_attempt INTEGER, first_reply_status TEXT, '
                  'first_reply_url TEXT, publish_batch_id TEXT)')
        c.execute("INSERT INTO social_post (id, episode_id, platform, text, include_artwork, status, scheduled_at, posted_at, "
                  "created_at, updated_at, source, publisher) VALUES (1, 1, 'bluesky', 'New ep', 1, 'posted', "
                  "'2026-07-01 14:00:00', '2026-07-01 14:01:00', '2026-07-01 13:01:00', '2026-07-01 13:01:00', 'manual', 'omnipost')")
        c.execute("INSERT INTO social_post (id, episode_id, platform, text, include_artwork, status, scheduled_at, created_at, "
                  "updated_at) VALUES (2, 1, 'twitter', 'Later', 1, 'scheduled', '2026-12-01 14:00:00', '2026-11-20 10:00:00', "
                  "'2026-11-26 10:00:00')")
        c.execute('CREATE TABLE api_token (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, token_hash TEXT, token_prefix TEXT, '
                  'read_only BOOLEAN, revoked BOOLEAN, last_used_at DATETIME, created_at DATETIME)')
        raw = 'pk_example-raw-token'
        c.execute('INSERT INTO api_token VALUES (1, 1, ?, ?, ?, 0, 0, ?, ?)',
                  ('Claude', hashlib.sha256(raw.encode()).hexdigest(), raw[:10], '2026-11-01 10:00:00', '2026-10-01 10:00:00'))
        c.execute('CREATE TABLE youtube_video (video_id TEXT PRIMARY KEY, title TEXT, published_at DATETIME, duration_seconds INTEGER, '
                  'episode_id INTEGER, match_source TEXT, synced_through DATE, total_views INTEGER, updated_at DATETIME)')
        c.execute("INSERT INTO youtube_video VALUES ('vid1', 'One', '2026-07-01 13:05:00', 60, 1, 'auto', '2026-11-25', 9, '2026-11-26 10:00:00')")
    c.commit()
    c.close()


def make_duckdb(path):
    import duckdb
    con = duckdb.connect(path)
    con.execute("CREATE SEQUENCE downloads_id_seq START 1")
    con.execute("""CREATE TABLE downloads (id INTEGER PRIMARY KEY DEFAULT nextval('downloads_id_seq'), timestamp TIMESTAMP NOT NULL,
        date DATE NOT NULL, hour INTEGER NOT NULL, filename VARCHAR NOT NULL, episode_slug VARCHAR, ip_address VARCHAR NOT NULL,
        country_code VARCHAR(2), country_name VARCHAR, city VARCHAR, user_agent VARCHAR NOT NULL, referrer VARCHAR, platform VARCHAR,
        device_type VARCHAR, bytes_start BIGINT NOT NULL, bytes_end BIGINT NOT NULL, bytes_total BIGINT NOT NULL,
        bytes_downloaded BIGINT NOT NULL, is_unique_download BOOLEAN DEFAULT FALSE, is_complete_download BOOLEAN DEFAULT FALSE,
        is_metadata_request BOOLEAN DEFAULT FALSE, episode_guid VARCHAR)""")  # no device_name: an older stats DB

    def add(ts, filename='one.mp3', guid='g-1', platform='apple', ip='10.0.0.1'):
        t = dt.datetime.fromisoformat(ts)
        con.execute("""INSERT INTO downloads (timestamp, date, hour, filename, episode_slug, ip_address, country_code, country_name,
            city, user_agent, referrer, platform, device_type, bytes_start, bytes_end, bytes_total, bytes_downloaded,
            is_unique_download, is_complete_download, is_metadata_request, episode_guid)
            VALUES (?, ?, ?, ?, NULL, ?, 'GB', 'United Kingdom', '', 'AppleCoreMedia', NULL, ?, 'Mobile', 0, 99, 100, 100, TRUE, TRUE, FALSE, ?)""",
                    [t, t.date(), t.hour, filename, ip, platform, guid])

    add('2026-01-15 12:00:00')                     # winter: local == UTC
    add('2026-07-01 14:30:00')                     # summer: 13:30Z
    add('2026-07-01 00:30:00')                     # summer, just after local midnight: previous UTC day
    # Autumn change 2026-10-25: 01:00-02:00 local happens twice
    add('2026-10-25 01:10:00')                     # first pass (BST) -> 00:10Z
    add('2026-10-25 01:50:00')                     # first pass -> 00:50Z
    add('2026-10-25 01:05:00')                     # clocks went back -> 01:05Z
    add('2026-10-25 01:40:00')                     # second pass -> 01:40Z
    add('2026-10-25 03:00:00')                     # GMT
    add('2026-11-26 10:00:00', filename='two.mp3', guid='https://show.example/episode/two')
    # Four YouTube views of one video on one day (one row per view, as the old app stored them)
    for _ in range(3):
        add('2026-11-24 09:15:00', filename='youtube:vid1', guid='g-1', platform='youtube', ip='youtube')
    add('2026-11-24 15:15:00', filename='youtube:vid1', guid='g-1', platform='youtube', ip='youtube')
    con.close()


def read_jsonl(path):
    opener = gzip.open if path.endswith('.gz') else open
    with opener(path, 'rt', encoding='utf-8') as f:
        return [json.loads(line) for line in f if line.strip()]


class ExportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data = os.path.join(self.tmp.name, 'podkit-data')
        os.makedirs(os.path.join(self.data, 'media', 'podcast'))
        os.makedirs(os.path.join(self.data, 'media', 'episodes'))
        for rel, body in (('one.mp3', b'a' * 1000), ('two.mp3', b'b' * 2000), ('one.jpg', b'jpg'), ('one_thumb.webp', b'w'),
                          ('podcast/cover.jpg', b'cover'), ('episodes/old.mp3', b'old'), ('.hidden', b'x')):
            with open(os.path.join(self.data, 'media', rel), 'wb') as f:
                f.write(body)
        os.utime(os.path.join(self.data, 'media', 'one.jpg'), (1700000000, 1700000000))
        self.app_dir = os.path.join(self.tmp.name, 'app-code')
        os.makedirs(os.path.join(self.app_dir, 'app'))
        with open(os.path.join(self.app_dir, 'app', 'version.py'), 'w') as f:
            f.write('__version__ = "0.5.4"\n')
        os.environ['APP_SECRET_KEY'] = APP_KEY
        os.environ.pop('ASSEMBLYAI_API_KEY', None)

    def tearDown(self):
        self.tmp.cleanup()

    def run_export(self, *extra):
        out = os.path.join(self.tmp.name, 'bundle' + ('-delta' if '--since' in extra else ''))
        args = ['--data-dir', self.data, '--out', out, '--app-dir', self.app_dir, '--timezone', 'Europe/London',
                '--now', '2026-11-27T12:00:00Z', *extra]
        manifest = export.main(args)
        return out, manifest

    @unittest.skipUnless(HAVE_CRYPTO, 'cryptography not installed')
    def test_schema_21_full_export(self):
        make_sqlite(os.path.join(self.data, 'podkit.db'), 21)
        if HAVE_DUCKDB:
            make_duckdb(os.path.join(self.data, 'stats_duckdb.db'))
        out, m = self.run_export()

        self.assertEqual(m['format'], 'podkit-export')
        self.assertEqual(m['format_version'], 1)
        self.assertEqual(m['kind'], 'full')
        self.assertEqual(m['source']['schema_version'], 21)
        self.assertEqual(m['show'], {'title': 'Test Show', 'base_url': 'https://show.example', 'guid': 'show-guid'})
        for name, info in m['files'].items():
            with open(os.path.join(out, name), 'rb') as f:
                self.assertEqual(hashlib.sha256(f.read()).hexdigest(), info['sha256'], name)

        podcast = json.load(open(os.path.join(out, 'podcast.json')))
        self.assertEqual(podcast['website_theme'], 'riffology')
        self.assertEqual(podcast['timezone'], 'Europe/London')
        self.assertEqual(podcast['artwork_key'], 'podcast/cover.jpg')
        self.assertEqual(podcast['created_at'], '2025-01-01T10:00:00Z')
        self.assertEqual(podcast['categories'], [{'category': 'Music'}])

        st = json.load(open(os.path.join(out, 'settings.json')))
        secrets = {x['name']: x['value'] for x in st['secrets']}
        self.assertEqual(secrets['ai_settings.anthropic_api_key'], 'sk-ant-test')
        self.assertEqual(secrets['youtube.client_secret'], 'yt-secret')
        self.assertEqual(secrets['youtube.refresh_token'], 'yt-refresh')
        self.assertEqual(secrets['social_settings.omnipost.api_token'], 'omni-token')
        self.assertEqual(secrets['vault.api_key'], 'vault-key')
        self.assertEqual(secrets['podcastindex_api_key'], 'PIKEY')
        self.assertNotIn('ai_settings.openai_api_key', secrets)  # undecryptable -> warning
        self.assertTrue(any('openai_api_key' in w for w in m['warnings']))
        self.assertNotIn('cloudflare', st['settings'])
        self.assertEqual(st['dropped']['cloudflare'], {'zone_id': 'z1', 'domain': 'example.com', 'enabled': True})
        self.assertNotIn('anthropic_api_key_enc', st['settings']['ai_settings'])
        self.assertNotIn('podcastindex_api_key', st['settings'])
        self.assertEqual(st['settings']['youtube']['last_sync_at'], '2026-07-01T11:00:00Z')  # local BST -> UTC
        self.assertNotIn('cf-token', json.dumps(st))
        self.assertEqual(m['source']['app_version'], '0.5.4')

        eps = {e['id']: e for e in read_jsonl(os.path.join(out, 'episodes.jsonl'))}
        self.assertEqual(eps[1]['published_at'], '2026-07-01T13:00:00Z')  # verbatim: feed pubDate unchanged
        self.assertEqual(eps[2]['guid'], 'https://show.example/episode/two')
        self.assertEqual(eps[2]['published_at'], '2026-08-03T05:00:00Z')  # past scheduled: verbatim
        self.assertEqual(eps[3]['published_at'], '2027-06-07T04:00:00Z')  # future scheduled: local -> UTC
        self.assertTrue(any('Episode 3' in w and '2027-06-07T04:00:00Z' in w for w in m['warnings']))
        self.assertIsNone(eps[4]['published_at'])
        self.assertEqual(eps[1]['meta'], {'artwork_version': 1700000000})
        self.assertEqual(eps[1]['transcript_speakers'], {'mapping': {'A': 'Neil'}})

        users = read_jsonl(os.path.join(out, 'users.jsonl'))
        self.assertEqual([u['username'] for u in users], ['admin', 'reporter'])
        self.assertNotIn('password_hash', users[0])
        self.assertEqual(users[1]['is_active'], 0)

        tokens = read_jsonl(os.path.join(out, 'api_tokens.jsonl'))
        self.assertEqual(tokens[0]['token_hash'], hashlib.sha256(b'pk_example-raw-token').hexdigest())

        posts = {p['id']: p for p in read_jsonl(os.path.join(out, 'social_posts.jsonl'))}
        self.assertEqual(posts[1]['scheduled_at'], '2026-07-01T13:00:00Z')  # local -> UTC
        self.assertEqual(posts[1]['posted_at'], '2026-07-01T13:01:00Z')
        self.assertEqual(posts[1]['created_at'], '2026-07-01T13:01:00Z')    # already UTC
        self.assertEqual(posts[2]['scheduled_at'], '2026-12-01T14:00:00Z')  # winter

        videos = read_jsonl(os.path.join(out, 'youtube_videos.jsonl'))
        self.assertEqual(videos[0]['synced_through'], '2026-11-25')
        self.assertEqual(videos[0]['published_at'], '2026-07-01T13:05:00Z')

        media = {x['key']: x for x in read_jsonl(os.path.join(out, 'media.jsonl'))}
        self.assertEqual(set(media), {'one.mp3', 'two.mp3', 'one.jpg', 'one_thumb.webp', 'podcast/cover.jpg', 'episodes/old.mp3'})
        self.assertEqual(media['one.mp3']['sha256'], hashlib.sha256(b'a' * 1000).hexdigest())
        self.assertEqual(media['one.mp3']['content_type'], 'audio/mpeg')
        self.assertTrue(media['one.mp3']['referenced'])
        self.assertFalse(media['episodes/old.mp3']['referenced'])
        self.assertTrue(any('three.mp3' in w for w in m['warnings']))  # referenced but missing

        # A second export reuses hashes for unchanged files.
        _, m2 = self.run_export()
        self.assertEqual(m2['counts']['media_files'], 6)

        if HAVE_DUCKDB:
            rows = read_jsonl(os.path.join(out, 'downloads.jsonl.gz'))
            media_rows = [r for r in rows if r['source'] == 'media']
            ts = [(r['ts'], r['date'], r['hour']) for r in media_rows]
            self.assertEqual(ts[0], ('2026-01-15T12:00:00Z', '2026-01-15', 12))
            self.assertEqual(ts[1], ('2026-07-01T13:30:00Z', '2026-07-01', 14))
            self.assertEqual(ts[2], ('2026-06-30T23:30:00Z', '2026-07-01', 0))
            self.assertEqual([t[0] for t in ts[3:8]], ['2026-10-25T00:10:00Z', '2026-10-25T00:50:00Z',
                                                       '2026-10-25T01:05:00Z', '2026-10-25T01:40:00Z',
                                                       '2026-10-25T03:00:00Z'])
            self.assertEqual([t[2] for t in ts[3:8]], [1, 1, 1, 1, 3])
            self.assertEqual([r['lid'] for r in media_rows], sorted(r['lid'] for r in media_rows))
            self.assertEqual(media_rows[0]['episode_id'], 1)
            self.assertEqual(media_rows[-1]['episode_id'], 2)  # matched through the permalink GUID
            self.assertEqual(media_rows[0]['device_name'], '')  # column missing in this stats DB
            yt = [r for r in rows if r['source'] == 'youtube']
            self.assertEqual([r['views'] for r in yt], [1, 1, 1, 1])
            self.assertTrue(all('lid' not in r and r['date'] == '2026-11-24' and r['ip'] == 'youtube'
                                and r['filename'] == 'youtube:vid1' and r['source'] == 'youtube' for r in yt))
            self.assertEqual(yt[0]['ts'], '2026-11-24T09:15:00Z')
            self.assertEqual(m['counts']['downloads_youtube_views'], 4)

    @unittest.skipUnless(HAVE_CRYPTO, 'cryptography not installed')
    def test_schema_12_tolerates_missing_tables(self):
        make_sqlite(os.path.join(self.data, 'podkit.db'), 12)
        out, m = self.run_export()
        self.assertEqual(m['source']['schema_version'], 12)
        self.assertIsNone(m['show']['guid'])
        self.assertEqual(m['counts']['social_posts'], 0)
        self.assertEqual(m['counts']['api_tokens'], 0)
        self.assertEqual(m['counts']['youtube_videos'], 0)
        podcast = json.load(open(os.path.join(out, 'podcast.json')))
        self.assertEqual(podcast['podcast_type'], 'episodic')
        self.assertEqual(podcast['feed_redirect_type'], 301)
        self.assertTrue(any('stats_duckdb.db not found' in w for w in m['warnings']))

    @unittest.skipUnless(HAVE_CRYPTO, 'cryptography not installed')
    def test_wrong_secret_key_and_env_assemblyai(self):
        make_sqlite(os.path.join(self.data, 'podkit.db'), 21)
        os.environ['APP_SECRET_KEY'] = 'some-other-key'
        os.environ['ASSEMBLYAI_API_KEY'] = 'aai-from-env'
        out, m = self.run_export('--no-media')
        st = json.load(open(os.path.join(out, 'settings.json')))
        names = {x['name'] for x in st['secrets']}
        self.assertEqual(names, {'podcastindex_api_key', 'podcastindex_api_secret', 'ai_settings.assemblyai_api_key'})
        self.assertTrue(any('wrong secret key' in w for w in m['warnings']))
        self.assertNotIn('media.jsonl', m['files'])

    @unittest.skipUnless(HAVE_CRYPTO and HAVE_DUCKDB, 'needs cryptography and duckdb')
    def test_delta_export(self):
        make_sqlite(os.path.join(self.data, 'podkit.db'), 21)
        make_duckdb(os.path.join(self.data, 'stats_duckdb.db'))
        out, m = self.run_export('--since', '2026-11-26T09:00:00Z')
        self.assertEqual(m['kind'], 'delta')
        self.assertEqual(m['since'], '2026-11-26T09:00:00Z')
        self.assertEqual(m['youtube_from'], '2026-11-11')
        self.assertEqual(sorted(m['files']), ['downloads.jsonl.gz', 'social_posts.jsonl', 'youtube_videos.jsonl'])
        rows = read_jsonl(os.path.join(out, 'downloads.jsonl.gz'))
        self.assertEqual([r['filename'] for r in rows if r['source'] == 'media'], ['two.mp3'])
        self.assertEqual(sum(r['views'] for r in rows if r['source'] == 'youtube'), 4)
        self.assertEqual([p['id'] for p in read_jsonl(os.path.join(out, 'social_posts.jsonl'))], [2])
        self.assertEqual(len(read_jsonl(os.path.join(out, 'youtube_videos.jsonl'))), 1)

    def test_builtin_london_rule_matches_zoneinfo(self):
        z = export.Zone('Europe/London')
        builtin = export.Zone.__new__(export.Zone)
        builtin.name, builtin.zi, builtin.rule = 'Europe/London', None, 'uk'
        t = dt.datetime(2024, 1, 1)
        while t < dt.datetime(2027, 1, 1):
            for fold in (0, 1):
                if z.zi:
                    self.assertEqual(z.local_to_utc(t, fold), builtin.local_to_utc(t, fold), (t, fold))
            if z.zi:
                self.assertEqual(z.utc_to_local(t), builtin.utc_to_local(t), t)
            t += dt.timedelta(minutes=30)
        self.assertEqual(builtin.local_to_utc(dt.datetime(2026, 10, 25, 1, 30), 0), dt.datetime(2026, 10, 25, 0, 30))
        self.assertEqual(builtin.local_to_utc(dt.datetime(2026, 10, 25, 1, 30), 1), dt.datetime(2026, 10, 25, 1, 30))
        self.assertTrue(builtin.is_ambiguous(dt.datetime(2026, 10, 25, 1, 30)))
        self.assertFalse(builtin.is_ambiguous(dt.datetime(2026, 10, 25, 2, 30)))


def make_fixture(dest):
    """Regenerate test/fixtures/import/{bundle,delta}: python test_export.py --make-fixture <dest>.
    Also writes an uncompressed downloads.jsonl and copies the media files into bundle/media."""
    import shutil
    os.environ['APP_SECRET_KEY'] = APP_KEY
    os.environ.pop('ASSEMBLYAI_API_KEY', None)
    t = ExportTests()
    t.setUp()
    try:
        make_sqlite(os.path.join(t.data, 'podkit.db'), 21)
        make_duckdb(os.path.join(t.data, 'stats_duckdb.db'))
        for name, extra in (('bundle', ()), ('delta', ('--since', '2026-11-26T09:00:00Z'))):
            out = os.path.join(dest, name)
            shutil.rmtree(out, ignore_errors=True)
            export.main(['--data-dir', t.data, '--out', out, '--app-dir', t.app_dir, '--timezone', 'Europe/London',
                         '--now', '2026-11-27T12:00:00Z', *extra])
            with gzip.open(os.path.join(out, 'downloads.jsonl.gz'), 'rb') as src, open(os.path.join(out, 'downloads.jsonl'), 'wb') as dst:
                dst.write(src.read())
            m = json.load(open(os.path.join(out, 'manifest.json')))
            m['source']['data_dir'] = '/var/lib/podkit'
            with open(os.path.join(out, 'manifest.json'), 'w') as f:
                json.dump(m, f, indent=2)
                f.write('\n')
        shutil.copytree(os.path.join(t.data, 'media'), os.path.join(dest, 'bundle', 'media'),
                        ignore=shutil.ignore_patterns('.*'))
    finally:
        t.tearDown()


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--make-fixture':
        make_fixture(sys.argv[2])
    else:
        unittest.main()
