import { useCallback, useEffect, useState } from 'react';
import { Coffee, EyeOff, Power, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import { useStatus } from '@/hooks/use-status';
import type { TranslationKey } from '@/lib/i18n';
import { formatError, formatTimestamp, tauri } from '@/lib/tauri';
import type { AutostartStatus, Language, SkillsStatus } from '@/lib/types';
import { SkillsInstallDialog } from './SkillsInstallDialog';

type T = (key: TranslationKey) => string;

export function FeaturesPage({ language, t }: { language: Language; t: T }) {
  const {
    environment,
    browserPrefs,
    keepAwake,
    refetchKeepAwake,
    updateBrowserPrefs,
  } = useStatus();

  const [savingPrefs, setSavingPrefs] = useState(false);
  const [togglingAwake, setTogglingAwake] = useState(false);

  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [autostartError, setAutostartError] = useState('');
  const [togglingAutostart, setTogglingAutostart] = useState(false);

  const [skillsStatus, setSkillsStatus] = useState<SkillsStatus | null>(null);
  const [skillsOpen, setSkillsOpen] = useState(false);

  const loadAutostart = useCallback(async () => {
    setAutostartError('');
    try {
      setAutostart(await tauri.autostartStatus());
    } catch (error) {
      setAutostartError(formatError(error));
    }
  }, []);

  const loadSkills = useCallback(async () => {
    try {
      setSkillsStatus(await tauri.skillsStatus());
    } catch {
      /* ignore if runtime unavailable */
    }
  }, []);

  useEffect(() => {
    void loadAutostart();
    void loadSkills();
  }, [loadAutostart, loadSkills]);

  async function toggleQuietMode(enabled: boolean) {
    setSavingPrefs(true);
    try {
      await updateBrowserPrefs({ windowMode: enabled ? 'background' : 'default' });
      toast.success(enabled ? t('quietBrowserShortOn') : t('quietBrowserShortOff'));
    } catch (error) {
      toast.error(formatError(error));
    } finally {
      setSavingPrefs(false);
    }
  }

  async function toggleCloseOwnedTab(enabled: boolean) {
    setSavingPrefs(true);
    try {
      await updateBrowserPrefs({ closeOwnedTab: enabled });
    } catch (error) {
      toast.error(formatError(error));
    } finally {
      setSavingPrefs(false);
    }
  }

  async function toggleKeepAwake(enabled: boolean) {
    setTogglingAwake(true);
    try {
      await tauri.keepAwakeSetEnabled(enabled);
      await refetchKeepAwake();
    } catch (error) {
      toast.error(`${t('keepAwake')}: ${formatError(error)}`);
    } finally {
      setTogglingAwake(false);
    }
  }

  async function toggleAutostart(enabled: boolean) {
    setTogglingAutostart(true);
    setAutostartError('');
    try {
      const next = await tauri.autostartSetEnabled(enabled);
      setAutostart(next);
      if (next.status === 'error') {
        toast.error(next.message || t('launchAtLoginSaveFailed'));
      } else if (next.status === 'enabled_pending') {
        toast.warning(next.message || t('launchAtLoginPending'));
      } else {
        toast.success(next.enabled ? t('launchAtLoginOn') : t('launchAtLoginOff'));
      }
    } catch (error) {
      toast.error(`${t('launchAtLoginSaveFailed')}: ${formatError(error)}`);
    } finally {
      setTogglingAutostart(false);
    }
  }

  const quietEnabled = browserPrefs?.windowMode === 'background';
  const closeTabEnabled = browserPrefs?.closeOwnedTab === true;
  const keepAwakeSupported = environment?.capabilities.keepAwake ?? true;
  const keepAwakeEnabled = keepAwake?.config.enabled === true;

  return (
    <div className="space-y-5">
      <div className="oc-hero-surface rounded-xl border border-border/80 p-5 shadow-[0_1px_2px_rgb(0_0_0/0.03)]">
        <h1 className="text-[19px] font-semibold tracking-[-0.024em]">{t('features')}</h1>
        <p className="mt-1 text-xs text-muted-foreground leading-relaxed">{t('heroFeatures')}</p>
      </div>

      {/* Browser Behavior (Quiet Mode & Auto-close tabs — #13) */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <EyeOff className="size-4 text-primary shrink-0" />
            <CardTitle>{t('browserBehaviorTitle')}</CardTitle>
          </div>
          <CardDescription>{t('browserBehaviorSummary')}</CardDescription>
        </CardHeader>
        <CardContent className="pt-1 space-y-3.5">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5 min-w-0">
              <div className="text-[13px] font-medium text-foreground">{t('quietBrowserTitle')}</div>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {t('quietBrowserSummary')}
              </p>
            </div>
            <Switch
              checked={quietEnabled}
              disabled={savingPrefs || !browserPrefs}
              onCheckedChange={(checked) => void toggleQuietMode(checked)}
              aria-label={t('quietBrowserTitle')}
            />
          </div>

          <Separator />

          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5 min-w-0">
              <div className="text-[13px] font-medium text-foreground">
                {t('closeOwnedTabTitle')}
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {t('closeOwnedTabSummary')}
              </p>
            </div>
            <Switch
              checked={closeTabEnabled}
              disabled={savingPrefs || !browserPrefs}
              onCheckedChange={(checked) => void toggleCloseOwnedTab(checked)}
              aria-label={t('closeOwnedTabTitle')}
            />
          </div>
        </CardContent>
      </Card>

      {/* Keep Computer Awake */}
      <Card>
        <CardHeader className="flex-row items-center justify-between gap-4 space-y-0">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2">
              <Coffee className="size-4 text-primary shrink-0" />
              <CardTitle>{t('keepAwake')}</CardTitle>
              <Badge variant={keepAwakeEnabled ? 'success' : 'secondary'}>
                {keepAwakeEnabled ? t('keepAwakeOn') : t('keepAwakeOff')}
              </Badge>
            </div>
            <CardDescription>{t('keepAwakeSummary')}</CardDescription>
          </div>
          <Switch
            checked={keepAwakeEnabled}
            disabled={
              togglingAwake ||
              !keepAwake ||
              !keepAwakeSupported ||
              keepAwake.helperInstalled === false
            }
            onCheckedChange={(checked) => void toggleKeepAwake(checked)}
            aria-label={t('keepAwake')}
          />
        </CardHeader>
        <CardContent className="pt-1 space-y-2 text-xs text-muted-foreground">
          {(!keepAwakeSupported || keepAwake?.helperInstalled === false) && (
            <Alert variant="warning">{t('keepAwakeHelperMissing')}</Alert>
          )}
          {keepAwake?.state?.lastError && (
            <Alert variant="danger">{keepAwake.state.lastError}</Alert>
          )}
          {keepAwake?.state && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] tabular">
              {keepAwake.state.activeUsers.length > 0 && (
                <span>
                  {t('keepAwakeActiveUsers').replace(
                    '{count}',
                    String(keepAwake.state.activeUsers.length),
                  )}
                </span>
              )}
              {keepAwake.state.lastHelperWrite && (
                <span>
                  {t('keepAwakeLastWrite')}:{' '}
                  {formatTimestamp(keepAwake.state.lastHelperWrite, language)}
                </span>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Launch at Login */}
      <Card>
        <CardHeader className="flex-row items-center justify-between gap-4 space-y-0">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2">
              <Power className="size-4 text-primary shrink-0" />
              <CardTitle>{t('launchAtLogin')}</CardTitle>
              {autostart && (
                <Badge variant={autostart.enabled ? 'success' : 'secondary'}>
                  {autostart.enabled
                    ? autostart.loaded
                      ? t('launchAtLoginLoaded')
                      : t('launchAtLoginPending')
                    : t('launchAtLoginOff')}
                </Badge>
              )}
            </div>
            <CardDescription>{t('launchAtLoginSummary')}</CardDescription>
          </div>
          <Switch
            checked={autostart?.enabled === true}
            disabled={togglingAutostart || !autostart}
            onCheckedChange={(checked) => void toggleAutostart(checked)}
            aria-label={t('launchAtLogin')}
          />
        </CardHeader>
        {(autostartError || autostart?.status === 'error') && (
          <CardContent className="pt-1">
            <Alert variant="warning">
              <div className="font-medium">
                {autostartError ? t('launchAtLoginLoadFailed') : t('launchAtLoginSaveFailed')}
              </div>
              <div className="mt-0.5 text-muted-foreground">
                {autostartError || autostart?.message}
              </div>
            </Alert>
          </CardContent>
        )}
      </Card>

      {/* OpenCLI Skills */}
      <Card>
        <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2">
              <Sparkles className="size-4 text-primary shrink-0" />
              <CardTitle>{t('opencliSkills')}</CardTitle>
            </div>
            <CardDescription>{t('opencliSkillsSummary')}</CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={() => setSkillsOpen(true)}>
            {t('installOpencliSkills')}
          </Button>
        </CardHeader>
        {skillsStatus && skillsStatus.targets.length > 0 && (
          <CardContent className="pt-1 space-y-2">
            {skillsStatus.targets.map((target) => (
              <div
                key={target.target}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/75 bg-muted/30 px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-medium capitalize text-foreground">{target.target}</span>
                  <code className="ml-2 text-[11px] font-mono text-muted-foreground break-all">
                    {target.path}
                  </code>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {target.installed.length > 0 && (
                    <Badge variant="success" className="tabular text-[10.5px]">
                      {t('skillsStatusInstalled').replace('{count}', String(target.installed.length))}
                    </Badge>
                  )}
                  {target.linked.length > 0 && (
                    <Badge variant="accent" className="tabular text-[10.5px]">
                      {t('skillsStatusLinked').replace('{count}', String(target.linked.length))}
                    </Badge>
                  )}
                  {target.unmanaged.length > 0 && (
                    <Badge variant="warning" className="tabular text-[10.5px]">
                      {t('skillsStatusConflict').replace('{count}', String(target.unmanaged.length))}
                    </Badge>
                  )}
                  {target.missing.length > 0 && (
                    <Badge variant="outline" className="tabular text-[10.5px]">
                      {t('skillsStatusMissing').replace('{count}', String(target.missing.length))}
                    </Badge>
                  )}
                </div>
              </div>
            ))}
          </CardContent>
        )}
      </Card>

      <SkillsInstallDialog
        open={skillsOpen}
        onOpenChange={setSkillsOpen}
        environment={environment}
        onInstalled={loadSkills}
        t={t}
      />
    </div>
  );
}
