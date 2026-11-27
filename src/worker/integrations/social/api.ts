import { Hono } from 'hono';
import type { AppEnv } from '../../types';

export const socialApi = new Hono<AppEnv>();
