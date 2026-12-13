import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Download,
  ExternalLink,
  Heart,
  MessageCircle,
  RefreshCw,
  Repeat2,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { Spinner } from '@/components/ui/spinner';
import { formatCompactCount } from '@/lib/command-draft';
import type { TranslationKey } from '@/lib/i18n';
import { formatError, formatShortDate, tauri } from '@/lib/tauri';
import type { AccountArchiveAccount, AccountArchivePost, Language } from '@/lib/types';

type T = (key: TranslationKey) => string;

export function AccountCard({
  account,
  language,
  syncing,
  exporting,
  onSync,
  onBrowse,
  onExport,
  onDelete,
  t,
}: {
  account: AccountArchiveAccount;
  language: Language;
  syncing: boolean;
  exporting: boolean;
  onSync: () => void;
  onBrowse: () => void;
  onExport: (format: 'jsonl' | 'markdown') => void;
  onDelete: () => void;
  t: T;
}) {
  const [previewPosts, setPreviewPosts] = useState<AccountArchivePost[]>([]);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [previewError, setPreviewError] = useState('');
  const previewReqIdRef = useRef(0);

  const loadPreview = useCallback(async () => {
    const reqId = ++previewReqIdRef.current;
    setPreviewLoading(true);
    setPreviewError('');
    try {
      const res = await tauri.accountArchiveQuery({
        account: account.handle,
        limit: 3,
        offset: 0,
      });
      if (reqId !== previewReqIdRef.current) return;
      setPreviewPosts(res.posts);
    } catch (error) {
      if (reqId !== previewReqIdRef.current) return;
      setPreviewError(formatError(error));
    } finally {
      if (reqId === previewReqIdRef.current) {
        setPreviewLoading(false);
      }
    }
  }, [account.handle]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview, account.totalPosts, account.lastSyncAt]);

  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between gap-3 space-y-0 pb-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[14.5px] font-semibold text-foreground">
              @{account.handle}
            </span>
            {account.displayName && account.displayName !== account.handle && (
              <span className="text-xs text-muted-foreground truncate">{account.displayName}</span>
            )}
            <Badge variant="secondary" className="tabular font-mono text-[10.5px]">
              {account.totalPosts.toLocaleString()} {t('archivePosts')}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-muted-foreground tabular">
            <span>
              {t('archiveLastSync')}:{' '}
              {account.lastSyncAt
                ? formatShortDate(account.lastSyncAt, language)
                : t('archiveLastSyncNever')}
            </span>
            {account.firstPostAt && (
              <span>
                {t('archiveOldest')}: {formatShortDate(account.firstPostAt, language)}
              </span>
            )}
            {account.latestPostAt && (
              <span>
                {t('archiveLatest')}: {formatShortDate(account.latestPostAt, language)}
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
          <Button variant="outline" size="xs" loading={syncing} onClick={onSync}>
            {!syncing && <RefreshCw className="size-3" />}
            {syncing ? t('archiveSyncing') : t('archiveSyncRefresh')}
          </Button>
          <Button size="xs" onClick={onBrowse}>
            {t('archiveBrowse')}
            <ArrowRight className="size-3" />
          </Button>
        </div>
      </CardHeader>

      <CardContent className="pt-0 space-y-3">
        <Separator />

        {/* Recent posts preview */}
        <div className="space-y-2">
          <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
            {t('archivePreviewTitle')}
          </div>

          {previewLoading ? (
            <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
              <Spinner size="xs" />
              <span>{t('loading')}</span>
            </div>
          ) : previewError ? (
            <Alert variant="warning" className="items-center">
              <div className="flex items-center justify-between gap-2">
                <span>
                  {t('archivePreviewFailed')} ({previewError})
                </span>
                <Button variant="outline" size="xs" onClick={() => void loadPreview()}>
                  {t('archivePreviewRetry')}
                </Button>
              </div>
            </Alert>
          ) : previewPosts.length === 0 ? (
            <p className="text-xs text-muted-foreground py-1">{t('archivePreviewEmpty')}</p>
          ) : (
            <div className="space-y-2">
              {previewPosts.map((post) => (
                <div
                  key={post.id}
                  className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2 space-y-1.5"
                >
                  <p className="text-xs text-foreground leading-relaxed line-clamp-2 selectable">
                    {post.text}
                  </p>
                  <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular">
                    <div className="flex items-center gap-3">
                      <span>{formatShortDate(post.createdAt, language)}</span>
                      <span className="inline-flex items-center gap-1">
                        <Heart className="size-3" />
                        {formatCompactCount(post.likes)}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Repeat2 className="size-3" />
                        {formatCompactCount(post.retweets)}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <MessageCircle className="size-3" />
                        {formatCompactCount(post.replies)}
                      </span>
                    </div>
                    {post.url && (
                      <button
                        type="button"
                        aria-label={t('archiveDetailOpenPost')}
                        title={t('archiveDetailOpenPost')}
                        onClick={() =>
                          void tauri
                            .openExternalUrl(post.url)
                            .catch((err) => toast.error(formatError(err)))
                        }
                        className="inline-flex items-center gap-1 text-primary hover:underline cursor-pointer"
                      >
                        <ExternalLink className="size-3" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <Separator />

        {/* Secondary actions */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            <Button
              variant="outline"
              size="xs"
              disabled={exporting}
              onClick={() => onExport('jsonl')}
            >
              <Download className="size-3" />
              {t('archiveExportJsonl')}
            </Button>
            <Button
              variant="outline"
              size="xs"
              disabled={exporting}
              onClick={() => onExport('markdown')}
            >
              <Download className="size-3" />
              {t('archiveExportMarkdown')}
            </Button>
          </div>
          <Button variant="ghost" size="xs" className="text-danger hover:bg-danger/10 hover:text-danger" onClick={onDelete}>
            <Trash2 className="size-3" />
            {t('archiveDelete')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
