import { useCallback, useEffect, useState } from 'react';
import { save } from '@tauri-apps/plugin-dialog';
import { writeTextFile } from '@tauri-apps/plugin-fs';
import { Database, Plus, Users } from 'lucide-react';
import { toast } from 'sonner';
import { EmptyState } from '@/components/shared/empty-state';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import type { TranslationKey } from '@/lib/i18n';
import { formatError, tauri } from '@/lib/tauri';
import type { AccountArchiveAccount, Language } from '@/lib/types';
import { AccountCard } from './AccountCard';
import { AccountDetailView } from './AccountDetailView';
import { AddAccountDialog } from './AddAccountDialog';
import { DeleteAccountDialog } from './DeleteAccountDialog';

type T = (key: TranslationKey) => string;

export function AccountArchivePage({ language, t }: { language: Language; t: T }) {
  const [accounts, setAccounts] = useState<AccountArchiveAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [addingAccount, setAddingAccount] = useState(false);
  const [syncingHandles, setSyncingHandles] = useState<Set<string>>(() => new Set());
  const [exportingHandles, setExportingHandles] = useState<Set<string>>(() => new Set());
  const [selectedHandle, setSelectedHandle] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AccountArchiveAccount | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadAccounts = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const res = await tauri.accountArchiveList();
      setAccounts(res.accounts);
    } catch (error) {
      setLoadError(formatError(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  async function syncAccount(handle: string, limit = 200, fromAddDialog = false): Promise<boolean> {
    if (syncingHandles.has(handle)) return false;
    setSyncingHandles((prev) => new Set(prev).add(handle));
    if (fromAddDialog) setAddingAccount(true);
    try {
      const res = await tauri.accountArchiveSyncTwitter({ handle, limit });
      const dup = Math.max(0, res.fetched - res.inserted);
      toast.success(
        t('archiveSyncDone')
          .replace('{new}', String(res.inserted))
          .replace('{dup}', String(dup)),
      );
      if (fromAddDialog) setAddOpen(false);
      await loadAccounts();
      return true;
    } catch (error) {
      toast.error(`${t('archiveSyncFailed')}: ${formatError(error)}`);
      return false;
    } finally {
      if (fromAddDialog) setAddingAccount(false);
      setSyncingHandles((prev) => {
        const next = new Set(prev);
        next.delete(handle);
        return next;
      });
    }
  }

  async function exportAccount(
    handle: string,
    format: 'jsonl' | 'markdown',
    query?: string,
  ) {
    if (exportingHandles.has(handle)) return;
    setExportingHandles((prev) => new Set(prev).add(handle));
    try {
      const res = await tauri.accountArchiveExport({
        account: handle,
        query,
        format,
      });
      const ext = format === 'jsonl' ? 'ndjson' : 'md';
      const path = await save({
        defaultPath: `${handle}.${ext}`,
        filters: [
          {
            name: format === 'jsonl' ? 'NDJSON' : 'Markdown',
            extensions: [ext],
          },
        ],
      });
      if (!path) return;
      await writeTextFile(path, res.content);
      toast.success(t('archiveExportSaved').replace('{path}', path));
    } catch (error) {
      toast.error(`${t('archiveExportFailed')}: ${formatError(error)}`);
    } finally {
      setExportingHandles((prev) => {
        const next = new Set(prev);
        next.delete(handle);
        return next;
      });
    }
  }

  async function copyReadOnlyDbPath() {
    try {
      const snapshot = await tauri.accountArchiveDbSnapshot();
      await navigator.clipboard.writeText(snapshot.path);
      toast.success(t('archiveDbPathCopied'));
    } catch (error) {
      toast.error(formatError(error));
    }
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await tauri.accountArchiveDelete(pendingDelete.platform, pendingDelete.handle);
      toast.success(t('archiveDeleted').replace('{handle}', pendingDelete.handle));
      if (selectedHandle === pendingDelete.handle) setSelectedHandle(null);
      setPendingDelete(null);
      await loadAccounts();
    } catch (error) {
      toast.error(`${t('archiveDeleteFailed')}: ${formatError(error)}`);
    } finally {
      setDeleting(false);
    }
  }

  const selectedAccount = accounts.find((a) => a.handle === selectedHandle) ?? null;

  if (selectedAccount) {
    return (
      <AccountDetailView
        account={selectedAccount}
        language={language}
        syncing={syncingHandles.has(selectedAccount.handle)}
        exporting={exportingHandles.has(selectedAccount.handle)}
        onBack={() => setSelectedHandle(null)}
        onSync={() => void syncAccount(selectedAccount.handle, 200)}
        onExport={(format, query) => void exportAccount(selectedAccount.handle, format, query)}
        t={t}
      />
    );
  }

  return (
    <div className="space-y-5">
      <div className="oc-hero-surface rounded-xl border border-border/80 p-5 shadow-[0_1px_2px_rgb(0_0_0/0.03)]">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1 min-w-0">
            <h1 className="text-[19px] font-semibold tracking-[-0.024em]">
              {t('capabilitiesAccountArchive')}
            </h1>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {t('heroCapabilitiesAccountArchive')}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {accounts.length > 0 && (
              <Button variant="outline" size="sm" onClick={() => void copyReadOnlyDbPath()}>
                <Database className="size-3.5" />
                {t('archiveCopyDbPath')}
              </Button>
            )}
            <Button size="sm" onClick={() => setAddOpen(true)}>
              <Plus className="size-3.5" />
              {t('archiveAddAccount')}
            </Button>
          </div>
        </div>
      </div>

      {loadError && <Alert variant="danger">{loadError}</Alert>}

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
          <Spinner size="sm" />
          <span>{t('loading')}</span>
        </div>
      ) : accounts.length === 0 ? (
        <EmptyState
          icon={<Users className="size-5" />}
          title={t('archiveEmptyTitle')}
          description={t('archiveEmptyBody')}
          action={
            <Button size="sm" onClick={() => setAddOpen(true)}>
              <Plus className="size-3.5" />
              {t('archiveAddAccount')}
            </Button>
          }
        />
      ) : (
        <div className="space-y-3">
          {accounts.map((account) => (
            <AccountCard
              key={`${account.platform}:${account.handle}`}
              account={account}
              language={language}
              syncing={syncingHandles.has(account.handle)}
              exporting={exportingHandles.has(account.handle)}
              onSync={() => void syncAccount(account.handle, 200)}
              onBrowse={() => setSelectedHandle(account.handle)}
              onExport={(format) => void exportAccount(account.handle, format)}
              onDelete={() => setPendingDelete(account)}
              t={t}
            />
          ))}
        </div>
      )}

      <AddAccountDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        syncing={addingAccount}
        onSubmit={(handle, limit) => syncAccount(handle, limit, true)}
        t={t}
      />

      <DeleteAccountDialog
        account={pendingDelete}
        busy={deleting}
        onClose={() => setPendingDelete(null)}
        onConfirm={confirmDelete}
        t={t}
      />
    </div>
  );
}
