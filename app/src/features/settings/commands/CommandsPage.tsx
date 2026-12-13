import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronRight,
  Clock,
  Eye,
  EyeOff,
  RefreshCw,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { EmptyState } from '@/components/shared/empty-state';
import { SiteLogo } from '@/components/shared/site-logo';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  classifyAdapter,
  commandKey,
  RECENT_COMMAND_LIMIT,
} from '@/lib/command-draft';
import { cn } from '@/lib/cn';
import type { TranslationKey } from '@/lib/i18n';
import { readJsonStringArray, STORAGE_KEYS, writeJsonStringArray } from '@/lib/storage';
import { formatError, tauri } from '@/lib/tauri';
import type { OpenCLICommandCatalogEntry } from '@/lib/types';
import { CommandRunnerDialog } from './CommandRunnerDialog';

type T = (key: TranslationKey) => string;
type CatalogTab = 'site' | 'app';
type FilterMode = 'all' | 'custom' | 'read' | 'write';

function readInitialTab(): CatalogTab {
  const stored = localStorage.getItem(STORAGE_KEYS.catalogTab);
  return stored === 'app' || stored === 'site' ? stored : 'site';
}

export function CommandsPage({
  t,
  externalCommand,
  onClearExternalCommand,
  onCatalogLoaded,
}: {
  t: T;
  externalCommand?: OpenCLICommandCatalogEntry | null;
  onClearExternalCommand?: () => void;
  onCatalogLoaded?: (commands: OpenCLICommandCatalogEntry[]) => void;
}) {
  const [commands, setCommands] = useState<OpenCLICommandCatalogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [tab, setTab] = useState<CatalogTab>(readInitialTab);
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [search, setSearch] = useState('');
  const [recentKeys, setRecentKeys] = useState<string[]>(() =>
    readJsonStringArray(STORAGE_KEYS.recentCommands),
  );
  const [hiddenSites, setHiddenSites] = useState<string[]>(() =>
    readJsonStringArray(STORAGE_KEYS.hiddenSites),
  );
  const [expandedSites, setExpandedSites] = useState<Set<string>>(() => new Set());
  const [hiddenDrawerOpen, setHiddenDrawerOpen] = useState(false);
  const [activeEntry, setActiveEntry] = useState<OpenCLICommandCatalogEntry | null>(null);

  const loadCatalog = useCallback(
    async (forceRefresh = false) => {
      setLoading(true);
      setLoadError('');
      try {
        const res = await tauri.opencliCommandCatalog(forceRefresh);
        const list = res?.commands ?? [];
        setCommands(list);
        onCatalogLoaded?.(list);
      } catch (error) {
        setLoadError(formatError(error));
      } finally {
        setLoading(false);
      }
    },
    [onCatalogLoaded],
  );

  useEffect(() => {
    void loadCatalog(false);
  }, [loadCatalog]);

  useEffect(() => {
    if (externalCommand) {
      setActiveEntry(externalCommand);
      onClearExternalCommand?.();
    }
  }, [externalCommand, onClearExternalCommand]);

  function selectTab(next: string) {
    if (next !== 'app' && next !== 'site') return;
    setTab(next);
    setFilterMode('all');
    try {
      localStorage.setItem(STORAGE_KEYS.catalogTab, next);
    } catch {
      /* ignore */
    }
  }

  function recordRecent(entry: OpenCLICommandCatalogEntry) {
    const key = commandKey(entry);
    setRecentKeys((prev) => {
      const next = [key, ...prev.filter((item) => item !== key)].slice(0, RECENT_COMMAND_LIMIT);
      writeJsonStringArray(STORAGE_KEYS.recentCommands, next);
      return next;
    });
  }

  function hideSite(site: string) {
    setHiddenSites((prev) => {
      if (prev.includes(site)) return prev;
      const next = [...prev, site];
      writeJsonStringArray(STORAGE_KEYS.hiddenSites, next);
      return next;
    });
    toast(t('commandSiteHidden'), {
      description: site,
      action: {
        label: t('commandSiteHideUndo'),
        onClick: () => restoreSite(site),
      },
    });
  }

  function restoreSite(site: string) {
    setHiddenSites((prev) => {
      const next = prev.filter((item) => item !== site);
      writeJsonStringArray(STORAGE_KEYS.hiddenSites, next);
      return next;
    });
  }

  function toggleSiteExpanded(site: string, open: boolean) {
    setExpandedSites((prev) => {
      const next = new Set(prev);
      if (open) next.add(site);
      else next.delete(site);
      return next;
    });
  }

  const hiddenSet = useMemo(() => new Set(hiddenSites), [hiddenSites]);

  const tabCommands = useMemo(
    () => commands.filter((cmd) => classifyAdapter(cmd.domain) === tab),
    [commands, tab],
  );

  const tabCounts = useMemo(() => {
    let siteCount = 0;
    let appCount = 0;
    for (const cmd of commands) {
      if (classifyAdapter(cmd.domain) === 'app') appCount += 1;
      else siteCount += 1;
    }
    return { siteCount, appCount };
  }, [commands]);

  const customCount = useMemo(
    () =>
      tabCommands.filter(
        (cmd) =>
          cmd.origin === 'user' || cmd.origin === 'override' || cmd.origin === 'plugin',
      ).length,
    [tabCommands],
  );

  useEffect(() => {
    if (filterMode === 'custom' && customCount === 0) {
      setFilterMode('all');
    }
  }, [filterMode, customCount]);

  const normalizedQuery = search.trim().toLowerCase();

  const filteredCommands = useMemo(() => {
    return tabCommands.filter((cmd) => {
      if (hiddenSet.has(cmd.site) && !normalizedQuery) return false;
      if (
        filterMode === 'custom' &&
        cmd.origin !== 'user' &&
        cmd.origin !== 'override' &&
        cmd.origin !== 'plugin'
      ) {
        return false;
      }
      if (filterMode === 'read' && (cmd.access || 'read') !== 'read') return false;
      if (filterMode === 'write' && cmd.access !== 'write') return false;
      if (!normalizedQuery) return true;
      return (
        cmd.site.toLowerCase().includes(normalizedQuery) ||
        cmd.name.toLowerCase().includes(normalizedQuery) ||
        (cmd.description || '').toLowerCase().includes(normalizedQuery) ||
        (cmd.domain || '').toLowerCase().includes(normalizedQuery)
      );
    });
  }, [tabCommands, hiddenSet, filterMode, normalizedQuery]);

  const groupedSites = useMemo(() => {
    const map = new Map<string, OpenCLICommandCatalogEntry[]>();
    for (const cmd of filteredCommands) {
      const list = map.get(cmd.site);
      if (list) list.push(cmd);
      else map.set(cmd.site, [cmd]);
    }
    return Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [filteredCommands]);

  const recentEntries = useMemo(() => {
    const byKey = new Map(tabCommands.map((cmd) => [commandKey(cmd), cmd]));
    return recentKeys
      .map((key) => byKey.get(key))
      .filter((item): item is OpenCLICommandCatalogEntry => Boolean(item));
  }, [tabCommands, recentKeys]);

  const hiddenInCurrentTab = useMemo(() => {
    const tabSiteSet = new Set(tabCommands.map((cmd) => cmd.site));
    return hiddenSites.filter((site) => tabSiteSet.has(site)).sort((a, b) => a.localeCompare(b));
  }, [tabCommands, hiddenSites]);

  const isSearching = normalizedQuery.length > 0;

  return (
    <div className="space-y-5">
      {/* Hero */}
      <div className="oc-hero-surface rounded-xl border border-border/80 p-5 shadow-[0_1px_2px_rgb(0_0_0/0.03)]">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2.5 flex-wrap">
              <h1 className="text-[19px] font-semibold tracking-[-0.024em]">
                {t('capabilitiesCommands')}
              </h1>
              {commands.length > 0 && (
                <Badge variant="secondary" className="tabular font-mono">
                  {commands.length} {t('commandCatalogStats')}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {t('heroCapabilitiesCommands')}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            loading={loading}
            onClick={() => void loadCatalog(true)}
          >
            {!loading && <RefreshCw className="size-3.5" />}
            {t('commandCatalogRefresh')}
          </Button>
        </div>
      </div>

      {/* Controls Bar */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Tabs value={tab} onValueChange={selectTab}>
            <TabsList>
              <TabsTrigger value="site">
                {t('commandTabSite')}
                <span className="ml-0.5 text-[11px] opacity-65 tabular">{tabCounts.siteCount}</span>
              </TabsTrigger>
              <TabsTrigger value="app">
                {t('commandTabApp')}
                <span className="ml-0.5 text-[11px] opacity-65 tabular">{tabCounts.appCount}</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>

          {/* Filter pills */}
          <div className="flex items-center gap-1 flex-wrap">
            {(
              [
                ['all', t('commandFilterAll')],
                ...(customCount > 0 ? [['custom', `${t('commandFilterCustom')} (${customCount})`]] : []),
                ['read', t('commandFilterRead')],
                ['write', t('commandFilterWrite')],
              ] as [FilterMode, string][]
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setFilterMode(mode)}
                className={cn(
                  'h-7 rounded-md border px-2.5 text-xs font-medium transition-colors cursor-pointer',
                  filterMode === mode
                    ? 'border-[var(--primary-soft-border)] bg-[var(--primary-soft)] text-primary'
                    : 'border-border/75 bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Search input */}
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('commandSearchPlaceholder')}
            className="pl-8.5 pr-8"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label={t('clearSearchLabel')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:text-foreground cursor-pointer"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {loadError && (
        <Alert variant="danger">
          <div className="font-medium">{t('commandCatalogLoadFailed')}</div>
          <div className="mt-0.5 text-muted-foreground">{loadError}</div>
        </Alert>
      )}

      {/* Recent Commands strip */}
      {!isSearching && filterMode === 'all' && recentEntries.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground px-0.5">
            <Clock className="size-3" />
            {t('commandRecentTitle')}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {recentEntries.map((cmd) => (
              <button
                key={commandKey(cmd)}
                type="button"
                onClick={() => setActiveEntry(cmd)}
                className="inline-flex items-center gap-2 rounded-lg border border-border/80 bg-card px-2.5 py-1.5 text-xs transition-colors hover:border-primary/40 hover:bg-accent/60 cursor-pointer"
              >
                <SiteLogo site={cmd.site} size="sm" className="size-5 rounded-[5px]" />
                <span className="font-mono font-medium text-foreground">
                  {cmd.site} {cmd.name}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Site accordions */}
      {groupedSites.length === 0 && !loading ? (
        <EmptyState
          icon={<Terminal className="size-5" />}
          title={t('commandNoResults')}
        />
      ) : (
        <div className="space-y-2">
          {groupedSites.map(([site, siteCommands]) => {
            const open = isSearching || expandedSites.has(site);
            return (
              <Card key={site} className="overflow-hidden">
                <Collapsible
                  open={open}
                  onOpenChange={(nextOpen) => toggleSiteExpanded(site, nextOpen)}
                >
                  <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                    <CollapsibleTrigger className="flex flex-1 min-w-0 items-center gap-2.5 text-left cursor-pointer group">
                      <ChevronRight
                        className={cn(
                          'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150',
                          open && 'rotate-90',
                        )}
                      />
                      <SiteLogo site={site} />
                      <span className="font-medium text-[13.5px] text-foreground truncate">
                        {site}
                      </span>
                      <Badge variant="secondary" className="tabular font-mono text-[10.5px]">
                        {siteCommands.length}
                      </Badge>
                      {siteCommands.some(
                        (c) =>
                          c.origin === 'user' ||
                          c.origin === 'override' ||
                          c.origin === 'plugin',
                      ) && (
                        <Badge variant="accent" className="text-[10.5px]">
                          {t('commandOriginUser')}
                        </Badge>
                      )}
                    </CollapsibleTrigger>
                    {hiddenSet.has(site) ? (
                      <button
                        type="button"
                        onClick={() => restoreSite(site)}
                        title={t('commandSiteRestore')}
                        aria-label={`${t('commandSiteRestore')} ${site}`}
                        className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-primary transition-colors hover:bg-accent cursor-pointer"
                      >
                        <Eye className="size-3.5" />
                        <span>{t('commandSiteRestore')}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => hideSite(site)}
                        title={t('commandSiteHide')}
                        aria-label={`${t('commandSiteHide')} ${site}`}
                        className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground opacity-65 transition-colors hover:bg-accent hover:text-foreground hover:opacity-100 cursor-pointer"
                      >
                        <EyeOff className="size-3.5" />
                      </button>
                    )}
                  </div>

                  <CollapsibleContent>
                    <div className="border-t border-border/70 divide-y divide-border/60 bg-background/35">
                      {siteCommands.map((cmd) => {
                        const originLabel =
                          cmd.origin === 'user'
                            ? t('commandOriginUser')
                            : cmd.origin === 'override'
                              ? t('commandOriginOverride')
                              : cmd.origin === 'plugin'
                                ? t('commandOriginPlugin')
                                : null;
                        return (
                          <button
                            key={commandKey(cmd)}
                            type="button"
                            onClick={() => setActiveEntry(cmd)}
                            className="flex w-full items-start justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-accent/55 cursor-pointer"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-mono text-xs font-medium text-foreground">
                                  {cmd.name}
                                </span>
                                {cmd.access === 'write' && (
                                  <Badge variant="warning" className="text-[10px]">
                                    write
                                  </Badge>
                                )}
                                {cmd.browser && (
                                  <Badge variant="outline" className="text-[10px]">
                                    {t('commandBadgeBrowser')}
                                  </Badge>
                                )}
                                {originLabel && (
                                  <Badge variant="accent" className="text-[10px]">
                                    {originLabel}
                                  </Badge>
                                )}
                              </div>
                              {cmd.description && (
                                <p className="text-xs text-muted-foreground line-clamp-2 leading-relaxed">
                                  {cmd.description}
                                </p>
                              )}
                            </div>
                            <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60" />
                          </button>
                        );
                      })}
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              </Card>
            );
          })}
        </div>
      )}

      {/* Hidden sites disclosure */}
      {hiddenInCurrentTab.length > 0 && (
        <Collapsible open={hiddenDrawerOpen} onOpenChange={setHiddenDrawerOpen}>
          <CollapsibleTrigger className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer">
            <ChevronRight
              className={cn(
                'size-3.5 transition-transform duration-150',
                hiddenDrawerOpen && 'rotate-90',
              )}
            />
            <span>
              {t('commandHiddenSitesTitle')} ({hiddenInCurrentTab.length})
            </span>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {hiddenInCurrentTab.map((site) => (
                <div
                  key={site}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border/80 bg-card px-2.5 py-1 text-xs"
                >
                  <SiteLogo site={site} size="sm" className="size-4.5 rounded" />
                  <span>{site}</span>
                  <button
                    type="button"
                    onClick={() => restoreSite(site)}
                    className="ml-1 inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline cursor-pointer"
                  >
                    <Eye className="size-3" />
                    {t('commandSiteRestore')}
                  </button>
                </div>
              ))}
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}

      <CommandRunnerDialog
        entry={activeEntry}
        onClose={() => setActiveEntry(null)}
        onExecuted={recordRecent}
        t={t}
      />
    </div>
  );
}
