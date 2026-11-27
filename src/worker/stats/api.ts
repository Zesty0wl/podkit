import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const statsApi = new Hono<AppEnv>();
