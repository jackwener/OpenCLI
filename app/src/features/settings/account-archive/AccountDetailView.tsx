import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Download,
  ExternalLink,
  Eye,
  Heart,
  MessageCircle,
  RefreshCw,
  Repeat2,
  Search,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { EmptyState } from '@/components/shared/empty-state';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { formatCompactCount } from '@/lib/command-draft';
import type { TranslationKey } from '@/lib/i18n';
import { formatError, formatShortDate, tauri } from '@/lib/tauri';
import type { AccountArchiveAccount, AccountArchivePost, Language } from '@/lib/types';

type T = (key: TranslationKey) => string;

const PAGE_SIZE = 50;

function highlightMatches(text: string, query: string) {
  const tokens = query
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 || /[\u3400-\u9FFF\uF900-\uFAFF]/.test(tok))
    .slice(0, 6);
  if (tokens.length === 0) return text;
  const escaped = tokens.map((tok) => tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const regex = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts = text.split(regex);
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark key={idx} className="oc-search-hit">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

export function AccountDetailView({
  account,
  language,
  syncing,
  exporting,
  onBack,
  onSync,
  onExport,
  t,
}: {
  account: AccountArchiveAccount;
  language: Language;
  syncing: boolean;
  exporting: boolean;
  onBack: () => void;
  onSync: () => void;
  onExport: (format: 'jsonl' | 'markdown', query?: string) => void;
  t: T;
}) {
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [posts, setPosts] = useState<AccountArchivePost[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const requestIdRef = useRef(0);

  useEffect(() => {
    const id = window.setTimeout(() => setDebouncedSearch(search.trim()), 200);
    return () => window.clearTimeout(id);
  }, [search]);

  const loadPage = useCallback(
    async (offset: number, append: boolean) => {
      const reqId = ++requestIdRef.current;
      if (append) setLoadingMore(true);
      else setLoading(true);
      setErrorMsg('');
      try {
        const res = await tauri.accountArchiveQuery({
          account: account.handle,
          query: debouncedSearch || undefined,
          limit: PAGE_SIZE,
          offset,
        });
        if (reqId !== requestIdRef.current) return;
        setPosts((prev) => {
          if (!append) return res.posts;
          const seen = new Set(prev.map((post) => post.id));
          return [...prev, ...res.posts.filter((post) => !seen.has(post.id))];
        });
        setHasMore(res.posts.length === PAGE_SIZE);
      } catch (error) {
        if (reqId !== requestIdRef.current) return;
        setErrorMsg(formatError(error));
      } finally {
        if (reqId === requestIdRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [account.handle, debouncedSearch],
  );

  useEffect(() => {
    void loadPage(0, false);
  }, [loadPage, account.totalPosts, account.lastSyncAt]);

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <Button variant="ghost" size="sm" onClick={onBack}>
            <ArrowLeft className="size-3.5" />
            {t('archiveBrowseBack')}
          </Button>
          <span className="font-semibold text-[15px] text-foreground truncate">
            @{account.handle}
          </span>
          <Badge variant="secondary" className="tabular font-mono text-[10.5px]">
            {account.totalPosts.toLocaleString()} {t('archivePosts')}
          </Badge>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <Button variant="outline" size="xs" loading={syncing} onClick={onSync}>
            {!syncing && <RefreshCw className="size-3" />}
            {syncing ? t('archiveSyncing') : t('archiveSyncRefresh')}
          </Button>
          <Button
            variant="outline"
            size="xs"
            disabled={exporting}
            onClick={() => onExport('jsonl', debouncedSearch || undefined)}
          >
            <Download className="size-3" />
            {t('archiveExportJsonl')}
          </Button>
          <Button
            variant="outline"
            size="xs"
            disabled={exporting}
            onClick={() => onExport('markdown', debouncedSearch || undefined)}
          >
            <Download className="size-3" />
            {t('archiveExportMarkdown')}
          </Button>
        </div>
      </div>

      {/* Search bar */}
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('archiveDetailSearchPlaceholderForHandle').replace('{handle}', account.handle)}
          className="pl-8.5 pr-16"
        />
        {search && (
          <button
            type="button"
            onClick={() => setSearch('')}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
          >
            <X className="size-3" />
            {t('archiveDetailClearSearch')}
          </button>
        )}
      </div>

      {errorMsg && <Alert variant="danger">{errorMsg}</Alert>}

      {/* Results */}
      {loading ? (
        <Card className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
          <Spinner size="sm" />
          <span>{t('loading')}</span>
        </Card>
      ) : posts.length === 0 ? (
        <EmptyState
          icon={<Search className="size-5" />}
          title={debouncedSearch ? t('archiveDetailNoResults') : t('archivePreviewEmpty')}
        />
      ) : (
        <div className="space-y-2.5">
          {posts.map((post) => (
            <Card key={post.id} className="p-3.5 space-y-2">
              <p className="text-[13px] text-foreground leading-relaxed whitespace-pre-wrap break-words selectable">
                {highlightMatches(post.text, debouncedSearch)}
              </p>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-muted-foreground tabular">
                <div className="flex items-center gap-3.5 flex-wrap">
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
                  {post.views > 0 && (
                    <span className="inline-flex items-center gap-1">
                      <Eye className="size-3" />
                      {formatCompactCount(post.views)}
                    </span>
                  )}
                </div>
                {post.url && (
                  <button
                    type="button"
                    onClick={() =>
                      void tauri
                        .openExternalUrl(post.url)
                        .catch((err) => toast.error(formatError(err)))
                    }
                    className="inline-flex items-center gap-1 text-primary hover:underline cursor-pointer"
                  >
                    <span>{t('archiveDetailOpenPost')}</span>
                    <ExternalLink className="size-3" />
                  </button>
                )}
              </div>
            </Card>
          ))}

          <div className="flex justify-center pt-1">
            {hasMore ? (
              <Button
                variant="outline"
                size="sm"
                loading={loadingMore}
                disabled={loading}
                onClick={() => void loadPage(posts.length, true)}
              >
                {t('archiveDetailLoadMore')}
              </Button>
            ) : (
              <span className="text-xs text-muted-foreground">{t('archiveDetailEnd')}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
