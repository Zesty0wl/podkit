import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const mcpRoutes = new Hono<AppEnv>();
