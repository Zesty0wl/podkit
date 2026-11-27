import { Hono } from 'hono';
import type { AppEnv } from '../../types';

export const transcriptApi = new Hono<AppEnv>();
