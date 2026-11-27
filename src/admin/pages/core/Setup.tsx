/**
 * First-run setup: create the first admin, then start a new show or move an existing one here
 * from its RSS feed (with live import progress).
 */
import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { ArrowLeft, DownloadSimple, Plus, WarningCircle } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import type { JobStatus } from '../../lib/hooks';
import { navigate } from '../../lib/router';
import { useSession } from '../../lib/session';
import type { ShowCategory } from '../../../shared/podcast-categories';
import { CategoryPicker } from '../../components/CategoryPicker';
import { JobProgress } from '../../components/JobProgress';
import { TimezoneSelect } from '../../components/TimezoneSelect';
import { FieldLabel } from '../../components/ui';
import { AuthCard } from './AuthCard';

const JOB_KEY = 'podkit.setup.importJob';

function ErrorBanner({ error }: { error: string | null }) {
  return error ? <Banner variant="error" icon={<WarningCircle weight="fill" />} description={error} /> : null;
}

export default function Setup() {
  const { session } = useSession();
  if (session.needs_setup) return <CreateAdmin />;
  if (!session.user) return null;
  if (session.user.role !== 'admin') {
    return (
      <AuthCard title="Setup isn't finished">
        <p className="text-sm text-kumo-subtle">An admin needs to finish setting up the show.</p>
      </AuthCard>
    );
  }
  if (session.podcast?.setup_completed && !sessionStorageGet(JOB_KEY)) {
    return (
      <AuthCard title="All set">
        <p className="text-sm text-kumo-subtle">{session.podcast.title} is already set up.</p>
        <Button className="mt-4" variant="primary" onClick={() => navigate('/admin')}>
          Go to the dashboard
        </Button>
      </AuthCard>
    );
  }
  return <ChooseShow />;
}

function sessionStorageGet(k: string): string | null {
  try {
    return sessionStorage.getItem(k);
  } catch {
    return null;
  }
}
function sessionStorageSet(k: string, v: string | null) {
  try {
    if (v === null) sessionStorage.removeItem(k);
    else sessionStorage.setItem(k, v);
  } catch {
    /* ignore */
  }
}

function CreateAdmin() {
  const { refresh } = useSession();
  const [f, setF] = useState({ secret: '', username: '', email: '', password: '', confirm: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (f.password !== f.confirm) return setError('The passwords don’t match');
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/auth/setup', { secret_key: f.secret, username: f.username, email: f.email, password: f.password });
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthCard title="Welcome to PodKit" subtitle="Create the admin account. You can invite other people later.">
      <form onSubmit={submit} className="space-y-4">
        <ErrorBanner error={error} />
        <Input
          label="Deployment secret key"
          type="password"
          autoComplete="off"
          required
          value={f.secret}
          onChange={(e) => setF({ ...f, secret: e.target.value })}
          description="The SECRET_KEY you set when you deployed PodKit (with npm run secret:put). It proves you own this deployment, so nobody else can claim it first."
        />
        <Input label="Your name" autoComplete="name" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} description="Shown in the activity log." />
        <Input label="Email" type="email" autoComplete="email" required value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
        <Input label="Password" type="password" autoComplete="new-password" required value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} description="At least 10 characters." />
        <Input label="Confirm password" type="password" autoComplete="new-password" required value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} />
        <Button type="submit" variant="primary" className="w-full justify-center" loading={busy} disabled={!f.secret || !f.email || f.password.length < 10}>
          Create admin account
        </Button>
      </form>
    </AuthCard>
  );
}

function ChooseShow() {
  const [mode, setMode] = useState<'choose' | 'new' | 'import'>(sessionStorageGet(JOB_KEY) ? 'import' : 'choose');
  if (mode === 'new') return <NewShow back={() => setMode('choose')} />;
  if (mode === 'import') return <ImportShow back={() => setMode('choose')} />;
  return (
    <AuthCard title="Set up your show" subtitle="Start from scratch, or move a show that's hosted somewhere else." wide>
      <div className="grid gap-3 sm:grid-cols-2">
        <button type="button" onClick={() => setMode('new')} className="rounded-xl border border-kumo-line p-5 text-left hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-focus">
          <Plus size={24} className="text-kumo-default" aria-hidden />
          <h2 className="mt-3 font-semibold text-kumo-default">Start a new show</h2>
          <p className="mt-1 text-sm text-kumo-subtle">Enter the basics now and add artwork and episodes next.</p>
        </button>
        <button type="button" onClick={() => setMode('import')} className="rounded-xl border border-kumo-line p-5 text-left hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-focus">
          <DownloadSimple size={24} className="text-kumo-default" aria-hidden />
          <h2 className="mt-3 font-semibold text-kumo-default">Import from an RSS feed</h2>
          <p className="mt-1 text-sm text-kumo-subtle">Copy the show details, episodes, audio, artwork and transcripts from its current feed.</p>
        </button>
      </div>
      <p className="mt-4 text-xs text-kumo-subtle">Moving from the Docker version of PodKit? Use the migration tool instead: it keeps your stats, users and settings.</p>
    </AuthCard>
  );
}

function NewShow({ back }: { back: () => void }) {
  const { refresh } = useSession();
  const [f, setF] = useState({
    title: '',
    author: '',
    email: '',
    description: '',
    language: 'en-GB',
    explicit: false,
    base_url: location.origin,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/London',
  });
  const [categories, setCategories] = useState<ShowCategory[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/podcast/setup', { ...f, categories });
      await refresh();
      navigate('/admin/show', { replace: true });
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <AuthCard title="Start a new show" subtitle="You can change all of this later in Show settings." wide>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBanner error={error} />
        <Input label="Show title" required value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Input label="Host or author" value={f.author} onChange={(e) => setF({ ...f, author: e.target.value })} />
          <Input label="Contact email" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} description="Shown to directories as the owner." />
        </div>
        <InputArea label="Description" rows={4} value={f.description} onValueChange={(v) => setF({ ...f, description: v })} />
        <CategoryPicker value={categories} onChange={setCategories} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Input label="Language" value={f.language} onChange={(e) => setF({ ...f, language: e.target.value })} description="e.g. en-GB" />
          <div>
            <FieldLabel htmlFor="tz">Time zone</FieldLabel>
            <TimezoneSelect id="tz" value={f.timezone} onChange={(v) => setF({ ...f, timezone: v })} />
          </div>
        </div>
        <Input label="Public address" value={f.base_url} onChange={(e) => setF({ ...f, base_url: e.target.value })} description="The domain listeners use for the website, feed and audio." />
        <Checkbox label="This show usually contains explicit content" checked={f.explicit} onCheckedChange={(v: boolean) => setF({ ...f, explicit: v })} />
        <div className="flex justify-between gap-2 pt-2">
          <Button variant="ghost" icon={ArrowLeft} onClick={back}>
            Back
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!f.title.trim()}>
            Create show
          </Button>
        </div>
      </form>
    </AuthCard>
  );
}

function ImportShow({ back }: { back: () => void }) {
  const { refresh } = useSession();
  const [url, setUrl] = useState('');
  const [jobId, setJobId] = useState<string | null>(sessionStorageGet(JOB_KEY));
  const [result, setResult] = useState<JobStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Pick up an import that is already running (e.g. after a reload in another tab).
  useEffect(() => {
    if (jobId) return;
    api
      .get<{ jobs: JobStatus[] }>('/api/jobs?type=import_feed&active=1&limit=1')
      .then((r) => r.jobs[0] && setJobId(r.jobs[0].id))
      .catch(() => {});
  }, [jobId]);

  const start = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ job_id: string }>('/api/podcast/import', { feed_url: url.trim() });
      sessionStorageSet(JOB_KEY, r.job_id);
      setJobId(r.job_id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const finish = async () => {
    sessionStorageSet(JOB_KEY, null);
    await refresh();
    navigate('/admin/episodes', { replace: true });
  };

  return (
    <AuthCard title="Import from an RSS feed" subtitle="Episodes keep their GUIDs and publish dates, so listeners' apps won't see duplicates." wide>
      {!jobId ? (
        <form onSubmit={start} className="space-y-4">
          <ErrorBanner error={error} />
          <Input label="Feed URL" type="url" placeholder="https://feeds.example.com/my-show.xml" autoFocus value={url} onChange={(e) => setUrl(e.target.value)} />
          <p className="text-sm text-kumo-subtle">
            PodKit copies every episode's audio, artwork and transcript into your storage. Large shows can take a while; you can leave this page and come back.
            When it's done, ask your old host to redirect the feed to your new feed address.
          </p>
          <div className="flex justify-between gap-2">
            <Button variant="ghost" icon={ArrowLeft} onClick={back}>
              Back
            </Button>
            <Button type="submit" variant="primary" loading={busy} disabled={!/^https?:\/\//.test(url.trim())}>
              Start import
            </Button>
          </div>
        </form>
      ) : (
        <div className="space-y-4">
          <JobProgress
            jobId={jobId}
            label="Importing"
            cancellable
            onDone={(j) => {
              setResult(j);
              if (j.status !== 'done') sessionStorageSet(JOB_KEY, null);
            }}
          />
          {result?.status === 'done' && (
            <>
              <Banner
                variant="default"
                title="Import complete"
                description={(result.result as { message?: string } | null)?.message ?? 'Your show is ready.'}
              />
              <Button variant="primary" onClick={finish}>
                Go to episodes
              </Button>
            </>
          )}
          {(result?.status === 'error' || result?.status === 'cancelled') && (
            <Button
              onClick={() => {
                setJobId(null);
                setResult(null);
              }}
            >
              Try again
            </Button>
          )}
        </div>
      )}
    </AuthCard>
  );
}
