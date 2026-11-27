/** Publish now, schedule (in the show's time zone), unpublish or archive. */
import { useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { CalendarBlank, Info } from '@phosphor-icons/react';
import { formatDateTime } from '../../../components/format';
import { FieldLabel } from '../../../components/ui';
import type { AdminEpisode } from './types';

type Choice = 'draft' | 'now' | 'schedule' | 'archived';

function initialChoice(e: AdminEpisode): Choice {
  if (e.status === 'archived') return 'archived';
  if (e.status === 'scheduled' && !e.is_live) return 'schedule';
  if (e.status === 'draft') return 'draft';
  return 'now';
}

function nextMorning(): string {
  const d = new Date(Date.now() + 86400_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T09:00`;
}

export function PublishSection({
  episode,
  timezone,
  saving,
  readOnly,
  audioPending,
  onApply,
}: {
  episode: AdminEpisode;
  timezone: string;
  saving: boolean;
  readOnly: boolean;
  audioPending: boolean;
  onApply: (patch: { status: string; published_at_local?: string }) => void;
}) {
  const [choice, setChoice] = useState<Choice>(initialChoice(episode));
  const [when, setWhen] = useState(episode.status === 'scheduled' && episode.published_local ? episode.published_local : nextMorning());
  const noAudio = !episode.audio_key;
  const live = episode.is_live;

  let summary: string;
  if (episode.status === 'archived') summary = 'Archived: hidden from the feed and the website.';
  else if (live) summary = `Published ${formatDateTime(episode.published_at, timezone)}.`;
  else if (episode.status === 'scheduled') summary = `Scheduled for ${formatDateTime(episode.published_at, timezone)} (${timezone}).`;
  else if (episode.meta.publish_after_audio) summary = 'Draft: it will go live as soon as the audio download finishes.';
  else summary = 'Draft: only people signed in to PodKit can see it.';

  return (
    <div className="space-y-4">
      <p className="text-sm text-kumo-default">{summary}</p>
      {noAudio && !audioPending && <Banner variant="alert" icon={<Info weight="fill" />} description="Add the audio before publishing or scheduling." />}
      {!readOnly && (
        <>
          <Tabs
            variant="segmented"
            value={choice}
            onValueChange={(v) => setChoice(v as Choice)}
            tabs={[
              { value: 'draft', label: 'Draft' },
              { value: 'now', label: live ? 'Published' : 'Publish now' },
              { value: 'schedule', label: 'Schedule' },
              { value: 'archived', label: 'Archive' },
            ]}
          />
          {choice === 'schedule' && (
            <div className="max-w-xs">
              <FieldLabel htmlFor="publish-at" hint={`(${timezone})`}>
                Publish at
              </FieldLabel>
              <input
                id="publish-at"
                type="datetime-local"
                value={when}
                onChange={(e) => setWhen(e.target.value)}
                className="h-9 w-full rounded-lg border border-kumo-line bg-kumo-base px-2 text-sm text-kumo-default focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
              />
            </div>
          )}
          {choice === 'now' && live && (
            <div className="max-w-xs">
              <FieldLabel htmlFor="published-at" hint={`(${timezone})`}>
                Publish date
              </FieldLabel>
              <input
                id="published-at"
                type="datetime-local"
                value={when === nextMorning() && episode.published_local ? episode.published_local : when}
                onChange={(e) => setWhen(e.target.value)}
                className="h-9 w-full rounded-lg border border-kumo-line bg-kumo-base px-2 text-sm text-kumo-default focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
              />
              <p className="mt-1 text-xs text-kumo-subtle">Changing the date of a published episode reorders the feed.</p>
            </div>
          )}
          <div>
            <Button
              variant="primary"
              icon={choice === 'schedule' ? CalendarBlank : undefined}
              loading={saving}
              disabled={(choice === 'now' || choice === 'schedule') && noAudio && !audioPending}
              onClick={() => {
                if (choice === 'draft') onApply({ status: 'draft' });
                else if (choice === 'archived') onApply({ status: 'archived' });
                else if (choice === 'schedule') onApply({ status: 'scheduled', published_at_local: when });
                else if (live && episode.published_local && when !== nextMorning() && when !== episode.published_local) onApply({ status: 'published', published_at_local: when });
                else onApply({ status: 'published' });
              }}
            >
              {choice === 'draft'
                ? episode.status === 'draft'
                  ? 'Save as draft'
                  : 'Unpublish (move to drafts)'
                : choice === 'archived'
                  ? 'Archive episode'
                  : choice === 'schedule'
                    ? 'Schedule episode'
                    : live
                      ? 'Save'
                      : noAudio && audioPending
                        ? 'Publish when the audio arrives'
                        : 'Publish now'}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
