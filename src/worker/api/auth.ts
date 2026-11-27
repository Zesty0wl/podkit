import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const authApi = new Hono<AppEnv>();
