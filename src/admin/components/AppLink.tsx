/** Anchor that routes /admin links client-side; given to Kumo's LinkProvider. */
import { forwardRef, type MouseEvent } from 'react';
import type { LinkComponentProps } from '@cloudflare/kumo/utils';
import { navigate } from '../lib/router';

export const AppLink = forwardRef<HTMLAnchorElement, LinkComponentProps>(function AppLink({ href, to, onClick, ...rest }, ref) {
  const target = href ?? to ?? '';
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (rest.target && rest.target !== '_self') return;
    if (!target.startsWith('/admin')) return;
    e.preventDefault();
    navigate(target);
  };
  return <a ref={ref} href={target} onClick={handle} {...rest} />;
});
