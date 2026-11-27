import { Hono } from 'hono';
import type { AppEnv } from '../../types';

export const zenApi = new Hono<AppEnv>();
