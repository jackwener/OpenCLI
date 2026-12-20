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
import type { AccountArchiveAccount } from '@/lib/types';

type T = (key: TranslationKey) => string;

export function DeleteAccountDialog({
  account,
  busy,
  onClose,
  onConfirm,
  t,
}: {
  account: AccountArchiveAccount | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
  t: T;
}) {
  return (
    <Dialog open={Boolean(account)} onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent closeDisabled={busy}>
        <DialogHeader>
          <DialogTitle>{t('archiveDeleteTitle')}</DialogTitle>
          <DialogDescription>
            {account
              ? t('archiveDeleteBody')
                  .replace('{handle}', account.handle)
                  .replace('{count}', account.totalPosts.toLocaleString())
              : ''}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
            {t('feedbackCancel')}
          </Button>
          <Button variant="destructive" size="sm" loading={busy} onClick={() => void onConfirm()}>
            {t('archiveDeleteConfirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
