/** Footer links shown on every public page: PodKit's source and the bzwrd credit. */
export const SOURCE_URL = 'https://github.com/Zesty0wl/podkit';
export const SOURCE_LABEL = 'PodKit on GitHub';

/** The GitHub mark, 16 x 16 (Octicons `mark-github`, MIT). */
export const GITHUB_MARK_PATH =
  'M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656';

export const CREDIT_URL = 'https://bzwrd.co.uk';

/**
 * "Designed by bzwrd", from components/embed.html in the bzwrd brand pack. The dark and light
 * variants are joined with light-dark(), so it follows the page's colour mode. The wordmark stays
 * lowercase and the caret keeps its own colours, whatever the show's theme.
 */
export const CREDIT_CSS =
  'footer .bzwrd-credit{display:inline-flex;align-items:center;gap:.5em;text-decoration:none;text-transform:none;letter-spacing:0;' +
  'font:400 13px/1 "Geist Mono","JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;color:#787F8A}' +
  '.bzwrd-credit__wm{display:inline-flex;align-items:center;gap:.32em;font-weight:500;letter-spacing:-.03em;color:inherit;color:light-dark(#121419,#F4F5F7)}' +
  '.bzwrd-credit__caret{display:inline-block;width:.42em;height:.95em;border-radius:1px;background:#A3CC00;background:light-dark(#A3CC00,#CCFF00);animation:bzwrd-blink 1.1s step-end infinite}' +
  '@keyframes bzwrd-blink{0%{opacity:1}50%{opacity:0}100%{opacity:1}}' +
  '@media (prefers-reduced-motion:reduce){.bzwrd-credit__caret{animation:none}}';
