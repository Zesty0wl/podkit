/**
 * Admin console shell: loads the session, enforces setup/sign-in/role rules, and renders the
 * Kumo sidebar + top bar around lazily loaded pages.
 */
import { Suspense, useCallback, useEffect, useMemo, useState, type ComponentType } from 'react';
import { Sidebar, useSidebar } from '@cloudflare/kumo/components/sidebar';
import { Button } from '@cloudflare/kumo/components/button';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Toasty } from '@cloudflare/kumo/components/toast';
import { LinkProvider } from '@cloudflare/kumo/utils';
import {
  ArchiveIcon,
  BroadcastIcon,
  BrowserIcon,
  CommentDiscussionIcon,
  CpuIcon,
  DatabaseIcon,
  DotIcon,
  GraphIcon,
  HomeIcon,
  LightBulbIcon,
  LinkExternalIcon,
  ListUnorderedIcon,
  MoonIcon,
  PeopleIcon,
  PersonIcon,
  PlugIcon,
  PulseIcon,
  RssIcon,
  SearchIcon,
  ShareAndroidIcon,
  ShieldCheckIcon,
  SignOutIcon,
  SunIcon,
  ThreeBarsIcon,
  VideoIcon,
} from './components/icons';
import { NAV, ROUTES, type RouteDef } from './routes';
import { api } from './lib/api';
import { matchPath, navigate, RouterProvider, useLocation } from './lib/router';
import { can, SessionContext, type SessionInfo, NO_METHODS } from './lib/session';
import { AppLink } from './components/AppLink';
import { ErrorBoundary } from './components/ErrorBoundary';
import { toasts } from './components/toast';
import { effectiveDark, useMode, type Mode } from './components/theme-mode';
import { Loading } from './components/ui';

/** NAV icon names (routes.tsx) -> Octicons. */
const ICONS: Record<string, ComponentType<{ className?: string; size?: number }>> = {
  House: HomeIcon,
  Microphone: ListUnorderedIcon,
  ChartLine: GraphIcon,
  Sparkle: LightBulbIcon,
  Broadcast: BroadcastIcon,
  Browser: BrowserIcon,
  ShareNetwork: ShareAndroidIcon,
  ChatsCircle: CommentDiscussionIcon,
  YoutubeLogo: VideoIcon,
  MagnifyingGlass: SearchIcon,
  Brain: CpuIcon,
  Plugs: PlugIcon,
  Vault: DatabaseIcon,
  Users: PeopleIcon,
  ListBullets: PulseIcon,
  Archive: ArchiveIcon,
  ShieldCheck: ShieldCheckIcon,
};

function findRoute(pathname: string): { route: RouteDef; params: Record<string, string> } | null {
  // Prefer literal segments over params (/admin/episodes/new before /admin/episodes/:id).
  const matches = ROUTES.map((route) => ({ route, params: matchPath(route.path, pathname) })).filter((m) => m.params) as {
    route: RouteDef;
    params: Record<string, string>;
  }[];
  matches.sort((a, b) => Object.keys(a.params).length - Object.keys(b.params).length);
  return matches[0] ?? null;
}

const PUBLIC_PATHS = ['/admin/login', '/admin/setup', '/admin/password/', '/admin/email-link', '/admin/recover'];

export function App() {
  const loc = useLocation();
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [loadError, setLoadError] = useState<Error | null>(null);

  const refresh = useCallback(async () => {
    try {
      setSession(await api.get<SessionInfo>('/api/auth/me'));
      setLoadError(null);
    } catch (e) {
      setLoadError(e as Error);
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const match = useMemo(() => findRoute(loc.pathname), [loc.pathname]);

  // Where the current state says we must be instead.
  const redirect = useMemo(() => {
    if (!session) return null;
    const p = loc.pathname;
    const isPublic = PUBLIC_PATHS.some((x) => p === x || p.startsWith(x));
    if (session.needs_setup) return p === '/admin/setup' ? null : '/admin/setup';
    if (!session.user) return isPublic ? null : `/admin/login?next=${encodeURIComponent(p + loc.search)}`;
    if (session.podcast && !session.podcast.setup_completed && session.user.role === 'admin' && !p.startsWith('/admin/setup') && !p.startsWith('/admin/password/')) {
      return '/admin/setup';
    }
    if (p === '/admin/login') {
      const next = new URLSearchParams(loc.search).get('next');
      return next && next.startsWith('/admin') && !next.startsWith('/admin/login') ? next : '/admin';
    }
    return null;
  }, [session, loc.pathname, loc.search]);

  useEffect(() => {
    if (redirect) navigate(redirect, { replace: true });
  }, [redirect]);

  useEffect(() => {
    const show = session?.podcast?.title;
    document.title = show ? `${show} · PodKit` : 'PodKit';
  }, [session?.podcast?.title]);

  let body;
  if (!session) {
    body = loadError ? (
      <div className="flex h-dvh items-center justify-center p-6 text-center">
        <div>
          <p className="text-kumo-default">PodKit couldn't load: {loadError.message}</p>
          <Button className="mt-4" onClick={() => void refresh()}>
            Try again
          </Button>
        </div>
      </div>
    ) : (
      <div className="flex h-dvh items-center justify-center">
        <Loading />
      </div>
    );
  } else if (redirect) {
    body = null;
  } else if (!match || (match.route.feature && !session.features?.[match.route.feature])) {
    body = (
      <Shell session={session}>
        <NotFound />
      </Shell>
    );
  } else {
    const { route, params } = match;
    const Page = route.component;
    const page = (
      <RouterProvider loc={loc} params={params}>
        <ErrorBoundary resetKey={loc.pathname}>
          <Suspense fallback={<Loading />}>
            {route.role && !can(session.user, route.role) ? <NoAccess /> : <Page />}
          </Suspense>
        </ErrorBoundary>
      </RouterProvider>
    );
    body = route.bare ? <div className="min-h-dvh bg-kumo-recessed">{page}</div> : <Shell session={session}>{page}</Shell>;
  }

  return (
    <SessionContext.Provider value={{ session: session ?? { user: null, podcast: null, needs_setup: false, sign_in: NO_METHODS, version: '', features: null }, refresh }}>
      <LinkProvider component={AppLink}>
        <Toasty toastManager={toasts}>{body}</Toasty>
      </LinkProvider>
    </SessionContext.Provider>
  );
}

function NotFound() {
  return (
    <div className="py-16 text-center">
      <h1 className="text-xl font-semibold text-kumo-default">Page not found</h1>
      <p className="mt-2 text-sm text-kumo-subtle">That address isn't part of the console.</p>
      <Button className="mt-4" onClick={() => navigate('/admin')}>
        Go to the dashboard
      </Button>
    </div>
  );
}

function NoAccess() {
  return (
    <div className="py-16 text-center">
      <h1 className="text-xl font-semibold text-kumo-default">You don't have access to this page</h1>
      <p className="mt-2 text-sm text-kumo-subtle">Ask an admin if you need it.</p>
    </div>
  );
}

function activeHref(pathname: string): string | null {
  let best: string | null = null;
  for (const g of NAV)
    for (const i of g.items) {
      const ok = i.href === '/admin' ? pathname === '/admin' || pathname === '/admin/' : pathname === i.href || pathname.startsWith(i.href + '/');
      if (ok && (!best || i.href.length > best.length)) best = i.href;
    }
  return best;
}

function Shell({ session, children }: { session: SessionInfo; children: React.ReactNode }) {
  return (
    <Sidebar.Provider className="h-dvh" collapsible="icon">
      <Nav session={session} />
      <div className="flex min-w-0 flex-1 flex-col bg-kumo-recessed">
        <TopBar session={session} />
        <main id="main" className="relative min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-8 sm:py-8">{children}</div>
        </main>
      </div>
    </Sidebar.Provider>
  );
}

function Nav({ session }: { session: SessionInfo }) {
  const loc = useLocation();
  const { isMobile, setOpenMobile } = useSidebar();
  useEffect(() => {
    if (isMobile) setOpenMobile(false);
  }, [loc.pathname, isMobile, setOpenMobile]);
  const active = activeHref(loc.pathname);
  const groups = NAV.map((g) => ({ ...g, items: g.items.filter((i) => can(session.user, i.role) && (!i.feature || !!session.features?.[i.feature])) })).filter(
    (g) => g.items.length,
  );
  return (
    <Sidebar>
      <Sidebar.Header>
        <a href="/admin" onClick={(e) => (e.preventDefault(), navigate('/admin'))} className="flex min-w-0 items-center gap-2 px-2 font-semibold text-kumo-default">
          <PodKitMark />
          <span className="truncate group-data-[state=collapsed]/sidebar:hidden">PodKit</span>
        </a>
      </Sidebar.Header>
      <Sidebar.Content>
        {groups.map((g) => (
          <Sidebar.Group key={g.label}>
            <Sidebar.GroupLabel>{g.label}</Sidebar.GroupLabel>
            <Sidebar.Menu>
              {g.items.map((i) => (
                <Sidebar.MenuButton key={i.href} href={i.href} icon={ICONS[i.icon] ?? DotIcon} active={active === i.href} tooltip={i.label}>
                  {i.label}
                </Sidebar.MenuButton>
              ))}
            </Sidebar.Menu>
          </Sidebar.Group>
        ))}
      </Sidebar.Content>
      <Sidebar.Footer>
        <span className="truncate px-2 text-xs text-kumo-subtle group-data-[state=collapsed]/sidebar:hidden">PodKit {session.version}</span>
      </Sidebar.Footer>
    </Sidebar>
  );
}

function PodKitMark() {
  return (
    <svg viewBox="0 0 32 32" className="size-6 shrink-0" aria-hidden>
      <rect width="32" height="32" rx="8" fill="#f6821f" />
      <rect x="12" y="6" width="8" height="13" rx="4" fill="#fff" />
      <path d="M9 15a7 7 0 0 0 14 0M16 22v4" stroke="#fff" strokeWidth="2.2" fill="none" strokeLinecap="round" />
    </svg>
  );
}

/** Light/dark switch: one click flips the mode; "Match system" lives in the account menu. */
function ModeToggle({ mode, setMode }: { mode: Mode; setMode: (m: Mode) => void }) {
  const dark = effectiveDark(mode);
  const btn = (value: 'light' | 'dark', Icon: typeof SunIcon, label: string) => {
    const on = dark === (value === 'dark');
    return (
      <button
        type="button"
        aria-pressed={on}
        aria-label={label}
        title={label}
        onClick={() => setMode(value)}
        className={`flex size-8 items-center justify-center rounded-md transition-colors focus-visible:outline-2 focus-visible:outline-kumo-focus ${
          on ? 'bg-kumo-base text-kumo-strong shadow-xs ring ring-kumo-line' : 'text-kumo-subtle hover:text-kumo-default'
        }`}
      >
        <Icon size={16} aria-hidden />
      </button>
    );
  };
  return (
    <div role="group" aria-label="Colour mode" className="flex items-center gap-0.5 rounded-lg bg-kumo-recessed p-0.5 ring ring-kumo-hairline">
      {btn('light', SunIcon, 'Light mode')}
      {btn('dark', MoonIcon, 'Dark mode')}
    </div>
  );
}

function TopBar({ session }: { session: SessionInfo }) {
  const [mode, setMode] = useMode();
  const { toggleSidebar } = useSidebar();
  const p = session.podcast;
  const signOut = async () => {
    await api.post('/api/auth/logout').catch(() => {});
    location.href = '/admin/login';
  };
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-kumo-line bg-kumo-base px-3 sm:px-4">
      <Button variant="ghost" shape="square" icon={<ThreeBarsIcon size={16} />} aria-label="Toggle navigation" onClick={toggleSidebar} />
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {p?.artwork_url ? (
          <img src={p.artwork_url} alt="" className="size-8 shrink-0 rounded-md border border-kumo-line object-cover" />
        ) : (
          <span className="size-8 shrink-0 rounded-md bg-kumo-tint" aria-hidden />
        )}
        <span className="truncate font-medium text-kumo-default">{p?.title ?? 'PodKit'}</span>
      </div>
      {p && (
        <div className="hidden items-center gap-1 sm:flex">
          <a href={p.public_url} target="_blank" rel="noreferrer" className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-sm text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default">
            Website <LinkExternalIcon size={12} aria-hidden />
          </a>
          <a href={`${p.public_url}/feed.xml`} target="_blank" rel="noreferrer" className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-sm text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default">
            <RssIcon size={12} aria-hidden /> Feed
          </a>
        </div>
      )}
      <ModeToggle mode={mode} setMode={setMode} />
      <DropdownMenu>
        <DropdownMenu.Trigger
          render={
            <Button variant="ghost" aria-label="Account menu">
              <span className="max-w-32 truncate">{session.user?.username}</span>
            </Button>
          }
        />
        <DropdownMenu.Content>
          <DropdownMenu.Group>
            <DropdownMenu.Label>
              {session.user?.email} · {session.user?.role}
            </DropdownMenu.Label>
            <DropdownMenu.Item onClick={() => navigate('/admin/account')}>
              Your account
            </DropdownMenu.Item>
            {p && (
              <DropdownMenu.Item onClick={() => window.open(p.public_url, '_blank', 'noopener')}>
                View website
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Group>
          <DropdownMenu.Separator />
          <DropdownMenu.Group>
            <DropdownMenu.Label>Appearance</DropdownMenu.Label>
            <DropdownMenu.RadioGroup value={mode} onValueChange={(v: Mode) => setMode(v)}>
              <DropdownMenu.RadioItem value="light">Light</DropdownMenu.RadioItem>
              <DropdownMenu.RadioItem value="dark">Dark</DropdownMenu.RadioItem>
              <DropdownMenu.RadioItem value="system">Match system</DropdownMenu.RadioItem>
            </DropdownMenu.RadioGroup>
          </DropdownMenu.Group>
          <DropdownMenu.Separator />
          <DropdownMenu.Item onClick={signOut}>
            Sign out
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
    </header>
  );
}
