import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const episodesApi = new Hono<AppEnv>();
