/** Light / dark / system mode for the console. Kumo reads data-mode on <html>. */
import { useEffect, useState } from 'react';

export type Mode = 'light' | 'dark' | 'system';
const KEY = 'podkit.mode';

export function storedMode(): Mode {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

function systemDark(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
}

export function applyMode(mode: Mode): void {
  const dark = mode === 'dark' || (mode === 'system' && systemDark());
  document.documentElement.setAttribute('data-mode', dark ? 'dark' : 'light');
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
}

/** The mode actually shown (system resolved to light or dark). */
export function effectiveDark(mode: Mode): boolean {
  return mode === 'dark' || (mode === 'system' && systemDark());
}

export function useMode(): [Mode, (m: Mode) => void] {
  const [mode, setMode] = useState<Mode>(storedMode);
  useEffect(() => {
    applyMode(mode);
    if (mode !== 'system' || typeof matchMedia !== 'function') return;
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const on = () => applyMode('system');
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [mode]);
  const set = (m: Mode) => {
    try {
      if (m === 'system') localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, m);
    } catch {
      /* storage unavailable */
    }
    setMode(m);
  };
  return [mode, set];
}
