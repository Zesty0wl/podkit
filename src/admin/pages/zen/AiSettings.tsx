/** AI & transcription settings: provider keys (Anthropic, OpenAI, AssemblyAI), models, glossary. */
import { useEffect, useState } from 'react';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';
import { Switch } from '@cloudflare/kumo/components/switch';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { PlusIcon, TrashIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi, useJob } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import { useConfirm } from '../../components/ConfirmDialog';
import { ErrorState, Loading, PageHeader } from '../../components/ui';
import { GroupActions, SettingsGroup, SettingsPage, SettingsRow, StatusDot, TestResult, When } from '../integrations/settings-ui';
import { errorMessage, JobProgress } from './common';

type ProviderId = 'anthropic' | 'openai';
const NONE = '__none__';
type KeyField = 'anthropic_api_key' | 'openai_api_key' | 'assemblyai_api_key';
type Section = 'ai' | 'transcription' | 'explicit';
interface KeyState {
  set: boolean;
  hint: string;
}
interface SettingsResponse {
  settings: {
    provider?: ProviderId;
    default_model?: string;
    analysis_model?: string;
    assemblyai_speech_models: string[];
    auto_explicit: boolean;
  } & Record<KeyField, KeyState>;
  providers: Record<ProviderId, { name: string; default_model: string }>;
  default_speech_models: string[];
}
interface Glossary {
  corrections: { from: string; to: string }[];
  boost_terms: string[];
}

const KEY_INFO: Record<KeyField, { label: string; provider: 'anthropic' | 'openai' | 'assemblyai'; help: string; url: string; where: string }> = {
  anthropic_api_key: { label: 'Anthropic API key', provider: 'anthropic', help: 'Create one under API keys in the', url: 'https://console.anthropic.com/settings/keys', where: 'Anthropic Console' },
  openai_api_key: { label: 'OpenAI API key', provider: 'openai', help: 'Create one under API keys on the', url: 'https://platform.openai.com/api-keys', where: 'OpenAI platform' },
  assemblyai_api_key: { label: 'AssemblyAI API key', provider: 'assemblyai', help: 'Find it on your', url: 'https://www.assemblyai.com/dashboard', where: 'AssemblyAI dashboard' },
};

const keyFor = (p: ProviderId): KeyField => (p === 'anthropic' ? 'anthropic_api_key' : 'openai_api_key');

/** One API key: saved state at a glance, a field to replace it, and test/remove. */
function KeyRow({
  field,
  state,
  value,
  onChange,
  onClear,
}: {
  field: KeyField;
  state: KeyState;
  value: string;
  onChange: (v: string) => void;
  onClear: () => void;
}) {
  const info = KEY_INFO[field];
  const [test, setTest] = useState<{ ok: boolean; error?: string } | null>(null);
  const [testing, setTesting] = useState(false);
  useEffect(() => setTest(null), [field]);
  const run = async () => {
    setTesting(true);
    setTest(null);
    try {
      setTest(await api.post<{ ok: boolean; error?: string }>('/api/zen/settings/test', { provider: info.provider, api_key: value.trim() || undefined }));
    } catch (e) {
      setTest({ ok: false, error: errorMessage(e) });
    } finally {
      setTesting(false);
    }
  };
  const id = `key-${field}`;
  return (
    <SettingsRow
      label={info.label}
      htmlFor={id}
      stacked
      help={
        <>
          {info.help}{' '}
          <a href={info.url} target="_blank" rel="noreferrer" className="text-kumo-link hover:underline">
            {info.where}
          </a>
          .
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="flex items-center gap-2 text-sm text-kumo-default">
          <StatusDot tone={state.set ? 'on' : 'off'} />
          {state.set ? `Saved key ending ${state.hint.replace(/^[.…]+/, '')}` : 'No key saved'}
        </p>
        <SensitiveInput
          id={id}
          aria-label={info.label}
          value={value}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.value)}
          placeholder={state.set ? 'Enter a new key to replace the saved one' : 'Paste your key'}
          autoComplete="off"
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" loading={testing} disabled={!state.set && !value.trim()} onClick={() => void run()}>
            {value.trim() ? 'Test this key' : 'Test saved key'}
          </Button>
          {state.set && (
            <Button variant="secondary-destructive" onClick={onClear}>
              Remove key
            </Button>
          )}
          {test && <TestResult ok={test.ok}>{test.ok ? 'The key works' : test.error}</TestResult>}
        </div>
      </div>
    </SettingsRow>
  );
}

function GlossaryEditor() {
  const { data, error, reload } = useApi<Glossary>('/api/transcripts/glossary');
  const [corrections, setCorrections] = useState<{ from: string; to: string }[]>([]);
  const [terms, setTerms] = useState('');
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const [applyJob, setApplyJob] = useState<string | null>(null);
  const job = useJob(applyJob);
  const [confirmEl, confirm] = useConfirm();

  useEffect(() => {
    if (data) {
      setCorrections(data.corrections);
      setTerms(data.boost_terms.join('\n'));
    }
  }, [data]);

  const cleaned = corrections.filter((c) => c.from.trim() && c.to.trim());
  const termList = terms
    .split('\n')
    .map((t) => t.trim())
    .filter(Boolean);
  const dirty =
    !!data &&
    (JSON.stringify(cleaned) !== JSON.stringify(data.corrections) ||
      corrections.length !== data.corrections.length ||
      termList.join('\n') !== data.boost_terms.join('\n'));

  const save = async () => {
    setSaving(true);
    setStatus(null);
    try {
      await api.put('/api/transcripts/glossary', { corrections: cleaned, boost_terms: termList });
      setStatus({ ok: true, msg: 'Glossary saved' });
      await reload();
    } catch (e) {
      setStatus({ ok: false, msg: errorMessage(e) });
    } finally {
      setSaving(false);
    }
  };

  const apply = async () => {
    const ok = await confirm({
      title: 'Apply the corrections to every stored transcript?',
      description: 'Transcript files are changed in place. Save the glossary first if you’ve edited it.',
      confirmLabel: 'Apply',
    });
    if (!ok) return;
    try {
      const r = await api.post<{ job_id: string }>('/api/transcripts/glossary/apply');
      setApplyJob(r.job_id);
    } catch (e) {
      setStatus({ ok: false, msg: errorMessage(e) });
    }
  };

  const applying = !!applyJob && job?.status !== 'done' && job?.status !== 'error';
  const result = job?.status === 'done' ? (job.result as { checked: number; files_changed: number; corrections: number }) : null;

  return (
    <SettingsGroup title="Glossary" description="Names the transcriber often mishears, fixed in every new transcript.">
      {confirmEl}
      {error && (
        <div className="px-5 py-4 sm:px-6">
          <Banner variant="error" title="Couldn't load the glossary" description={error.message} />
        </div>
      )}
      <SettingsRow
        label="Corrections"
        stacked
        help="Replaced in the spoken text of new transcripts (whole words, any case). Keep this to proper nouns you’re sure about."
      >
        <div className="flex flex-col gap-2">
          {corrections.length > 0 && (
            <div className="hidden grid-cols-[minmax(0,1fr)_1.5rem_minmax(0,1fr)_2.25rem] gap-2 text-xs text-kumo-subtle sm:grid">
              <span>Heard as</span>
              <span />
              <span>Correct spelling</span>
            </div>
          )}
          {corrections.map((c, i) => (
            <div key={i} className="grid grid-cols-[minmax(0,1fr)_1.5rem_minmax(0,1fr)_2.25rem] items-center gap-2">
              <Input
                aria-label="Heard as"
                placeholder="Heard as"
                value={c.from}
                onChange={(e) => setCorrections(corrections.map((x, k) => (k === i ? { ...x, from: e.target.value } : x)))}
              />
              <span aria-hidden className="text-center text-kumo-subtle">
                →
              </span>
              <Input
                aria-label="Correct spelling"
                placeholder="Correct spelling"
                value={c.to}
                onChange={(e) => setCorrections(corrections.map((x, k) => (k === i ? { ...x, to: e.target.value } : x)))}
              />
              <Button
                variant="ghost"
                shape="square"
                aria-label={`Remove correction ${c.from || i + 1}`}
                title="Remove"
                icon={<TrashIcon size={16} />}
                onClick={() => setCorrections(corrections.filter((_, k) => k !== i))}
              />
            </div>
          ))}
          <div>
            <Button variant="secondary" icon={<PlusIcon size={16} />} onClick={() => setCorrections([...corrections, { from: '', to: '' }])}>
              Add correction
            </Button>
          </div>
        </div>
      </SettingsRow>
      <SettingsRow
        label="Vocabulary"
        htmlFor="glossary-terms"
        stacked
        help="One term per line, six words at most: band, album, guest and brand names the show says often. Sent to AssemblyAI so they’re heard right first time. Correction targets are included automatically."
      >
        <InputArea id="glossary-terms" aria-label="Vocabulary" value={terms} onValueChange={setTerms} rows={8} className="w-full" />
      </SettingsRow>
      {(applying || result || job?.status === 'error') && (
        <div className="px-5 py-4 sm:px-6">
          {applying && <JobProgress job={job} label="Applying corrections" />}
          {result && (
            <p className="text-sm text-kumo-default" role="status">
              Applied {result.corrections} correction{result.corrections === 1 ? '' : 's'} in {result.files_changed} of {result.checked} transcripts.
            </p>
          )}
          {job?.status === 'error' && <Banner variant="error" title="Couldn't apply the corrections" description={job.error ?? ''} />}
        </div>
      )}
      <GroupActions
        dirty={dirty}
        note={status ? <TestResult ok={status.ok}>{status.msg}</TestResult> : undefined}
      >
        <Button variant="secondary" disabled={applying || dirty} title={dirty ? 'Save the glossary first' : undefined} onClick={() => void apply()}>
          Apply to existing transcripts
        </Button>
        <Button variant="primary" loading={saving} disabled={!dirty} onClick={() => void save()}>
          Save glossary
        </Button>
      </GroupActions>
    </SettingsGroup>
  );
}

interface LocalStatus {
  enabled: boolean;
  auto: boolean;
  seen: { at?: string; worker?: string };
  waiting: number;
  running: number;
}

/** Transcribing on the owner's own computer: on/off, automatic queueing, and whether that computer is asking for work. */
function LocalTranscription() {
  const { data, error, setData, reload } = useApi<LocalStatus>('/api/transcripts/local');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return null;
  const save = async (patch: Partial<Pick<LocalStatus, 'enabled' | 'auto'>>) => {
    setSaving(true);
    setFailed(null);
    try {
      setData(await api.put<LocalStatus>('/api/transcripts/local', patch));
    } catch (e) {
      setFailed(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  const recent = !!data.seen.at && Date.now() - Date.parse(data.seen.at) < 3600_000;
  return (
    <SettingsGroup
      title="Your own computer"
      description="Transcribe episodes on a computer you own, with no charge per episode. It collects the audio, names the voices it knows and sends the transcript back."
      footer={
        <span>
          Setting up the transcriber is explained in{' '}
          <a className="underline" href="https://github.com/Zesty0wl/podkit/tree/main/tools/transcriber" target="_blank" rel="noreferrer">
            tools/transcriber
          </a>
          .
        </span>
      }
    >
      <SettingsRow label="Use your own computer" help="Adds it as a choice on each episode’s transcript.">
        <Switch checked={data.enabled} disabled={saving} onCheckedChange={(v: boolean) => void save({ enabled: v })} aria-label="Use your own computer" />
      </SettingsRow>
      {data.enabled && (
        <>
          <SettingsRow label="Transcribe automatically" help="Any episode with audio and no transcript, drafts included, newest first. Each is tried once.">
            <Switch checked={data.auto} disabled={saving} onCheckedChange={(v: boolean) => void save({ auto: v })} aria-label="Transcribe automatically" />
          </SettingsRow>
          <SettingsRow label="Status">
            <span className="flex items-center gap-2 text-sm text-kumo-default">
              <StatusDot tone={recent ? 'on' : data.seen.at ? 'paused' : 'off'} />
              <span>
                {data.seen.at ? (
                  <>
                    {data.seen.worker} last checked in: <When iso={data.seen.at} />.
                  </>
                ) : (
                  'No computer has checked in yet.'
                )}{' '}
                {data.running > 0 && `${data.running} in progress. `}
                {data.waiting > 0 && `${data.waiting} waiting.`}
              </span>
            </span>
          </SettingsRow>
        </>
      )}
      {failed && (
        <div className="px-5 py-4 sm:px-6">
          <Banner variant="error" title="Couldn't save" description={failed} />
        </div>
      )}
    </SettingsGroup>
  );
}

export default function AiSettings() {
  const { data, error, loading, reload, setData } = useApi<SettingsResponse>('/api/zen/settings');
  const [provider, setProvider] = useState<ProviderId>('anthropic');
  const [defaultModel, setDefaultModel] = useState('');
  const [analysisModel, setAnalysisModel] = useState('');
  const [speechModels, setSpeechModels] = useState('');
  const [keys, setKeys] = useState<Record<KeyField, string>>({ anthropic_api_key: '', openai_api_key: '', assemblyai_api_key: '' });
  const [saving, setSaving] = useState<Section | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string; section: Section } | null>(null);
  const [confirmEl, confirm] = useConfirm();
  const { refresh } = useSession();
  const models = useApi<{ models: { id: string; name: string }[]; source: string; error?: string; default_model: string }>(`/api/zen/models?provider=${provider}`);

  useEffect(() => {
    if (!data) return;
    setProvider(data.settings.provider ?? 'anthropic');
    setDefaultModel(data.settings.default_model ?? '');
    setAnalysisModel(data.settings.analysis_model ?? '');
    setSpeechModels(data.settings.assemblyai_speech_models.join(', '));
  }, [data]);

  if (loading && !data) return <Loading />;
  if (error || !data) return <ErrorState error={error} retry={reload} />;

  const save = async (section: Section, patch: Record<string, unknown>) => {
    setSaving(section);
    setStatus(null);
    try {
      const r = await api.put<{ settings: SettingsResponse['settings'] }>('/api/zen/settings', patch);
      setData({ ...data, settings: r.settings });
      setKeys((k) => {
        const next = { ...k };
        for (const f of Object.keys(patch)) if (f in next) next[f as KeyField] = '';
        return next;
      });
      setStatus({ ok: true, msg: 'Saved', section });
      void models.reload();
      void refresh(); // "Write with AI" appears or disappears with the provider key
    } catch (e) {
      setStatus({ ok: false, msg: errorMessage(e), section });
    } finally {
      setSaving(null);
    }
  };

  const saveAi = () => {
    const patch: Record<string, unknown> = { provider, default_model: defaultModel || null, analysis_model: analysisModel || null };
    if (keys.anthropic_api_key.trim()) patch.anthropic_api_key = keys.anthropic_api_key.trim();
    if (keys.openai_api_key.trim()) patch.openai_api_key = keys.openai_api_key.trim();
    void save('ai', patch);
  };
  const speechList = speechModels
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const saveTranscription = () => {
    const patch: Record<string, unknown> = { assemblyai_speech_models: speechList };
    if (keys.assemblyai_api_key.trim()) patch.assemblyai_api_key = keys.assemblyai_api_key.trim();
    void save('transcription', patch);
  };
  const clearKey = async (field: KeyField) => {
    if (!(await confirm({ title: `Remove the saved ${KEY_INFO[field].label}?`, confirmLabel: 'Remove', destructive: true }))) return;
    void save(field === 'assemblyai_api_key' ? 'transcription' : 'ai', { [field]: null });
  };

  const s = data.settings;
  const aiDirty =
    provider !== (s.provider ?? 'anthropic') ||
    defaultModel !== (s.default_model ?? '') ||
    analysisModel !== (s.analysis_model ?? '') ||
    !!keys.anthropic_api_key.trim() ||
    !!keys.openai_api_key.trim();
  const trDirty = speechList.join(',') !== s.assemblyai_speech_models.join(',') || !!keys.assemblyai_api_key.trim();

  const modelItems: Record<string, string> = { [NONE]: `Provider default (${data.providers[provider]?.default_model ?? ''})` };
  for (const m of models.data?.models ?? []) modelItems[m.id] = m.name === m.id ? m.id : `${m.name} (${m.id})`;
  if (defaultModel && !modelItems[defaultModel]) modelItems[defaultModel] = defaultModel;
  const analysisItems: Record<string, string> = { [NONE]: 'Automatic: strongest available' };
  for (const m of models.data?.models ?? []) analysisItems[m.id] = m.name === m.id ? m.id : `${m.name} (${m.id})`;
  if (analysisModel && !analysisItems[analysisModel]) analysisItems[analysisModel] = analysisModel;

  const other: ProviderId = provider === 'anthropic' ? 'openai' : 'anthropic';
  const statusNote = (section: Section) =>
    status?.section === section ? <TestResult ok={status.ok}>{status.msg}</TestResult> : undefined;

  return (
    <SettingsPage
      header={
        <PageHeader
          title="AI & transcription"
          description="Keys for Zen insights, AI episode descriptions and transcripts. They’re encrypted when saved and never sent back to the browser."
        />
      }
    >
      {confirmEl}

      <SettingsGroup
        title="AI provider"
        description="Writes Zen reports and episode descriptions."
        footer={
          <span>
            The {data.providers[other].name} key is {s[keyFor(other)].set ? 'saved' : 'not set'}. Switch provider to change it.
          </span>
        }
      >
        <SettingsRow label="Provider">
          <Tabs
            variant="segmented"
            value={provider}
            onValueChange={(v) => {
              setProvider(v as ProviderId);
              setDefaultModel('');
              setAnalysisModel('');
            }}
            tabs={[
              { value: 'anthropic', label: 'Anthropic' },
              { value: 'openai', label: 'OpenAI' },
            ]}
          />
        </SettingsRow>
        <KeyRow
          field={keyFor(provider)}
          state={s[keyFor(provider)]}
          value={keys[keyFor(provider)]}
          onChange={(v) => setKeys({ ...keys, [keyFor(provider)]: v })}
          onClear={() => void clearKey(keyFor(provider))}
        />
        <SettingsRow label="Description model" help="Writes episode descriptions." field>
          <Select
            aria-label="Description model"
            className="w-full"
            value={defaultModel || NONE}
            onValueChange={(v) => setDefaultModel(v && v !== NONE ? String(v) : '')}
            items={modelItems}
            loading={models.loading}
          />
        </SettingsRow>
        <SettingsRow
          label="Analysis model"
          help={
            <>
              Writes Zen reports. Automatic picks the provider’s strongest model.
              {models.data?.source === 'static' && (
                <span className="mt-1 block">
                  {models.data.error ? `Couldn’t fetch the live model list (${models.data.error}), so these are the defaults.` : 'Save a key to see the full model list.'}
                </span>
              )}
            </>
          }
          field
        >
          <Select
            aria-label="Analysis model"
            className="w-full"
            value={analysisModel || NONE}
            onValueChange={(v) => setAnalysisModel(v && v !== NONE ? String(v) : '')}
            items={analysisItems}
            loading={models.loading}
          />
        </SettingsRow>
        <GroupActions dirty={aiDirty} note={statusNote('ai')}>
          <Button variant="primary" loading={saving === 'ai'} disabled={!aiDirty} onClick={saveAi}>
            Save changes
          </Button>
        </GroupActions>
      </SettingsGroup>

      <SettingsGroup title="AssemblyAI transcription" description="AssemblyAI turns episode audio into transcripts.">
        <KeyRow
          field="assemblyai_api_key"
          state={s.assemblyai_api_key}
          value={keys.assemblyai_api_key}
          onChange={(v) => setKeys({ ...keys, assemblyai_api_key: v })}
          onClear={() => void clearKey('assemblyai_api_key')}
        />
        <SettingsRow
          label="Speech models"
          htmlFor="speech-models"
          help={`In order of preference, separated by commas. Default: ${data.default_speech_models.join(', ')}.`}
          field
        >
          <Input id="speech-models" aria-label="Speech models" value={speechModels} onChange={(e) => setSpeechModels(e.target.value)} />
        </SettingsRow>
        <GroupActions dirty={trDirty} note={statusNote('transcription')}>
          <Button variant="primary" loading={saving === 'transcription'} disabled={!trDirty} onClick={saveTranscription}>
            Save changes
          </Button>
        </GroupActions>
      </SettingsGroup>

      <LocalTranscription />

      <SettingsGroup title="Explicit language" description="Checks each new transcript, however it was made, for swearing and slurs in English.">
        <SettingsRow
          label="Mark episodes explicit automatically"
          help="Podcast apps ask for sweary episodes to be labelled. This only turns the label on; you can turn it off on the episode."
        >
          <span className="flex items-center gap-3">
            {statusNote('explicit')}
            <Switch checked={s.auto_explicit} disabled={saving === 'explicit'} onCheckedChange={(v: boolean) => void save('explicit', { auto_explicit: v })} aria-label="Mark episodes explicit automatically" />
          </span>
        </SettingsRow>
      </SettingsGroup>

      <GlossaryEditor />
    </SettingsPage>
  );
}
