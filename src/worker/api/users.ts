import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const usersApi = new Hono<AppEnv>();
