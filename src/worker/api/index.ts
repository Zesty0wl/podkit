/** JSON API for the admin console. Each feature owns its router file. */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { authApi } from './auth';
import { episodesApi } from './episodes';
import { podcastApi } from './podcast';
import { usersApi } from './users';
import { uploadsApi } from './uploads';
import { jobsApi } from './jobs-api';
import { activityApi } from './activity';
import { backupApi } from './backup';
import { statsApi } from '../stats/api';
import { zenApi } from '../integrations/zen/api';
import { transcriptApi } from '../integrations/assemblyai/api';
import { socialApi } from '../integrations/social/api';
import { youtubeApi } from '../integrations/youtube/api';
import { signInSettingsApi } from '../sign-in/settings-api';
import { accountApi } from '../sign-in/account-api';
import { podcastIndexApi } from '../integrations/podcastindex/api';
import { vaultApi } from '../integrations/vault/api';
import { mcpAdminApi } from '../mcp/admin-api';
import { importApi } from './import';

export const apiRoutes = new Hono<AppEnv>()
  .route('/auth', authApi) //               /api/auth/*        login, logout, me, setup, password links
  .route('/auth', accountApi) //            /api/auth/*        emailed codes, connected accounts, sessions, recovery
  .route('/sign-in', signInSettingsApi) //  /api/sign-in/*     which sign-in methods are on
  .route('/episodes', episodesApi) //       /api/episodes/*
  .route('/podcast', podcastApi) //         /api/podcast/*     show settings, distribution, website/theme
  .route('/users', usersApi) //             /api/users/*
  .route('/uploads', uploadsApi) //         /api/uploads/*     multipart uploads to R2
  .route('/jobs', jobsApi) //               /api/jobs/:id
  .route('/activity', activityApi) //       /api/activity
  .route('/backup', backupApi) //           /api/backup/*
  .route('/stats', statsApi) //             /api/stats/*
  .route('/zen', zenApi) //                 /api/zen/*         AI settings, reports, prompts, descriptions
  .route('/transcripts', transcriptApi) //  /api/transcripts/* AssemblyAI + webhook
  .route('/social', socialApi) //           /api/social/*
  .route('/youtube', youtubeApi) //         /api/youtube/*
  .route('/podcastindex', podcastIndexApi) // /api/podcastindex/*
  .route('/vault', vaultApi) //             /api/vault/*
  .route('/mcp', mcpAdminApi) //            /api/mcp/*         tokens + enable switch
  .route('/import', importApi); //          /api/import/*      Docker PodKit migration endpoint
