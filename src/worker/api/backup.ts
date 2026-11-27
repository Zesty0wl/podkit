import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const backupApi = new Hono<AppEnv>();
