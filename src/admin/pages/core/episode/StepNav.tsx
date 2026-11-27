/** The editor's steps: a vertical list with progress on wide screens, a scrolling row on narrow ones. */
import { CheckIcon } from '../../../components/icons';

export interface Step {
  value: string;
  label: string;
  /** One line of progress, e.g. "1:20:02 · MP3" or "Not added yet". */
  hint: string;
  done: boolean;
}

function Marker({ n, done, current }: { n: number; done: boolean; current: boolean }) {
  const base = 'flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums';
  if (current) return <span className={`${base} bg-kumo-brand text-white`}>{done ? <CheckIcon size={14} /> : n}</span>;
  if (done)
    return (
      <span className={`${base} bg-kumo-success/15 text-kumo-success`}>
        <CheckIcon size={14} />
      </span>
    );
  return <span className={`${base} text-kumo-subtle ring ring-kumo-line`}>{n}</span>;
}

export function StepNav({ steps, current, onSelect }: { steps: Step[]; current: string; onSelect: (value: string) => void }) {
  return (
    <nav aria-label="Episode steps" className="lg:sticky lg:top-6 lg:self-start">
      <ol className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1 lg:mx-0 lg:flex-col lg:overflow-visible lg:px-0 lg:pb-0">
        {steps.map((s, i) => {
          const on = s.value === current;
          return (
            <li key={s.value} className="shrink-0 lg:shrink">
              <button
                type="button"
                aria-current={on ? 'step' : undefined}
                onClick={() => onSelect(s.value)}
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-kumo-focus lg:items-start lg:py-2.5 ${
                  on ? 'bg-kumo-base ring ring-kumo-line' : 'hover:bg-kumo-tint'
                }`}
              >
                <Marker n={i + 1} done={s.done} current={on} />
                <span className="flex min-w-0 flex-col">
                  <span className={`whitespace-nowrap text-sm font-medium ${on ? 'text-kumo-strong' : 'text-kumo-default'}`}>{s.label}</span>
                  <span className="hidden truncate text-xs text-kumo-subtle lg:block">{s.hint}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
