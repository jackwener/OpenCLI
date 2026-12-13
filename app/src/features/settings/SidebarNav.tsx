import {
  ChevronRight,
  FileText,
  LayoutDashboard,
  Palette,
  Search,
  Settings2,
  ShieldCheck,
  Sliders,
  Sparkles,
  Terminal,
  Users,
} from 'lucide-react';
import { AppMark } from '@/components/shared/app-mark';
import { StatusDot } from '@/components/shared/status-dot';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '@/lib/cn';
import type { TranslationKey } from '@/lib/i18n';
import { deriveReadiness } from '@/lib/status';
import { CAPABILITY_PAGES, type AppStatus, type SettingsPage } from '@/lib/types';

type T = (key: TranslationKey) => string;

export function SidebarNav({
  page,
  onSelectPage,
  capabilitiesOpen,
  onCapabilitiesOpenChange,
  onOpenCommandPalette,
  status,
  hasUpdate,
  t,
}: {
  page: SettingsPage;
  onSelectPage: (page: SettingsPage) => void;
  capabilitiesOpen: boolean;
  onCapabilitiesOpenChange: (open: boolean) => void;
  onOpenCommandPalette: () => void;
  status: AppStatus | null;
  hasUpdate: boolean;
  t: T;
}) {
  const fallbackMac =
    typeof navigator !== 'undefined' && /macintosh|mac os x/i.test(navigator.userAgent);
  const isMac = status ? status.environment.platform === 'macos' : fallbackMac;
  const readiness = deriveReadiness(status, t);
  const inCapabilities = CAPABILITY_PAGES.includes(page);

  const capabilityItems: Array<{
    id: SettingsPage;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'capabilities-login', label: t('capabilitiesLogin'), icon: ShieldCheck },
    { id: 'capabilities-commands', label: t('capabilitiesCommands'), icon: Terminal },
    { id: 'capabilities-web-markdown', label: t('capabilitiesWebMarkdown'), icon: FileText },
    { id: 'capabilities-account-archive', label: t('capabilitiesAccountArchive'), icon: Users },
  ];

  return (
    <aside className="flex h-full w-[228px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground select-none">
      {/* macOS traffic light drag strip */}
      <div
        data-tauri-drag-region={isMac ? '' : undefined}
        className={cn('shrink-0 px-3.5', isMac ? 'pt-9 pb-2.5' : 'pt-3.5 pb-2.5')}
      >
        <div className="flex items-center gap-2.5 pointer-events-none">
          <AppMark size="sm" />
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold tracking-[-0.018em] leading-tight text-foreground truncate">
              {t('title')}
            </div>
            {status?.appVersion && (
              <div className="text-[10.5px] font-mono tabular text-muted-foreground leading-tight">
                v{status.appVersion}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Quick Jump (Cmd+K) trigger */}
      <div className="px-3 pb-2.5">
        <button
          type="button"
          onClick={onOpenCommandPalette}
          className="flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-border/80 bg-background/70 px-2.5 text-xs text-muted-foreground transition-colors hover:border-border hover:bg-background hover:text-foreground cursor-pointer"
        >
          <span className="inline-flex items-center gap-1.5 truncate">
            <Search className="size-3.5 shrink-0 opacity-75" />
            <span className="truncate">{t('commandPaletteHint')}</span>
          </span>
          <kbd className="rounded border border-border/80 bg-muted/80 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
            {isMac ? '⌘K' : 'Ctrl K'}
          </kbd>
        </button>
      </div>

      {/* Navigation items */}
      <ScrollArea className="flex-1 px-2.5">
        <nav aria-label={t('sidebarNavLabel')} className="space-y-1 pb-3">
          <NavItem
            active={page === 'overview'}
            icon={LayoutDashboard}
            label={t('overview')}
            onClick={() => onSelectPage('overview')}
          />

          {/* Collapsible Capabilities group */}
          <Collapsible open={capabilitiesOpen} onOpenChange={onCapabilitiesOpenChange}>
            <CollapsibleTrigger
              className={cn(
                'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer',
                inCapabilities && !capabilitiesOpen
                  ? 'bg-sidebar-accent text-sidebar-accent-foreground'
                  : 'text-sidebar-foreground/85 hover:bg-sidebar-accent/65 hover:text-sidebar-accent-foreground',
              )}
            >
              <span className="inline-flex items-center gap-2 min-w-0">
                <Sparkles className="size-3.5 shrink-0 opacity-80" />
                <span className="truncate">{t('capabilities')}</span>
              </span>
              <ChevronRight
                className={cn(
                  'size-3.5 shrink-0 opacity-65 transition-transform duration-150',
                  capabilitiesOpen && 'rotate-90',
                )}
              />
            </CollapsibleTrigger>

            <CollapsibleContent>
              <div className="mt-0.5 ml-3 border-l border-sidebar-border/80 pl-2 space-y-0.5">
                {capabilityItems.map((item) => (
                  <NavItem
                    key={item.id}
                    active={page === item.id}
                    icon={item.icon}
                    label={item.label}
                    compact
                    onClick={() => onSelectPage(item.id)}
                  />
                ))}
              </div>
            </CollapsibleContent>
          </Collapsible>

          <NavItem
            active={page === 'features'}
            icon={Sliders}
            label={t('features')}
            onClick={() => onSelectPage('features')}
          />
          <NavItem
            active={page === 'appearance'}
            icon={Palette}
            label={t('appearance')}
            onClick={() => onSelectPage('appearance')}
          />
          <NavItem
            active={page === 'system'}
            icon={Settings2}
            label={t('sysSection')}
            indicator={hasUpdate}
            onClick={() => onSelectPage('system')}
          />
        </nav>
      </ScrollArea>

      {/* Footer live bridge status */}
      <div className="border-t border-sidebar-border p-2.5">
        <button
          type="button"
          onClick={() => onSelectPage('overview')}
          className="flex w-full items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/55 px-2.5 py-2 text-left text-xs transition-colors hover:bg-background cursor-pointer"
        >
          <span className="inline-flex items-center gap-2 min-w-0">
            <StatusDot tone={readiness.tone} pulse={readiness.allReady} />
            <span className="truncate font-medium text-foreground">{readiness.label}</span>
          </span>
          {status?.runtime.opencliVersion && (
            <span className="shrink-0 font-mono text-[10.5px] tabular text-muted-foreground">
              v{status.runtime.opencliVersion}
            </span>
          )}
        </button>
      </div>
    </aside>
  );
}

function NavItem({
  active,
  icon: Icon,
  label,
  compact = false,
  indicator = false,
  onClick,
}: {
  active: boolean;
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  compact?: boolean;
  indicator?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex w-full items-center justify-between gap-2 rounded-lg text-left font-medium transition-colors cursor-pointer',
        compact ? 'px-2 py-1.5 text-[12px]' : 'px-2.5 py-1.5 text-[12.5px]',
        active
          ? 'bg-sidebar-accent text-sidebar-accent-foreground shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--border)_60%,transparent)]'
          : 'text-sidebar-foreground/85 hover:bg-sidebar-accent/65 hover:text-sidebar-accent-foreground',
      )}
    >
      <span className="inline-flex items-center gap-2 min-w-0">
        <Icon className={cn('size-3.5 shrink-0', active ? 'text-primary' : 'opacity-75')} />
        <span className="truncate">{label}</span>
      </span>
      {indicator && <span className="size-2 shrink-0 rounded-full bg-primary" />}
    </button>
  );
}
