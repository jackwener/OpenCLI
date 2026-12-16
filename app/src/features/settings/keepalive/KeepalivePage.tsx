import { useCallback, useEffect, useState } from 'react';
import { Clock, RefreshCw, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { EmptyState } from '@/components/shared/empty-state';
import { SiteLogo } from '@/components/shared/site-logo';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import { TimeInput } from '@/components/ui/time-input';
import { useStatus } from '@/hooks/use-status';
import type { TranslationKey } from '@/lib/i18n';
import { formatError, formatTimestamp, tauri } from '@/lib/tauri';
import type { AuthLoggedInSite, AuthRefreshSiteEntry, Language } from '@/lib/types';

type T = (key: TranslationKey) => string;

function siteStatusBadge(
  entry: AuthRefreshSiteEntry | undefined,
  loggedInStatus: string | undefined,
  t: T,
): { label: string; variant: 'success' | 'warning' | 'danger' | 'secondary' } {
  const status = entry?.status;
  if (status === 'refreshed') return { label: t('keepaliveStatusRefreshed'), variant: 'success' };
  if (status === 'touched') return { label: t('keepaliveStatusTouched'), variant: 'success' };
  if (status === 'not_logged_in') return { label: t('keepaliveStatusNotLoggedIn'), variant: 'warning' };
  if (status === 'error') return { label: t('keepaliveStatusError'), variant: 'danger' };
  if (status === 'unsupported') return { label: t('keepaliveStatusUnsupported'), variant: 'secondary' };
  if (loggedInStatus === 'logged_in') return { label: t('keepaliveStatusLoggedIn'), variant: 'success' };
  return { label: t('keepaliveStatusPending'), variant: 'secondary' };
}

export function KeepalivePage({ language, t }: { language: Language; t: T }) {
  const { authRefresh, refetchAuthRefresh } = useStatus();
  const [loggedInSites, setLoggedInSites] = useState<AuthLoggedInSite[]>([]);
  const [loadingSites, setLoadingSites] = useState(true);
  const [sitesError, setSitesError] = useState('');
  const [togglingMaster, setTogglingMaster] = useState(false);
  const [togglingSites, setTogglingSites] = useState<Set<string>>(() => new Set());
  const [refreshingSites, setRefreshingSites] = useState<Set<string>>(() => new Set());

  const loadSites = useCallback(async () => {
    setLoadingSites(true);
    setSitesError('');
    try {
      const [sites] = await Promise.all([tauri.authLoggedInSites(), refetchAuthRefresh()]);
      setLoggedInSites(sites);
    } catch (error) {
      setSitesError(formatError(error));
    } finally {
      setLoadingSites(false);
    }
  }, [refetchAuthRefresh]);

  useEffect(() => {
    void loadSites();
  }, [loadSites]);

  async function toggleMaster(enabled: boolean) {
    setTogglingMaster(true);
    try {
      await tauri.authRefreshSetEnabled(enabled);
      await refetchAuthRefresh();
    } catch (error) {
      toast.error(`${t('keepalive')}: ${formatError(error)}`);
    } finally {
      setTogglingMaster(false);
    }
  }

  async function updateScheduleTime(nextTime: string) {
    try {
      await tauri.authRefreshSetScheduleTime(nextTime);
      await refetchAuthRefresh();
    } catch (error) {
      toast.error(`${t('keepaliveScheduleTime')}: ${formatError(error)}`);
      throw error;
    }
  }

  async function toggleSite(site: string, enabled: boolean) {
    if (togglingSites.has(site)) return;
    setTogglingSites((prev) => new Set(prev).add(site));
    try {
      await tauri.authRefreshSetSiteEnabled(site, enabled);
      await refetchAuthRefresh();
    } catch (error) {
      toast.error(`${site}: ${formatError(error)}`);
    } finally {
      setTogglingSites((prev) => {
        const next = new Set(prev);
        next.delete(site);
        return next;
      });
    }
  }

  async function runSiteNow(site: string) {
    setRefreshingSites((prev) => new Set(prev).add(site));
    try {
      const nextState = await tauri.authRefreshRunSite(site);
      const entry = nextState?.perSite?.[site];
      const st = entry?.status;
      if (st === 'not_logged_in') {
        toast.warning(`${site}: ${entry?.message || t('keepaliveStatusNotLoggedIn')}`);
      } else if (st === 'error') {
        toast.error(`${site}: ${entry?.message || t('keepaliveStatusError')}`);
      } else if (st === 'unsupported') {
        toast.info(`${site}: ${entry?.message || t('keepaliveStatusUnsupported')}`);
      } else if (st === 'touched') {
        toast.success(`${site}: ${t('keepaliveStatusTouched')}`);
      } else if (st === 'refreshed') {
        toast.success(`${site}: ${t('keepaliveStatusRefreshed')}`);
      } else {
        toast.info(`${site}: ${entry?.message || t('keepaliveStatusPending')}`);
      }
    } catch (error) {
      toast.error(`${site}: ${formatError(error)}`);
    } finally {
      // Refresh status even on error because Rust persists error state & failure count.
      await refetchAuthRefresh().catch(() => {});
      setRefreshingSites((prev) => {
        const next = new Set(prev);
        next.delete(site);
        return next;
      });
    }
  }

  const config = authRefresh?.config;
  const runState = authRefresh?.runState;
  const allSiteNames = Array.from(
    new Set([
      ...loggedInSites.map((s) => s.site),
      ...Object.keys(config?.perSiteEnabled ?? {}),
      ...Object.keys(runState?.perSite ?? {}),
    ]),
  ).sort((a, b) => a.localeCompare(b));
  const loggedInBySite = new Map(loggedInSites.map((s) => [s.site, s]));

  return (
    <div className="space-y-5">
      <div className="oc-hero-surface rounded-xl border border-border/80 p-5 shadow-[0_1px_2px_rgb(0_0_0/0.03)]">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-[19px] font-semibold tracking-[-0.024em]">
              {t('capabilitiesLogin')}
            </h1>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {t('heroCapabilitiesLogin')}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            loading={loadingSites}
            onClick={() => void loadSites()}
          >
            {!loadingSites && <RefreshCw className="size-3.5" />}
            {t('refresh')}
          </Button>
        </div>
      </div>

      {/* Master schedule card */}
      <Card>
        <CardHeader className="flex-row items-center justify-between gap-4 space-y-0">
          <div className="space-y-1 min-w-0">
            <CardTitle>{t('keepalive')}</CardTitle>
            <CardDescription>{t('keepaliveSummary')}</CardDescription>
          </div>
          <Switch
            checked={Boolean(config?.enabled)}
            disabled={togglingMaster || !config}
            onCheckedChange={(checked) => void toggleMaster(checked)}
            aria-label={t('keepalive')}
          />
        </CardHeader>
        <CardContent className="pt-1 space-y-3">
          <Separator />
          <div className="flex flex-wrap items-center justify-between gap-4 text-xs">
            <div className="flex items-center gap-2 text-muted-foreground">
              <Clock className="size-3.5" />
              <span>{t('keepaliveScheduleTime')}</span>
            </div>
            <TimeInput
              value={config?.scheduleTime ?? '12:00'}
              disabled={!config?.enabled}
              onChange={(next) => updateScheduleTime(next)}
              aria-label={t('keepaliveScheduleTime')}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{t('keepaliveLastRun')}</span>
            <span className="tabular font-mono text-[11.5px]">
              {runState?.lastFullRun
                ? `${formatTimestamp(runState.lastFullRun, language)}${runState.lastFullRunSummary ? ` · ${runState.lastFullRunSummary}` : ''}`
                : t('keepaliveNoRun')}
            </span>
          </div>
        </CardContent>
      </Card>

      {sitesError && (
        <Alert variant="danger">
          <div className="font-medium">{t('keepaliveLoadSitesFailed')}</div>
          <div className="mt-0.5 text-muted-foreground">{sitesError}</div>
        </Alert>
      )}

      {/* Per-site rows */}
      {allSiteNames.length === 0 && !loadingSites ? (
        <EmptyState
          icon={<ShieldCheck className="size-5" />}
          title={t('keepaliveNoSites')}
          description={t('keepaliveEmptyHelp')}
        />
      ) : (
        <Card>
          <CardContent className="p-0 divide-y divide-border/70">
            {allSiteNames.map((site) => {
              const info = loggedInBySite.get(site);
              const runEntry = runState?.perSite[site];
              const badge = siteStatusBadge(runEntry, info?.status, t);
              const enabled = config?.perSiteEnabled[site] ?? true;
              const isRefreshing = refreshingSites.has(site);

              return (
                <div
                  key={site}
                  className="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-muted/35"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <SiteLogo site={site} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-[13px] text-foreground">{site}</span>
                        {info?.identity && (
                          <span className="text-xs text-muted-foreground truncate">
                            {info.identity}
                          </span>
                        )}
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                      </div>
                      <div className="mt-0.5 text-[11.5px] text-muted-foreground truncate tabular">
                        {runEntry?.message
                          ? runEntry.message
                          : runEntry?.lastAttempt
                            ? `${t('keepaliveLastRun')}: ${formatTimestamp(runEntry.lastAttempt, language)}`
                            : info?.checked
                              ? `${t('keepaliveDetectedByAuthStatus')} · ${formatTimestamp(info.checked, language)}`
                              : t('keepaliveDetectedByAuthStatus')}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    <Button
                      variant="outline"
                      size="xs"
                      loading={isRefreshing}
                      onClick={() => void runSiteNow(site)}
                    >
                      {!isRefreshing && <RefreshCw className="size-3" />}
                      {t('keepaliveRefreshSite')}
                    </Button>
                    <Switch
                      checked={enabled}
                      disabled={!config?.enabled || togglingSites.has(site)}
                      onCheckedChange={(checked) => void toggleSite(site, checked)}
                      aria-label={site}
                    />
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
