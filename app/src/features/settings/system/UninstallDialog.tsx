import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { TranslationKey } from '@/lib/i18n';
import { formatError, tauri } from '@/lib/tauri';

type T = (key: TranslationKey) => string;

export function UninstallDialog({
  open,
  onOpenChange,
  t,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  t: T;
}) {
  const [deleteSkills, setDeleteSkills] = useState(false);
  const [busy, setBusy] = useState(false);

  async function confirmUninstall() {
    setBusy(true);
    try {
      const res = await tauri.uninstallBrowserBridge(deleteSkills);
      if (res.kind === 'error') {
        toast.error(res.message || t('uninstallFailed'));
      } else {
        toast.success(res.message);
        onOpenChange(false);
      }
    } catch (error) {
      toast.error(`${t('uninstallFailed')}: ${formatError(error)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent closeDisabled={busy}>
        <DialogHeader>
          <DialogTitle>{t('uninstallConfirmTitle')}</DialogTitle>
          <DialogDescription>{t('uninstallConfirmBody')}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <label className="flex items-start gap-3 rounded-lg border border-border/80 bg-muted/35 p-3 cursor-pointer">
            <Checkbox
              checked={deleteSkills}
              disabled={busy}
              onCheckedChange={(checked) => setDeleteSkills(Boolean(checked))}
              className="mt-0.5"
            />
            <div className="space-y-0.5">
              <div className="text-xs font-medium text-foreground">{t('uninstallDeleteSkills')}</div>
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                {t('uninstallDeleteSkillsHelp')}
              </p>
            </div>
          </label>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
            {t('uninstallCancel')}
          </Button>
          <Button
            variant="destructive"
            size="sm"
            loading={busy}
            onClick={() => void confirmUninstall()}
          >
            {t('uninstallConfirmAction')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
