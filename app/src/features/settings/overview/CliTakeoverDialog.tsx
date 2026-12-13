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
import type { TranslationKey } from '@/lib/i18n';
import { formatError, tauri } from '@/lib/tauri';
import type { AppStatus } from '@/lib/types';

type T = (key: TranslationKey) => string;

export function CliTakeoverDialog({
  open,
  onOpenChange,
  status,
  busy,
  setBusy,
  onCompleted,
  t,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  status: AppStatus | null;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onCompleted: () => Promise<void>;
  t: T;
}) {
  async function confirmTakeover() {
    setBusy(true);
    try {
      const result = await tauri.installCliShim(true);
      toast.success(result.message);
      onOpenChange(false);
      await onCompleted();
    } catch (error) {
      toast.error(`${t('installCli')}: ${formatError(error)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent closeDisabled={busy}>
        <DialogHeader>
          <DialogTitle>{t('takeoverConfirmTitle')}</DialogTitle>
          <DialogDescription>{t('takeoverConfirm')}</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-2.5 text-xs">
          {status?.cli.activePath && (
            <div className="rounded-lg border border-border/80 bg-muted/45 px-3 py-2 space-y-1">
              <div className="text-[11px] font-medium text-muted-foreground">
                {t('cliActiveLabel')}
              </div>
              <code className="block break-all font-mono text-[11.5px] text-foreground">
                {status.cli.activePath}
              </code>
            </div>
          )}
          {status?.cli.backupDir && (
            <div className="rounded-lg border border-border/80 bg-muted/45 px-3 py-2 space-y-1">
              <div className="text-[11px] font-medium text-muted-foreground">
                {t('cliBackupDirLabel')}
              </div>
              <code className="block break-all font-mono text-[11.5px] text-foreground">
                {status.cli.backupDir}
              </code>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
            {t('takeoverCancel')}
          </Button>
          <Button size="sm" loading={busy} onClick={() => void confirmTakeover()}>
            {t('takeoverConfirmAction')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
