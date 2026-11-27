import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const siteRoutes = new Hono<AppEnv>();
