/** AI & transcription settings: provider keys (Anthropic, OpenAI, AssemblyAI), models, glossary. */
import { useEffect, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Loader } from '@cloudflare/kumo/components/loader';
import { Select } from '@cloudflare/kumo/components/select';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Brain, CheckCircle, Microphone, Plus, Trash, XCircle } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi, useJob } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import { useConfirm } from '../../components/ConfirmDialog';
import { errorMessage, JobProgress } from './common';

type ProviderId = 'anthropic' | 'openai';
const NONE = '__none__';
type KeyField = 'anthropic_api_key' | 'openai_api_key' | 'assemblyai_api_key';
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
  } & Record<KeyField, KeyState>;
  providers: Record<ProviderId, { name: string; default_model: string }>;
  default_speech_models: string[];
}
interface Glossary {
  corrections: { from: string; to: string }[];
  boost_terms: string[];
}

const KEY_INFO: Record<KeyField, { label: string; provider: 'anthropic' | 'openai' | 'assemblyai'; help: string }> = {
  anthropic_api_key: { label: 'Anthropic API key', provider: 'anthropic', help: 'From console.anthropic.com → API keys.' },
  openai_api_key: { label: 'OpenAI API key', provider: 'openai', help: 'From platform.openai.com → API keys.' },
  assemblyai_api_key: { label: 'AssemblyAI API key', provider: 'assemblyai', help: 'From assemblyai.com → Dashboard → API keys.' },
};

function KeyEditor({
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
  return (
    <div className="flex flex-col gap-2">
      <SensitiveInput
        label={info.label}
        value={value}
        onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.value)}
        placeholder={state.set ? `Saved (${state.hint}). Enter a new key to replace it.` : 'Not set'}
        description={info.help}
        autoComplete="off"
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" loading={testing} disabled={!state.set && !value.trim()} onClick={() => void run()}>
          Test {value.trim() ? 'this key' : 'saved key'}
        </Button>
        {state.set && (
          <Button size="sm" variant="secondary-destructive" onClick={onClear}>
            Remove saved key
          </Button>
        )}
        {state.set ? <Badge variant="success">Saved</Badge> : <Badge variant="neutral">Not set</Badge>}
        {test && (
          <span className={`flex items-center gap-1 text-sm ${test.ok ? 'text-kumo-success' : 'text-kumo-danger'}`}>
            {test.ok ? <CheckCircle /> : <XCircle />}
            {test.ok ? 'The key works' : test.error}
          </span>
        )}
      </div>
    </div>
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

  const save = async () => {
    setSaving(true);
    setStatus(null);
    try {
      await api.put('/api/transcripts/glossary', {
        corrections: corrections.filter((c) => c.from.trim() && c.to.trim()),
        boost_terms: terms.split('\n').map((t) => t.trim()).filter(Boolean),
      });
      setStatus({ ok: true, msg: 'Glossary saved' });
      await reload();
    } catch (e) {
      setStatus({ ok: false, msg: errorMessage(e) });
    } finally {
      setSaving(false);
    }
  };

  const apply = async () => {
    const ok = await confirm({ title: 'Apply the corrections to every stored transcript?', description: 'Files are changed in place.', confirmLabel: 'Apply' });
    if (!ok) return;
    try {
      const r = await api.post<{ job_id: string }>('/api/transcripts/glossary/apply');
      setApplyJob(r.job_id);
    } catch (e) {
      setStatus({ ok: false, msg: errorMessage(e) });
    }
  };

  const result = job?.status === 'done' ? (job.result as { checked: number; files_changed: number; corrections: number }) : null;

  return (
    <div className="flex flex-col gap-4">
      {confirmEl}
      {error && <Banner variant="error" title="Couldn't load the glossary" description={error.message} />}
      <div>
        <h3 className="font-medium">Corrections</h3>
        <p className="text-sm text-kumo-subtle">
          Names the transcriber often mishears. They're fixed in the spoken text of every new transcript (whole words, any case). Keep this to proper nouns you're sure about.
        </p>
      </div>
      <div className="flex flex-col gap-2">
        {corrections.map((c, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2">
            <Input aria-label="Heard as" placeholder="Heard as" className="w-56" value={c.from} onChange={(e) => setCorrections(corrections.map((x, k) => (k === i ? { ...x, from: e.target.value } : x)))} />
            <span className="text-kumo-subtle">→</span>
            <Input aria-label="Correct spelling" placeholder="Correct spelling" className="w-56" value={c.to} onChange={(e) => setCorrections(corrections.map((x, k) => (k === i ? { ...x, to: e.target.value } : x)))} />
            <Button size="sm" variant="ghost" shape="square" aria-label="Remove correction" icon={<Trash />} onClick={() => setCorrections(corrections.filter((_, k) => k !== i))} />
          </div>
        ))}
        <div>
          <Button size="sm" variant="secondary" icon={<Plus />} onClick={() => setCorrections([...corrections, { from: '', to: '' }])}>
            Add correction
          </Button>
        </div>
      </div>
      <InputArea
        label="Vocabulary"
        description="One term per line (six words at most each): band, album, guest and brand names the show says often. Sent to AssemblyAI so they're heard right first time; correction targets are included automatically."
        value={terms}
        onValueChange={setTerms}
        rows={6}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" loading={saving} onClick={() => void save()}>
          Save glossary
        </Button>
        <Button variant="secondary" disabled={!!applyJob && job?.status !== 'done' && job?.status !== 'error'} onClick={() => void apply()}>
          Apply corrections to existing transcripts
        </Button>
        {status && <span className={`text-sm ${status.ok ? 'text-kumo-success' : 'text-kumo-danger'}`}>{status.msg}</span>}
      </div>
      {applyJob && job?.status !== 'done' && job?.status !== 'error' && <JobProgress job={job} label="Applying corrections" />}
      {result && (
        <Banner variant="default" title="Corrections applied" description={`${result.corrections} correction(s) in ${result.files_changed} of ${result.checked} transcripts.`} />
      )}
      {job?.status === 'error' && <Banner variant="error" title="Couldn't apply the corrections" description={job.error ?? ''} />}
    </div>
  );
}

export default function AiSettings() {
  const { data, error, loading, setData } = useApi<SettingsResponse>('/api/zen/settings');
  const [provider, setProvider] = useState<ProviderId>('anthropic');
  const [defaultModel, setDefaultModel] = useState('');
  const [analysisModel, setAnalysisModel] = useState('');
  const [speechModels, setSpeechModels] = useState('');
  const [keys, setKeys] = useState<Record<KeyField, string>>({ anthropic_api_key: '', openai_api_key: '', assemblyai_api_key: '' });
  const [saving, setSaving] = useState<'ai' | 'transcription' | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string; section: 'ai' | 'transcription' } | null>(null);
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

  const save = async (section: 'ai' | 'transcription', patch: Record<string, unknown>) => {
    setSaving(section);
    setStatus(null);
    try {
      const r = await api.put<{ settings: SettingsResponse['settings'] }>('/api/zen/settings', patch);
      if (data) setData({ ...data, settings: r.settings });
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
  const saveTranscription = () => {
    const patch: Record<string, unknown> = {
      assemblyai_speech_models: speechModels
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    };
    if (keys.assemblyai_api_key.trim()) patch.assemblyai_api_key = keys.assemblyai_api_key.trim();
    void save('transcription', patch);
  };
  const clearKey = async (field: KeyField) => {
    if (!(await confirm({ title: `Remove the saved ${KEY_INFO[field].label}?`, confirmLabel: 'Remove', destructive: true }))) return;
    void save(field === 'assemblyai_api_key' ? 'transcription' : 'ai', { [field]: null });
  };

  const modelItems: Record<string, string> = { [NONE]: `Provider default (${data?.providers[provider]?.default_model ?? ''})` };
  for (const m of models.data?.models ?? []) modelItems[m.id] = m.name === m.id ? m.id : `${m.name} (${m.id})`;
  if (defaultModel && !modelItems[defaultModel]) modelItems[defaultModel] = defaultModel;
  const analysisItems: Record<string, string> = { [NONE]: 'Automatic: strongest available model' };
  for (const m of models.data?.models ?? []) analysisItems[m.id] = m.name === m.id ? m.id : `${m.name} (${m.id})`;
  if (analysisModel && !analysisItems[analysisModel]) analysisItems[analysisModel] = analysisModel;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 p-4 sm:p-6">
      {confirmEl}
      <header>
        <h1 className="text-2xl font-semibold text-kumo-strong">AI & transcription</h1>
        <p className="mt-1 text-sm text-kumo-subtle">
          Keys are encrypted before they're stored and never sent back to the browser. Zen reports and AI descriptions use the provider you choose; transcripts use AssemblyAI.
        </p>
      </header>
      {error && <Banner variant="error" title="Couldn't load settings" description={error.message} />}
      {loading && !data && (
        <div className="flex justify-center p-12">
          <Loader size="lg" />
        </div>
      )}
      {data && (
        <>
          <LayerCard>
            <LayerCard.Secondary className="flex items-center gap-2 font-medium">
              <Brain size={18} /> AI provider (Zen and descriptions)
            </LayerCard.Secondary>
            <LayerCard.Primary className="flex flex-col gap-5">
              <Select
                label="Provider"
                value={provider}
                onValueChange={(v) => {
                  setProvider((v as ProviderId) ?? 'anthropic');
                  setDefaultModel('');
                  setAnalysisModel('');
                }}
                items={{ anthropic: 'Anthropic (Claude)', openai: 'OpenAI (GPT)' }}
              />
              <KeyEditor
                field={provider === 'anthropic' ? 'anthropic_api_key' : 'openai_api_key'}
                state={data.settings[provider === 'anthropic' ? 'anthropic_api_key' : 'openai_api_key']}
                value={keys[provider === 'anthropic' ? 'anthropic_api_key' : 'openai_api_key']}
                onChange={(v) => setKeys({ ...keys, [provider === 'anthropic' ? 'anthropic_api_key' : 'openai_api_key']: v })}
                onClear={() => clearKey(provider === 'anthropic' ? 'anthropic_api_key' : 'openai_api_key')}
              />
              <Select
                label="Default model"
                description="Used for episode descriptions."
                value={defaultModel || NONE}
                onValueChange={(v) => setDefaultModel(v && v !== NONE ? String(v) : '')}
                items={modelItems}
                loading={models.loading}
              />
              <Select
                label="Analysis model"
                description="Used for Zen reports. Automatic picks the provider's strongest model (for example the newest Opus)."
                value={analysisModel || NONE}
                onValueChange={(v) => setAnalysisModel(v && v !== NONE ? String(v) : '')}
                items={analysisItems}
                loading={models.loading}
              />
              {models.data?.source === 'static' && (
                <p className="text-xs text-kumo-subtle">
                  {models.data.error ? `Couldn't fetch the live model list (${models.data.error}); showing defaults.` : 'Save a key to see the full model list.'}
                </p>
              )}
              <div className="flex items-center gap-3">
                <Button variant="primary" loading={saving === 'ai'} onClick={saveAi}>
                  Save AI settings
                </Button>
                {status?.section === 'ai' && <span className={`text-sm ${status.ok ? 'text-kumo-success' : 'text-kumo-danger'}`}>{status.msg}</span>}
              </div>
              <p className="text-xs text-kumo-subtle">
                The other provider's key ({provider === 'anthropic' ? 'OpenAI' : 'Anthropic'}) is {data.settings[provider === 'anthropic' ? 'openai_api_key' : 'anthropic_api_key'].set ? 'saved' : 'not set'}; switch provider above to change it.
              </p>
            </LayerCard.Primary>
          </LayerCard>

          <LayerCard>
            <LayerCard.Secondary className="flex items-center gap-2 font-medium">
              <Microphone size={18} /> Transcription (AssemblyAI)
            </LayerCard.Secondary>
            <LayerCard.Primary className="flex flex-col gap-5">
              <KeyEditor
                field="assemblyai_api_key"
                state={data.settings.assemblyai_api_key}
                value={keys.assemblyai_api_key}
                onChange={(v) => setKeys({ ...keys, assemblyai_api_key: v })}
                onClear={() => clearKey('assemblyai_api_key')}
              />
              <Input
                label="Speech models"
                description={`In order of preference, comma separated. Default: ${data.default_speech_models.join(', ')}.`}
                value={speechModels}
                onChange={(e) => setSpeechModels(e.target.value)}
              />
              <div className="flex items-center gap-3">
                <Button variant="primary" loading={saving === 'transcription'} onClick={saveTranscription}>
                  Save transcription settings
                </Button>
                {status?.section === 'transcription' && <span className={`text-sm ${status.ok ? 'text-kumo-success' : 'text-kumo-danger'}`}>{status.msg}</span>}
              </div>
              <hr className="border-kumo-line" />
              <GlossaryEditor />
            </LayerCard.Primary>
          </LayerCard>
        </>
      )}
    </div>
  );
}
