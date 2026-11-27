import { Hono } from 'hono';
import type { AppEnv } from '../../types';

export const podcastIndexApi = new Hono<AppEnv>();
