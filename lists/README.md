# PodKit's app and bot list

`agents.json` adds to the [OPAWG podcast user-agent lists](https://github.com/opawg/user-agents-v2),
which PodKit uses to recognise podcast apps and keep bots out of download counts. Every PodKit
deployment downloads this file from the `main` branch once a day, so a change here reaches every
show within a day of being merged. Each deployment's *Apps and bots* admin page shows when it last
checked.

## What goes here

- **`bots`**: bots, scrapers and AI data collectors that OPAWG doesn't list yet. Each entry has a
  `name`, a `pattern` (JavaScript regular expression, matched case-insensitively) and `examples`
  (real user agents the pattern must match).
- **`apps`**: podcast apps OPAWG doesn't know or gets wrong. Matched before OPAWG's apps,
  case-sensitively. Optional `platform` sets the PodKit platform key.
- **`platforms`**: OPAWG app name → PodKit platform key. Keeps existing stats grouped the same
  (`Apple Podcasts` → `apple`). OPAWG apps not listed here get a key made from their name.
- **`bot_keywords`**: lower-case fragments that mark a user agent as a bot when nothing else
  matched. At least five characters each.
- **`networks`**: IP ranges whose requests are never counted (scraper farms posing as real apps).
  No wider than /16 for IPv4 or /32 for IPv6.

## Before you commit

1. Prefer a pull request to OPAWG's `bots.json` or `apps.json`: then every podcast host benefits.
   Add the entry here meanwhile, and remove it once OPAWG has it.
2. Run `npm test`. `test/stats-lists.test.ts` checks this file the way deployments will: patterns
   must compile and match their examples, and well-known listener apps must still count as listeners.
   A deployment rejects a version that fails these checks and keeps the previous one.
3. Bump `updated`. Keep `schema` at 1 unless the format changes; deployments refuse a schema they
   don't understand.

After merging, an admin can re-check past downloads on the *Apps and bots* page to apply the change
to history.
