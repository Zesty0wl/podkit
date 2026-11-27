# Admin console design

The console follows Apple's Human Interface Guidelines (clarity, deference, depth) on top of Kumo
components. When in doubt, ask "what would macOS System Settings or a first-party Apple app do?"

## Principles

1. **Content first, chrome second.** The data or the task is the hero. No decorative icons, no emoji,
   no gradients, no badges that repeat what a heading already says. One clear primary action per view.
2. **Clear hierarchy through type and space, not boxes.** Use the type scale and whitespace to group
   things. Nest at most one level of container (a page → grouped sections). Never a card in a card.
3. **One accent colour.** Kumo's brand blue (`text-kumo-brand`, `bg-kumo-brand`, primary buttons,
   `text-kumo-link`) marks what is interactive or selected. Red is only for destructive actions and
   errors; green/orange only for status. Everything else is neutral greys.
4. **Familiar controls.** Standard buttons with text labels, switches for on/off settings, segmented
   controls for 2–4 mutually exclusive views, menus for overflow. Icon-only buttons only for
   universally understood actions in tight spaces (delete in a row, close, more `…`), always with an
   `aria-label` and a tooltip/title.
5. **Light and dark are equals.** Every view must look right in both. Use Kumo tokens only
   (`bg-kumo-base`, `bg-kumo-elevated`, `bg-kumo-recessed`, `text-kumo-strong/default/subtle`,
   `ring-kumo-line`); never hard-coded colours. Check both with the top-bar toggle.

## Layout

- The shell sets the page width (`max-w-6xl`) and padding. Pages don't add their own outer padding.
  Narrow, form-like pages may constrain themselves further (`max-w-3xl`).
- Page = `PageHeader` (large title, one-line description, at most two actions on the right) followed by
  sections spaced `gap-8`.
- **Grouped sections** (`Section` in `components/ui.tsx`): rounded-xl, `bg-kumo-base`, hairline ring,
  generous padding (20–24 px). Section titles are sentence case, `text-lg font-semibold`.
- **Settings pages** look like System Settings: a label on the left, control on the right on wide
  screens, rows separated by hairlines, help text in `text-sm text-kumo-subtle` under the label.
- **Lists over tables** when rows have a title + description (episodes, reports, posts): rows with a
  primary line (`font-medium text-kumo-strong`), a secondary line (`text-sm text-kumo-subtle`, clamp to
  2 lines), metadata in `text-xs text-kumo-subtle`, whole row clickable. Use tables for numeric data.
- Spacing on a 4/8 px rhythm: `gap-2` inside a control group, `gap-4`/`gap-5` inside a section, `gap-8`
  between sections.

## Type

System font (Kumo default: -apple-system/SF Pro). Scale:

| Role | Classes |
|---|---|
| Page title | `text-2xl sm:text-3xl font-semibold text-kumo-strong` |
| Section title | `text-lg font-semibold text-kumo-strong` |
| Row title / emphasis | `text-base font-medium text-kumo-strong` |
| Body | `text-base text-kumo-default` (15–16 px; don't drop body copy to `text-xs`) |
| Secondary | `text-sm text-kumo-subtle` |
| Metadata | `text-xs text-kumo-subtle` |
| Figures | `tabular-nums` |

Sentence case everywhere (titles, buttons, labels). No ALL CAPS labels. British English.

## Controls

- Buttons: `size="base"` by default, `size="lg"` for the one primary call to action of a view. Never
  `xs`/`sm` buttons as a page's main actions. Text labels ("Run analysis", "Save changes"), no icon
  unless it adds meaning (e.g. an external link).
- Destructive actions: secondary-destructive or a confirmation dialog, never one click.
- Selection tiles / radio cards: `ring-2 ring-kumo-brand` when selected, hairline ring otherwise.
- Relative dates for recent things ("2 days ago", full date in `title`), absolute dates beyond two weeks.
- Empty states: a sentence of what will appear and the action that creates it. No illustrations.

## Icons

GitHub Octicons via `src/admin/components/icons.ts`, 16 px inline / 24 px in navigation. Allowed:
sidebar navigation, the light/dark toggle, external-link and feed links, row actions (delete, more),
status (alert, check). Not allowed: icons in page or section titles, on buttons that already have a
clear label, in list items for decoration, emoji anywhere in the UI (including flags; show country
names or ISO codes).
