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
            Cancel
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
