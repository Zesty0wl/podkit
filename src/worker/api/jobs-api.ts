import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const jobsApi = new Hono<AppEnv>();
