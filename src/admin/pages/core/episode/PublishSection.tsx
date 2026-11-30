/** Publish now, schedule (in the show's time zone), unpublish or archive. */
import { useState } from 'react';
import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Input } from '@cloudflare/kumo/components/input';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { AlertIcon, CheckIcon, LinkExternalIcon } from '../../../components/icons';
import { StatusBadge } from '../../../components/StatusBadge';
import { formatDateTime } from '../../../components/format';
import type { AdminEpisode } from './types';

type Choice = 'draft' | 'now' | 'schedule' | 'archived';

function initialChoice(e: AdminEpisode): Choice {
  if (e.status === 'archived') return 'archived';
  if (e.status === 'scheduled' && !e.is_live) return 'schedule';
  // A draft is here to be published: offer that first.
  return 'now';
}

function nextMorning(): string {
  const d = new Date(Date.now() + 86400_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T09:00`;
}

const HELP: Record<Choice, string> = {
  draft: 'Only people signed in to PodKit can see it.',
  now: 'It appears in the feed and on the website straight away.',
  schedule: 'It goes live automatically at the time you choose.',
  archived: 'It is hidden from the feed and the website, but nothing is deleted.',
};

export function PublishSection({
  episode,
  timezone,
  saving,
  readOnly,
  audioPending,
  unsaved,
  pageUrl,
  onApply,
}: {
  episode: AdminEpisode;
  timezone: string;
  saving: boolean;
  readOnly: boolean;
  audioPending: boolean;
  /** Other edits are waiting to be saved; they are saved with this action. */
  unsaved?: boolean;
  /** The public episode page, linked once the episode is live. */
  pageUrl?: string;
  /** Resolves true when the change was saved. */
  onApply: (patch: { status: string; published_at_local?: string }) => Promise<boolean>;
}) {
  const [choice, setChoice] = useState<Choice>(initialChoice(episode));
  /** What was just done here, kept on screen (a toast is easy to miss). */
  const [done, setDone] = useState<Choice | 'date' | null>(null);
  const live = episode.is_live;
  const [when, setWhen] = useState(episode.status === 'scheduled' && !live && episode.published_local ? episode.published_local : nextMorning());
  const [pubDate, setPubDate] = useState(episode.published_local ?? '');
  const noAudio = !episode.audio_key;

  let status: string;
  let detail = '';
  if (episode.status === 'archived') {
    status = 'Archived';
    detail = 'Hidden from the feed and the website.';
  } else if (live) {
    status = `Published ${formatDateTime(episode.published_at, timezone)}`;
    detail = 'In the feed and on the website.';
  } else if (episode.status === 'scheduled') {
    status = `Scheduled for ${formatDateTime(episode.published_at, timezone)}`;
    detail = `Goes live automatically (${timezone}).`;
  } else if (episode.meta.publish_after_audio) {
    status = 'Draft, publishing when the audio arrives';
    detail = 'It goes live as soon as the audio download finishes.';
  } else {
    status = 'Draft';
    detail = 'Only people signed in to PodKit can see it.';
  }

  const dateChanged = live && !!episode.published_local && !!pubDate && pubDate !== episode.published_local;
  const needsAudio = (choice === 'now' || choice === 'schedule') && noAudio && !audioPending;

  const label =
    choice === 'draft'
      ? episode.status === 'draft'
        ? 'Keep as draft'
        : 'Move to drafts'
      : choice === 'archived'
        ? episode.status === 'archived'
          ? 'Keep archived'
          : 'Archive episode'
        : choice === 'schedule'
          ? episode.status === 'scheduled' && !live
            ? 'Update schedule'
            : 'Schedule episode'
          : live
            ? 'Save date'
            : noAudio && audioPending
              ? 'Publish when the audio arrives'
              : 'Publish now';

  // Nothing would change: the current state is selected and no date was edited.
  const same =
    (choice === 'draft' && episode.status === 'draft' && !unsaved) ||
    (choice === 'archived' && episode.status === 'archived' && !unsaved) ||
    (choice === 'now' && live && !dateChanged && !unsaved) ||
    (choice === 'schedule' && episode.status === 'scheduled' && !live && when === episode.published_local && !unsaved);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-start gap-3">
        <div className="pt-0.5">
          <StatusBadge status={episode.status as 'draft' | 'scheduled' | 'published' | 'archived'} isLive={live} />
        </div>
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="text-base font-medium text-kumo-strong">{status}</p>
          <p className="text-sm text-kumo-subtle">{detail}</p>
        </div>
      </div>
      {done && (
        <Banner
          variant="default"
          icon={done === 'draft' || done === 'archived' ? undefined : <CheckIcon size={16} className="text-kumo-success" />}
          title={
            done === 'now'
              ? live
                ? 'Published'
                : 'Publishing when the audio arrives'
              : done === 'date'
                ? 'Publish date saved'
                : done === 'schedule'
                  ? 'Scheduled'
                  : done === 'archived'
                    ? 'Archived'
                    : 'Moved to drafts'
          }
          description={
            done === 'now' && live
              ? 'It’s in the feed and on the website now. Podcast apps pick it up the next time they check the feed, usually within an hour.'
              : done === 'now'
                ? 'It goes live as soon as the audio download finishes.'
                : done === 'date'
                  ? 'The feed shows the new date.'
                  : done === 'schedule'
                    ? `It goes live automatically at ${formatDateTime(episode.published_at, timezone)}.`
                    : done === 'archived'
                      ? 'It’s hidden from the feed and the website.'
                      : 'It’s no longer in the feed or on the website.'
          }
        />
      )}
      {live && pageUrl && episode.status !== 'archived' && (
        <div className="flex flex-wrap gap-2">
          <LinkButton href={pageUrl} external variant="secondary">
            Open episode page <LinkExternalIcon size={16} />
          </LinkButton>
        </div>
      )}
      {noAudio && !audioPending && (
        <Banner variant="alert" icon={<AlertIcon size={16} />} description="Add the audio before you publish or schedule this episode." />
      )}
      {!readOnly && (
        <div className="flex flex-col gap-4 border-t border-kumo-line pt-5">
          <div className="-mx-1 flex overflow-x-auto px-1 py-0.5">
            <Tabs
              variant="segmented"
              value={choice}
              onValueChange={(v) => {
                setChoice(v as Choice);
                setDone(null);
              }}
              tabs={[
                { value: 'draft', label: 'Draft' },
                { value: 'now', label: live ? 'Published' : 'Publish now' },
                { value: 'schedule', label: 'Schedule' },
                { value: 'archived', label: 'Archive' },
              ]}
            />
          </div>
          <p className="text-sm text-kumo-subtle">{HELP[choice]}</p>
          {choice === 'schedule' && (
            <div className="max-w-xs">
              <Input label={`Publish at (${timezone})`} type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
            </div>
          )}
          {choice === 'now' && live && (
            <div className="max-w-xs">
              <Input
                label={`Publish date (${timezone})`}
                type="datetime-local"
                value={pubDate}
                onChange={(e) => setPubDate(e.target.value)}
                description="Changing the date of a published episode reorders the feed."
              />
            </div>
          )}
          {/* Already published with nothing changed: no button, so it can't look like it still needs pressing. */}
          {!(same && choice === 'now' && live) && (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
              <Button
                variant="primary"
                size="lg"
                loading={saving}
                disabled={needsAudio || same}
                onClick={async () => {
                  const patch =
                    choice === 'draft'
                      ? { status: 'draft' }
                      : choice === 'archived'
                        ? { status: 'archived' }
                        : choice === 'schedule'
                          ? { status: 'scheduled', published_at_local: when }
                          : dateChanged
                            ? { status: 'published', published_at_local: pubDate }
                            : { status: 'published' };
                  const wasLive = live;
                  if (await onApply(patch)) setDone(choice === 'now' && wasLive && dateChanged ? 'date' : choice);
                }}
              >
                {label}
              </Button>
              {unsaved && <span className="text-sm text-kumo-subtle">Your other unsaved changes are saved at the same time.</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
