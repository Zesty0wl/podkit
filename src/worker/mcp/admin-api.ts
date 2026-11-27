import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const mcpAdminApi = new Hono<AppEnv>();
