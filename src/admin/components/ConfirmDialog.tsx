/**
 * Confirmation dialog. `useConfirm()` returns [element, ask]; `await ask({...})` resolves true
 * when the user confirms. Optionally requires typing a word (e.g. RESTORE) first.
 */
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { Input } from '@cloudflare/kumo/components/input';

export interface ConfirmOptions {
  title: string;
  description?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  /** The user must type this exactly before confirming. */
  typeToConfirm?: string;
}

export function useConfirm(): [ReactNode, (o: ConfirmOptions) => Promise<boolean>] {
  const [opts, setOpts] = useState<ConfirmOptions | null>(null);
  const [typed, setTyped] = useState('');
  const resolver = useRef<((v: boolean) => void) | null>(null);

  const ask = useCallback((o: ConfirmOptions) => {
    setTyped('');
    setOpts(o);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const close = (v: boolean) => {
    resolver.current?.(v);
    resolver.current = null;
    setOpts(null);
  };

  const ready = !opts?.typeToConfirm || typed === opts.typeToConfirm;
  const element = (
    <Dialog.Root open={!!opts} onOpenChange={(o: boolean) => !o && close(false)}>
      <Dialog size="base" className="p-6">
        <Dialog.Title className="text-lg font-semibold">{opts?.title}</Dialog.Title>
        {opts?.description && <Dialog.Description className="mt-2 text-sm text-kumo-subtle">{opts.description}</Dialog.Description>}
        {opts?.typeToConfirm && (
          <div className="mt-4">
            <Input
              label={`Type ${opts.typeToConfirm} to confirm`}
              value={typed}
              autoFocus
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && ready && close(true)}
            />
          </div>
        )}
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="secondary" onClick={() => close(false)}>
            {opts?.cancelLabel ?? 'Cancel'}
          </Button>
          <Button variant={opts?.destructive ? 'destructive' : 'primary'} disabled={!ready} onClick={() => close(true)}>
            {opts?.confirmLabel ?? 'Confirm'}
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
  return [element, ask];
}

export interface PromptOptions {
  title: string;
  label: string;
  description?: ReactNode;
  defaultValue?: string;
  placeholder?: string;
  type?: 'text' | 'url';
  confirmLabel?: string;
}

/** A one-field dialog in place of window.prompt(): `await ask({...})` resolves the text, or null when cancelled. */
export function usePrompt(): [ReactNode, (o: PromptOptions) => Promise<string | null>] {
  const [opts, setOpts] = useState<PromptOptions | null>(null);
  const [value, setValue] = useState('');
  const resolver = useRef<((v: string | null) => void) | null>(null);

  const ask = useCallback((o: PromptOptions) => {
    setValue(o.defaultValue ?? '');
    setOpts(o);
    return new Promise<string | null>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const close = (v: string | null) => {
    resolver.current?.(v);
    resolver.current = null;
    setOpts(null);
  };

  const element = (
    <Dialog.Root open={!!opts} onOpenChange={(o: boolean) => !o && close(null)}>
      <Dialog size="base" className="p-6">
        <Dialog.Title className="text-lg font-semibold">{opts?.title}</Dialog.Title>
        {opts?.description && <Dialog.Description className="mt-2 text-sm text-kumo-subtle">{opts.description}</Dialog.Description>}
        <form
          className="mt-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (value.trim()) close(value.trim());
          }}
        >
          <Input label={opts?.label ?? ''} type={opts?.type ?? 'text'} value={value} placeholder={opts?.placeholder} autoFocus onChange={(e) => setValue(e.target.value)} />
          <div className="mt-6 flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => close(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!value.trim()}>
              {opts?.confirmLabel ?? 'OK'}
            </Button>
          </div>
        </form>
      </Dialog>
    </Dialog.Root>
  );
  return [element, ask];
}
