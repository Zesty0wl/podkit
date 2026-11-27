/**
 * App-wide toasts. The shell mounts <Toasty toastManager={toasts}>; any page can call
 * notify.success('Saved') / notify.error(err) without hooks.
 */
import { createKumoToastManager } from '@cloudflare/kumo/components/toast';

export const toasts = createKumoToastManager();

function message(e: unknown): string {
  if (e instanceof Error) return e.message;
  return typeof e === 'string' ? e : 'Something went wrong';
}

export const notify = {
  success: (title: string, description?: string) => toasts.add({ title, description, variant: 'success' }),
  info: (title: string, description?: string) => toasts.add({ title, description, variant: 'info' }),
  warning: (title: string, description?: string) => toasts.add({ title, description, variant: 'warning' }),
  error: (e: unknown, title = 'Something went wrong') => toasts.add({ title, description: message(e), variant: 'error' }),
};
