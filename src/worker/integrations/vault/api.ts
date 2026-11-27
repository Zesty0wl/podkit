import { Hono } from 'hono';
import type { AppEnv } from '../../types';

export const vaultApi = new Hono<AppEnv>();
