/**
 * The episode's page address (its slug), shown as the full address with only the last part editable.
 * While the episode is a draft the server derives the slug from the title, so this previews that.
 */
import { useState } from 'react';
import { InputGroup } from '@cloudflare/kumo/components/input-group';
import { LinkExternalIcon } from '../../../components/icons';
import { useSession } from '../../../lib/session';
import type { AdminEpisode } from './types';

/** Same rules as the server's slugify (src/worker/api/core/text.ts). */
export function slugify(text: string): string {
  const ascii = text.normalize('NFKD').replace(/[^\x00-\x7F]/g, '');
  const s = ascii
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/[-\s]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s.slice(0, 120).replace(/-+$/, '');
}

/** "https://riffology.co" → { origin, host: "riffology.co" } (falls back to this site). */
export function useSiteOrigin(): { origin: string; host: string } {
  const { session } = useSession();
  const origin = (session.podcast?.public_url || location.origin).replace(/\/+$/, '');
  return { origin, host: origin.replace(/^https?:\/\//, '') };
}

export function PageAddress({
  episode,
  title,
  slug,
  onChange,
  readOnly,
}: {
  episode: AdminEpisode;
  /** Current (possibly unsaved) title. */
  title: string;
  /** Current (possibly unsaved) slug. */
  slug: string;
  onChange: (slug: string) => void;
  readOnly: boolean;
}) {
  const { origin, host } = useSiteOrigin();
  const [editing, setEditing] = useState(false);
  const draft = episode.status === 'draft' && !episode.published_at;
  const slugEdited = slug !== episode.slug;
  // A draft's address follows the title on save unless the address itself was changed.
  const shownSlug = draft && !slugEdited && title !== episode.title ? slugify(title) || episode.slug : slug;
  const prefix = `${host}/episode/`;
  const liveUrl = `${origin}/episode/${encodeURIComponent(episode.slug)}`;

  if (editing && !readOnly) {
    return (
      <div className="flex flex-col gap-2">
        <InputGroup
          label="Page address"
          description={
            episode.is_live
              ? 'Changing it breaks existing links to this page. The feed and the audio are not affected.'
              : 'Lower-case letters, numbers and hyphens. While the episode is a draft, changing the title resets it.'
          }
        >
          <InputGroup.Addon className="pr-0 text-kumo-subtle">{prefix}</InputGroup.Addon>
          <InputGroup.Input
            className="pl-0"
            autoFocus
            value={slug}
            spellCheck={false}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
              onChange(e.target.value.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9_-]/g, ''))
            }
            onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
              if (e.key === 'Enter' || e.key === 'Escape') {
                e.preventDefault();
                if (e.key === 'Escape') onChange(episode.slug);
                setEditing(false);
              }
            }}
          />
        </InputGroup>
        <div className="flex gap-4 text-sm">
          <button type="button" className="font-medium text-kumo-link hover:underline" onClick={() => setEditing(false)}>
            Done
          </button>
          {slugEdited && (
            <button
              type="button"
              className="text-kumo-subtle hover:text-kumo-default hover:underline"
              onClick={() => {
                onChange(episode.slug);
                setEditing(false);
              }}
            >
              Undo change
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <span className="text-sm font-medium text-kumo-default">Page address</span>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        {episode.is_live && !slugEdited ? (
          <a
            href={liveUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-w-0 items-center gap-1.5 text-base text-kumo-link hover:underline"
            title="Open the episode page"
          >
            <span className="truncate">
              {prefix}
              {shownSlug}
            </span>
            <LinkExternalIcon size={14} className="shrink-0" />
          </a>
        ) : (
          <span className="min-w-0 truncate text-base text-kumo-default">
            <span className="text-kumo-subtle">{prefix}</span>
            {shownSlug || '…'}
          </span>
        )}
        {!readOnly && (
          <button
            type="button"
            className="text-sm font-medium text-kumo-link hover:underline"
            onClick={() => {
              if (shownSlug !== slug) onChange(shownSlug);
              setEditing(true);
            }}
          >
            Edit
          </button>
        )}
      </div>
      <p className="text-sm text-kumo-subtle">
        {episode.is_live
          ? 'The episode’s page on your website.'
          : draft && !slugEdited
            ? 'Where the episode’s page will be on your website. It follows the title until you publish.'
            : 'Where the episode’s page will be on your website.'}
      </p>
    </div>
  );
}
