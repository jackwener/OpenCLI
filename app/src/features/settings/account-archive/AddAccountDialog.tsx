import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/cn';
import type { TranslationKey } from '@/lib/i18n';

type T = (key: TranslationKey) => string;

const PRESETS: Array<{ label?: string; value: number }> = [
  { value: 50 },
  { value: 200 },
  { value: 1000 },
  { label: 'all', value: 10000 },
];

function normalizeTwitterInput(raw: string): string {
  return raw
    .trim()
    .replace(/^@+/, '')
    .replace(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\//i, '')
    .replace(/^\/+|\/+$/g, '')
    .split('/')[0]
    .toLowerCase();
}

export function AddAccountDialog({
  open,
  onOpenChange,
  syncing,
  onSubmit,
  t,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  syncing: boolean;
  onSubmit: (handle: string, limit: number) => Promise<boolean>;
  t: T;
}) {
  const [handle, setHandle] = useState('');
  const [limit, setLimit] = useState('200');

  async function submit() {
    if (syncing) return;
    const cleaned = normalizeTwitterInput(handle);
    if (!/^[a-z0-9_]{1,32}$/.test(cleaned)) {
      toast.warning(t('archiveAccountInvalid'));
      return;
    }
    const parsedLimit = Math.max(1, Math.min(10000, parseInt(limit, 10) || 200));
    const ok = await onSubmit(cleaned, parsedLimit);
    if (ok) {
      setHandle('');
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !syncing && onOpenChange(next)}>
      <DialogContent closeDisabled={syncing}>
        <DialogHeader>
          <DialogTitle>{t('archiveAddAccountTitle')}</DialogTitle>
          <DialogDescription>{t('archiveLimitHelp')}</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <div className="space-y-1.5">
            <Label>{t('archiveHandleLabel')}</Label>
            <Input
              value={handle}
              disabled={syncing}
              onChange={(e) => setHandle(e.target.value)}
              placeholder={t('archiveHandlePlaceholder')}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submit();
              }}
              autoFocus
            />
          </div>

          <div className="space-y-1.5">
            <Label>{t('archiveLimitLabel')}</Label>
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={1}
                max={10000}
                value={limit}
                disabled={syncing}
                onChange={(e) => setLimit(e.target.value)}
                className="w-28 font-mono text-xs tabular"
              />
              <div className="flex items-center gap-1 flex-wrap">
                {PRESETS.map((preset) => {
                  const active = String(preset.value) === limit;
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      disabled={syncing}
                      onClick={() => setLimit(String(preset.value))}
                      className={cn(
                        'h-7 rounded-md border px-2 text-xs font-medium tabular transition-colors cursor-pointer',
                        active
                          ? 'border-[var(--primary-soft-border)] bg-[var(--primary-soft)] text-primary'
                          : 'border-border/80 bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
                      )}
                    >
                      {preset.label === 'all' ? t('archiveLimitAll') : preset.value}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={syncing} onClick={() => onOpenChange(false)}>
            {t('feedbackCancel')}
          </Button>
          <Button size="sm" loading={syncing} disabled={!handle.trim()} onClick={() => void submit()}>
            {syncing ? t('archiveSyncing') : t('archiveStartSync')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
