import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const mediaRoutes = new Hono<AppEnv>();
