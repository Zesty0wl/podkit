import { Hono } from 'hono';
import type { AppEnv } from '../../types';

export const oauthRoutes = new Hono<AppEnv>();
