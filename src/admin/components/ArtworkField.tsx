/**
 * Square artwork with upload/replace/remove. The server validates (JPEG/PNG, at least 1400 px),
 * crops to square, scales to 3000 px at most and compresses under 512 KB; this checks the basics
 * first so mistakes show up before the upload.
 */
import { useRef, useState, type ReactNode } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Image as ImageIcon, Trash, UploadSimple } from '@phosphor-icons/react';
import { api } from '../lib/api';
import { notify } from './toast';

function imageSize(file: File): Promise<{ w: number; h: number } | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      resolve({ w: img.naturalWidth, h: img.naturalHeight });
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      resolve(null);
      URL.revokeObjectURL(url);
    };
    img.src = url;
  });
}

export function ArtworkField<T = unknown>({
  imageUrl,
  fallbackUrl,
  uploadPath,
  removePath,
  onChange,
  disabled,
  extra,
  label = 'Artwork',
}: {
  imageUrl: string | null;
  /** Shown if imageUrl fails to load (e.g. a thumbnail that doesn't exist yet). */
  fallbackUrl?: string | null;
  uploadPath: string;
  removePath?: string;
  onChange: (res: T) => void;
  disabled?: boolean;
  extra?: ReactNode;
  label?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  const shown = src ?? imageUrl;

  const pick = async (file: File) => {
    if (!/^image\/(jpeg|png)$/.test(file.type)) {
      notify.error('Choose a JPEG or PNG image.', 'Unsupported image');
      return;
    }
    const size = await imageSize(file);
    if (size && Math.min(size.w, size.h) < 1400) {
      notify.error(`Artwork must be at least 1400 × 1400 pixels; this image is ${size.w} × ${size.h}.`, 'Image too small');
      return;
    }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await api.post<T>(uploadPath, fd);
      setSrc(null);
      onChange(res);
      const warnings = (res as { artwork?: { warnings?: string[] } }).artwork?.warnings ?? [];
      if (warnings.length) notify.warning('Artwork saved with warnings', warnings.join(' '));
      else notify.success('Artwork updated');
      if (size && size.w !== size.h) notify.info('Artwork was cropped to a square');
    } catch (e) {
      notify.error(e, 'Artwork upload failed');
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };

  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
      <div className="flex size-40 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-kumo-line bg-kumo-recessed">
        {shown ? (
          <img
            src={shown}
            alt={label}
            className="size-full object-cover"
            onError={() => fallbackUrl && src !== fallbackUrl && setSrc(fallbackUrl)}
          />
        ) : (
          <ImageIcon size={40} className="text-kumo-subtle" aria-hidden />
        )}
      </div>
      <div className="space-y-2">
        <p className="text-sm text-kumo-subtle">Square JPEG or PNG, 1400–3000 pixels. Larger files are compressed to under 512 KB.</p>
        <div className="flex flex-wrap gap-2">
          <input
            ref={input}
            type="file"
            accept="image/jpeg,image/png"
            className="sr-only"
            aria-label={`Upload ${label.toLowerCase()}`}
            onChange={(e) => e.target.files?.[0] && pick(e.target.files[0])}
          />
          <Button size="sm" icon={UploadSimple} loading={busy} disabled={disabled} onClick={() => input.current?.click()}>
            {imageUrl ? 'Replace' : 'Upload'}
          </Button>
          {removePath && imageUrl && (
            <Button
              size="sm"
              variant="secondary-destructive"
              icon={Trash}
              disabled={disabled || busy}
              onClick={async () => {
                try {
                  onChange(await api.del<T>(removePath));
                } catch (e) {
                  notify.error(e);
                }
              }}
            >
              Remove
            </Button>
          )}
        </div>
        {extra}
      </div>
    </div>
  );
}
