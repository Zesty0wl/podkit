/** A tiny history-API router: enough for the admin console without a routing dependency. */
import { createContext, useContext, useEffect, useMemo, useState, type AnchorHTMLAttributes, type MouseEvent } from 'react';

type Loc = { pathname: string; search: string };
const RouterCtx = createContext<{ loc: Loc; params: Record<string, string> }>({
  loc: { pathname: '/', search: '' },
  params: {},
});

const listeners = new Set<() => void>();
function current(): Loc {
  return { pathname: location.pathname, search: location.search };
}

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (opts.replace) history.replaceState(null, '', to);
  else history.pushState(null, '', to);
  listeners.forEach((l) => l());
  window.scrollTo(0, 0);
}

export function useLocation(): Loc {
  const [loc, setLoc] = useState(current);
  useEffect(() => {
    const on = () => setLoc(current());
    listeners.add(on);
    window.addEventListener('popstate', on);
    return () => {
      listeners.delete(on);
      window.removeEventListener('popstate', on);
    };
  }, []);
  return loc;
}

export function useSearchParams(): URLSearchParams {
  const loc = useContext(RouterCtx).loc;
  return useMemo(() => new URLSearchParams(loc.search), [loc.search]);
}

/** Update query parameters without adding a history entry. */
export function setSearchParams(patch: Record<string, string | null | undefined>) {
  const sp = new URLSearchParams(location.search);
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined || v === '') sp.delete(k);
    else sp.set(k, v);
  }
  const qs = sp.toString();
  navigate(location.pathname + (qs ? `?${qs}` : ''), { replace: true });
}

export function useParams<T extends Record<string, string> = Record<string, string>>(): T {
  return useContext(RouterCtx).params as T;
}

/** Match "/admin/episodes/:id" style patterns. A trailing "/*" matches any suffix. */
export function matchPath(pattern: string, pathname: string): Record<string, string> | null {
  const p = pattern.replace(/\/+$/, '') || '/';
  const path = pathname.replace(/\/+$/, '') || '/';
  const wildcard = p.endsWith('/*');
  const pParts = (wildcard ? p.slice(0, -2) : p).split('/');
  const parts = path.split('/');
  if (wildcard ? parts.length < pParts.length : parts.length !== pParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pParts.length; i++) {
    const a = pParts[i];
    if (a.startsWith(':')) params[a.slice(1)] = decodeURIComponent(parts[i]);
    else if (a !== parts[i]) return null;
  }
  return params;
}

export function RouterProvider({ loc, params, children }: { loc: Loc; params: Record<string, string>; children: React.ReactNode }) {
  return <RouterCtx.Provider value={{ loc, params }}>{children}</RouterCtx.Provider>;
}

/** Client-side link. Modifier clicks and external links behave normally. */
export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (rest.target && rest.target !== '_self') return;
    if (!href.startsWith('/') || href.startsWith('//') || !href.startsWith('/admin')) return;
    e.preventDefault();
    navigate(href);
  };
  return <a href={href} onClick={handle} {...rest} />;
}
