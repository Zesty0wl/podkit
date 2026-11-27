import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const importApi = new Hono<AppEnv>();
