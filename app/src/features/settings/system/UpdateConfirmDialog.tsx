import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { TranslationKey } from '@/lib/i18n';
import type { UpdateCheckResult } from '@/lib/types';

type T = (key: TranslationKey) => string;

export function UpdateConfirmDialog({
  update,
  busy,
  onClose,
  onInstall,
  t,
}: {
  update: UpdateCheckResult | null;
  busy: boolean;
  onClose: () => void;
  onInstall: () => Promise<void>;
  t: T;
}) {
  return (
    <Dialog open={Boolean(update)} onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent closeDisabled={busy}>
        <DialogHeader>
          <DialogTitle>
            {t('installUpdateTitle')}
            {update?.targetVersion ? ` (v${update.targetVersion})` : ''}
          </DialogTitle>
          <DialogDescription>
            {update?.message || t('installUpdateConfirm')}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
            {t('feedbackCancel')}
          </Button>
          <Button size="sm" loading={busy} onClick={() => void onInstall()}>
            {busy ? t('installingUpdate') : t('installUpdateNow')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
