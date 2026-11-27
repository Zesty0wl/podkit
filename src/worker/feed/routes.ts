import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const feedRoutes = new Hono<AppEnv>();
