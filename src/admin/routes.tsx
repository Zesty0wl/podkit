/**
 * Admin console routes and navigation. Each feature owns the files under pages/<feature>/.
 * Pages are lazy-loaded so the first load only pulls the shell and the current page.
 */
import { lazy, type ComponentType, type LazyExoticComponent } from 'react';
import type { Role } from './lib/session';

export interface RouteDef {
  path: string;
  component: LazyExoticComponent<ComponentType>;
  /** Minimum role; omitted = public (login/setup pages). */
  role?: Role;
  /** Render without the app chrome (login, setup). */
  bare?: boolean;
  /** Only on deployments that have this optional feature; elsewhere the page doesn't exist. */
  feature?: 'vault';
}

const p = (load: () => Promise<{ default: ComponentType }>) => lazy(load);

export const ROUTES: RouteDef[] = [
  // Core
  { path: '/admin/login', component: p(() => import('./pages/core/Login')), bare: true },
  { path: '/admin/setup', component: p(() => import('./pages/core/Setup')), bare: true },
  { path: '/admin/password/:token', component: p(() => import('./pages/core/SetPassword')), bare: true },
  { path: '/admin/email-link', component: p(() => import('./pages/core/EmailLink')), bare: true },
  { path: '/admin/recover', component: p(() => import('./pages/core/Recover')), bare: true },
  { path: '/admin/episodes', component: p(() => import('./pages/core/Episodes')), role: 'report' },
  { path: '/admin/episodes/new', component: p(() => import('./pages/core/EpisodeEditor')), role: 'editor' },
  { path: '/admin/episodes/:id', component: p(() => import('./pages/core/EpisodeEditor')), role: 'report' },
  { path: '/admin/episodes/:id/social', component: p(() => import('./pages/social/EpisodeSocial')), role: 'editor' },
  { path: '/admin/show', component: p(() => import('./pages/core/ShowSettings')), role: 'admin' },
  { path: '/admin/distribution', component: p(() => import('./pages/core/Distribution')), role: 'admin' },
  { path: '/admin/website', component: p(() => import('./pages/core/Website')), role: 'admin' },
  { path: '/admin/users', component: p(() => import('./pages/core/Users')), role: 'admin' },
  { path: '/admin/account', component: p(() => import('./pages/core/Account')), role: 'report' },
  { path: '/admin/activity', component: p(() => import('./pages/core/Activity')), role: 'report' },
  { path: '/admin/backup', component: p(() => import('./pages/core/Backup')), role: 'admin' },

  // Stats
  { path: '/admin', component: p(() => import('./pages/stats/Dashboard')), role: 'report' },
  { path: '/admin/stats', component: p(() => import('./pages/stats/Explorer')), role: 'report' },
  { path: '/admin/stats/episodes/:slug', component: p(() => import('./pages/stats/EpisodeStats')), role: 'report' },
  { path: '/admin/stats/downloads', component: p(() => import('./pages/stats/DownloadLog')), role: 'report' },
  { path: '/admin/apps-and-bots', component: p(() => import('./pages/stats/AppsAndBots')), role: 'report' },

  // AI, transcription, MCP
  { path: '/admin/zen', component: p(() => import('./pages/zen/ZenDashboard')), role: 'editor' },
  { path: '/admin/zen/responses/:id', component: p(() => import('./pages/zen/ZenResponse')), role: 'editor' },
  { path: '/admin/zen/prompts', component: p(() => import('./pages/zen/ZenPrompts')), role: 'admin' },
  { path: '/admin/ai', component: p(() => import('./pages/zen/AiSettings')), role: 'admin' },
  { path: '/admin/mcp', component: p(() => import('./pages/mcp/McpSettings')), role: 'admin' },

  // Integrations
  { path: '/admin/social', component: p(() => import('./pages/social/SocialSettings')), role: 'admin' },
  { path: '/admin/youtube', component: p(() => import('./pages/youtube/YouTube')), role: 'admin' },
  { path: '/admin/podcastindex', component: p(() => import('./pages/podcastindex/PodcastIndex')), role: 'admin' },
  { path: '/admin/vault', component: p(() => import('./pages/vault/VaultSettings')), role: 'admin', feature: 'vault' },
];

export interface NavItem {
  label: string;
  href: string;
  icon: string; // Phosphor icon name, resolved by the shell
  role: Role;
  /** Only listed once this integration is set up (the page itself stays reachable by URL). */
  feature?: 'vault';
}
export interface NavGroup {
  label: string;
  items: NavItem[];
}

export const NAV: NavGroup[] = [
  {
    label: 'Podcast',
    items: [
      { label: 'Dashboard', href: '/admin', icon: 'House', role: 'report' },
      { label: 'Episodes', href: '/admin/episodes', icon: 'Microphone', role: 'report' },
      { label: 'Analytics', href: '/admin/stats', icon: 'ChartLine', role: 'report' },
      { label: 'Zen insights', href: '/admin/zen', icon: 'Sparkle', role: 'editor' },
    ],
  },
  {
    label: 'Show',
    items: [
      { label: 'Show settings', href: '/admin/show', icon: 'Broadcast', role: 'admin' },
      { label: 'Website', href: '/admin/website', icon: 'Browser', role: 'admin' },
      { label: 'Distribution', href: '/admin/distribution', icon: 'ShareNetwork', role: 'admin' },
    ],
  },
  {
    label: 'Integrations',
    items: [
      { label: 'Social media', href: '/admin/social', icon: 'ChatsCircle', role: 'admin' },
      { label: 'YouTube', href: '/admin/youtube', icon: 'YoutubeLogo', role: 'admin' },
      { label: 'Podcast Index', href: '/admin/podcastindex', icon: 'MagnifyingGlass', role: 'admin' },
      { label: 'AI & transcription', href: '/admin/ai', icon: 'Brain', role: 'admin' },
      { label: 'MCP server', href: '/admin/mcp', icon: 'Plugs', role: 'admin' },
      { label: 'Riffology Vault', href: '/admin/vault', icon: 'Vault', role: 'admin', feature: 'vault' },
    ],
  },
  {
    label: 'System',
    items: [
      { label: 'Users', href: '/admin/users', icon: 'Users', role: 'admin' },
      { label: 'Activity', href: '/admin/activity', icon: 'ListBullets', role: 'report' },
      { label: 'Apps and bots', href: '/admin/apps-and-bots', icon: 'ShieldCheck', role: 'report' },
      { label: 'Backup', href: '/admin/backup', icon: 'Archive', role: 'admin' },
    ],
  },
];
