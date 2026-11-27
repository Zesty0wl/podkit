/**
 * First-run setup: create the first admin, then start a new show or move an existing one here
 * from its RSS feed (with live import progress).
 */
import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Switch } from '@cloudflare/kumo/components/switch';
import { AlertIcon, ChevronRightIcon } from '../../components/icons';
import { api } from '../../lib/api';
import type { JobStatus } from '../../lib/hooks';
import { navigate } from '../../lib/router';
import { useSession } from '../../lib/session';
import type { ShowCategory } from '../../../shared/podcast-categories';
import { CategoryPicker } from '../../components/CategoryPicker';
import { JobProgress } from '../../components/JobProgress';
import { TimezoneSelect } from '../../components/TimezoneSelect';
import { AuthCard } from './AuthCard';

const JOB_KEY = 'podkit.setup.importJob';

function ErrorBanner({ error }: { error: string | null }) {
  return error ? <Banner variant="error" icon={<AlertIcon size={16} />} description={error} /> : null;
}

export default function Setup() {
  const { session } = useSession();
  if (session.needs_setup) return <CreateAdmin />;
  if (!session.user) return null;
  if (session.user.role !== 'admin') {
    return (
      <AuthCard title="Setup isn't finished" subtitle="An admin needs to finish setting up the show before you can use PodKit." plain>
        <Button variant="secondary" size="lg" onClick={() => location.reload()}>
          Check again
        </Button>
      </AuthCard>
    );
  }
  if (session.podcast?.setup_completed && !sessionStorageGet(JOB_KEY)) {
    return (
      <AuthCard title="All set" subtitle={`${session.podcast.title} is already set up.`} plain>
        <Button variant="primary" size="lg" onClick={() => navigate('/admin')}>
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
    <AuthCard title="Welcome to PodKit" subtitle="Create the admin account. You can invite others later.">
      <form onSubmit={submit} className="flex flex-col gap-5">
        <ErrorBanner error={error} />
        <Input
          label="Deployment secret key"
          size="lg"
          type="password"
          autoComplete="off"
          required
          value={f.secret}
          onChange={(e) => setF({ ...f, secret: e.target.value })}
          description="The SECRET_KEY you set when you deployed PodKit (npm run secret:put). It proves this deployment is yours."
        />
        <Input label="Your name" size="lg" autoComplete="name" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} description="Shown in the activity log." />
        <Input label="Email" size="lg" type="email" autoComplete="email" required value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
        <Input
          label="Password"
          size="lg"
          type="password"
          autoComplete="new-password"
          required
          value={f.password}
          onChange={(e) => setF({ ...f, password: e.target.value })}
          description="At least 10 characters."
        />
        <Input
          label="Confirm password"
          size="lg"
          type="password"
          autoComplete="new-password"
          required
          value={f.confirm}
          onChange={(e) => setF({ ...f, confirm: e.target.value })}
          error={f.confirm && f.confirm !== f.password ? 'The passwords don’t match.' : undefined}
        />
        <Button type="submit" variant="primary" size="lg" className="mt-1 w-full justify-center" loading={busy} disabled={!f.secret || !f.email || f.password.length < 10 || f.password !== f.confirm}>
          Create admin account
        </Button>
      </form>
    </AuthCard>
  );
}

function ChoiceTile({ title, text, onClick }: { title: string; text: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex items-center gap-4 rounded-xl bg-kumo-base px-5 py-4 text-left ring ring-kumo-line transition-colors hover:bg-kumo-tint focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-kumo-focus"
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-base font-medium text-kumo-strong">{title}</span>
        <span className="text-sm text-kumo-subtle">{text}</span>
      </span>
      <ChevronRightIcon size={16} className="shrink-0 text-kumo-subtle transition-transform group-hover:translate-x-0.5" aria-hidden />
    </button>
  );
}

function ChooseShow() {
  const [mode, setMode] = useState<'choose' | 'new' | 'import'>(sessionStorageGet(JOB_KEY) ? 'import' : 'choose');
  if (mode === 'new') return <NewShow back={() => setMode('choose')} />;
  if (mode === 'import') return <ImportShow back={() => setMode('choose')} />;
  return (
    <AuthCard
      title="Set up your show"
      subtitle="Start from scratch, or move a show that's hosted somewhere else."
      footer="Moving from the Docker version of PodKit? Use the migration tool instead: it keeps your stats, users and settings."
      wide
      plain
    >
      <div className="flex w-full flex-col gap-3">
        <ChoiceTile title="Start a new show" text="Enter the basics now, then add artwork and episodes." onClick={() => setMode('new')} />
        <ChoiceTile title="Import from an RSS feed" text="Copy the show details, episodes, audio, artwork and transcripts from its current feed." onClick={() => setMode('import')} />
      </div>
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
      <form onSubmit={submit} className="flex flex-col gap-5">
        <ErrorBanner error={error} />
        <Input label="Show title" size="lg" required autoFocus value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
        <div className="grid gap-5 sm:grid-cols-2">
          <Input label="Host or author" value={f.author} onChange={(e) => setF({ ...f, author: e.target.value })} />
          <Input label="Contact email" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} description="Directories see it as the owner." />
        </div>
        <InputArea label="Description" rows={4} value={f.description} onValueChange={(v) => setF({ ...f, description: v })} />
        <div className="flex flex-col gap-2">
          <span className="text-base font-medium text-kumo-default">Categories</span>
          <CategoryPicker value={categories} onChange={setCategories} />
        </div>
        <div className="grid gap-5 sm:grid-cols-2">
          <Input label="Language" value={f.language} onChange={(e) => setF({ ...f, language: e.target.value })} description="A code such as en-GB." />
          <div className="flex flex-col gap-2">
            <label htmlFor="setup-tz" className="text-base font-medium text-kumo-default">
              Time zone
            </label>
            <TimezoneSelect id="setup-tz" value={f.timezone} onChange={(v) => setF({ ...f, timezone: v })} />
          </div>
        </div>
        <Input label="Public address" value={f.base_url} onChange={(e) => setF({ ...f, base_url: e.target.value })} description="The address listeners use for the website, feed and audio." />
        <div className="flex items-center justify-between gap-4">
          <label htmlFor="setup-explicit" className="min-w-0">
            <span className="block text-base text-kumo-strong">Explicit content</span>
            <span className="block text-sm text-kumo-subtle">The show usually contains explicit language or themes.</span>
          </label>
          <Switch id="setup-explicit" checked={f.explicit} onCheckedChange={(v: boolean) => setF({ ...f, explicit: v })} aria-label="Explicit content" />
        </div>
        <div className="flex justify-between gap-2 border-t border-kumo-line pt-5">
          <Button variant="secondary" onClick={back}>
            Back
          </Button>
          <Button type="submit" variant="primary" size="lg" loading={busy} disabled={!f.title.trim()}>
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
        <form onSubmit={start} className="flex flex-col gap-5">
          <ErrorBanner error={error} />
          <Input label="Feed URL" size="lg" type="url" placeholder="https://feeds.example.com/my-show.xml" autoFocus value={url} onChange={(e) => setUrl(e.target.value)} />
          <p className="text-base text-kumo-subtle">
            PodKit copies every episode's audio, artwork and transcript into your storage. Large shows can take a while; you can leave this page and come back.
            When it's done, ask your old host to redirect the feed to your new feed address.
          </p>
          <div className="flex justify-between gap-2 border-t border-kumo-line pt-5">
            <Button variant="secondary" onClick={back}>
              Back
            </Button>
            <Button type="submit" variant="primary" size="lg" loading={busy} disabled={!/^https?:\/\//.test(url.trim())}>
              Start import
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-col gap-5">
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
              <Button variant="primary" size="lg" onClick={finish}>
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
