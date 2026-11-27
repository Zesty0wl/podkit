import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const activityApi = new Hono<AppEnv>();
