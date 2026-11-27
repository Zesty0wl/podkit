import { Hono } from 'hono';
import type { AppEnv } from '../../types';

export const youtubeApi = new Hono<AppEnv>();
