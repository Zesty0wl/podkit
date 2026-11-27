import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const uploadsApi = new Hono<AppEnv>();
