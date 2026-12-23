import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ClipboardCopy,
  EyeOff,
  FileText,
  LayoutDashboard,
  MessageSquarePlus,
  Moon,
  Palette,
  Play,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Sliders,
  Terminal,
  Users,
} from 'lucide-react';
import { SiteLogo } from '@/components/shared/site-logo';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '@/lib/cn';
import type { TranslationKey } from '@/lib/i18n';
import type { OpenCLICommandCatalogEntry, SettingsPage } from '@/lib/types';

type T = (key: TranslationKey) => string;

type PaletteItem = {
  id: string;
  group: 'pages' | 'actions' | 'commands';
  title: string;
  subtitle?: string;
  keywords: string;
  icon?: React.ComponentType<{ className?: string }>;
  site?: string;
  onSelect: () => void;
};

export function CommandPaletteDialog({
  open,
  onOpenChange,
  commands,
  onNavigate,
  onSelectCommand,
  onRefreshStatus,
  onEnsureDaemon,
  onCopyDiagnostics,
  onToggleQuietMode,
  onToggleTheme,
  onOpenFeedback,
  onCheckUpdates,
  t,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  commands: OpenCLICommandCatalogEntry[];
  onNavigate: (page: SettingsPage) => void;
  onSelectCommand: (entry: OpenCLICommandCatalogEntry) => void;
  onRefreshStatus: () => void;
  onEnsureDaemon: () => void;
  onCopyDiagnostics: () => void;
  onToggleQuietMode: () => void;
  onToggleTheme: () => void;
  onOpenFeedback: () => void;
  onCheckUpdates: () => void;
  t: T;
}) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
    }
  }, [open]);

  const allItems = useMemo<PaletteItem[]>(() => {
    const pages: PaletteItem[] = [
      {
        id: 'page:overview',
        group: 'pages',
        title: t('overview'),
        subtitle: t('heroOverview'),
        keywords: 'overview status health cli daemon browser',
        icon: LayoutDashboard,
        onSelect: () => onNavigate('overview'),
      },
      {
        id: 'page:login',
        group: 'pages',
        title: t('capabilitiesLogin'),
        subtitle: t('heroCapabilitiesLogin'),
        keywords: 'stay signed in auth keepalive login session',
        icon: ShieldCheck,
        onSelect: () => onNavigate('capabilities-login'),
      },
      {
        id: 'page:commands',
        group: 'pages',
        title: t('capabilitiesCommands'),
        subtitle: t('heroCapabilitiesCommands'),
        keywords: 'commands catalog run cli adapter custom override',
        icon: Terminal,
        onSelect: () => onNavigate('capabilities-commands'),
      },
      {
        id: 'page:web-markdown',
        group: 'pages',
        title: t('capabilitiesWebMarkdown'),
        subtitle: t('heroCapabilitiesWebMarkdown'),
        keywords: 'web markdown url article convert export',
        icon: FileText,
        onSelect: () => onNavigate('capabilities-web-markdown'),
      },
      {
        id: 'page:archive',
        group: 'pages',
        title: t('capabilitiesAccountArchive'),
        subtitle: t('heroCapabilitiesAccountArchive'),
        keywords: 'account analysis archive twitter x sqlite posts',
        icon: Users,
        onSelect: () => onNavigate('capabilities-account-archive'),
      },
      {
        id: 'page:features',
        group: 'pages',
        title: t('features'),
        subtitle: t('heroFeatures'),
        keywords: 'features quiet background keep awake autostart login skills',
        icon: Sliders,
        onSelect: () => onNavigate('features'),
      },
      {
        id: 'page:appearance',
        group: 'pages',
        title: t('appearance'),
        subtitle: t('heroAppearance'),
        keywords: 'appearance theme light dark palette language color',
        icon: Palette,
        onSelect: () => onNavigate('appearance'),
      },
      {
        id: 'page:system',
        group: 'pages',
        title: t('sysSection'),
        subtitle: t('heroSystem'),
        keywords: 'system updates diagnostics logs feedback uninstall wizard',
        icon: Settings2,
        onSelect: () => onNavigate('system'),
      },
    ];

    const actions: PaletteItem[] = [
      {
        id: 'action:refresh',
        group: 'actions',
        title: t('refresh'),
        keywords: 'refresh reload status probe bridge',
        icon: RefreshCw,
        onSelect: onRefreshStatus,
      },
      {
        id: 'action:daemon',
        group: 'actions',
        title: t('startDaemon'),
        keywords: 'start restart daemon browser bridge',
        icon: Play,
        onSelect: onEnsureDaemon,
      },
      {
        id: 'action:quiet',
        group: 'actions',
        title: t('quietBrowserTitle'),
        keywords: 'quiet background window mode popup focus',
        icon: EyeOff,
        onSelect: onToggleQuietMode,
      },
      {
        id: 'action:diagnostics',
        group: 'actions',
        title: t('copyDiagnostics'),
        keywords: 'copy diagnostics logs bug report',
        icon: ClipboardCopy,
        onSelect: onCopyDiagnostics,
      },
      {
        id: 'action:theme',
        group: 'actions',
        title: `${t('theme')}: ${t('light')} / ${t('dark')}`,
        keywords: 'toggle theme light dark mode',
        icon: Moon,
        onSelect: onToggleTheme,
      },
      {
        id: 'action:updates',
        group: 'actions',
        title: t('checkUpdates'),
        keywords: 'check updates version upgrade',
        icon: RefreshCw,
        onSelect: onCheckUpdates,
      },
      {
        id: 'action:feedback',
        group: 'actions',
        title: t('feedbackOpenIssue'),
        keywords: 'feedback bug issue report suggestion',
        icon: MessageSquarePlus,
        onSelect: onOpenFeedback,
      },
    ];

    return [...pages, ...actions];
  }, [
    onNavigate,
    onRefreshStatus,
    onEnsureDaemon,
    onCopyDiagnostics,
    onToggleQuietMode,
    onToggleTheme,
    onOpenFeedback,
    onCheckUpdates,
    t,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return allItems.slice(0, 15);
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    const matches: PaletteItem[] = [];
    for (const item of allItems) {
      const hay = `${item.title} ${item.subtitle ?? ''} ${item.keywords}`.toLowerCase();
      if (tokens.every((tok) => hay.includes(tok))) {
        matches.push(item);
        if (matches.length >= 30) return matches;
      }
    }
    // Search across ALL OpenCLI commands before slicing so none are dropped.
    for (const cmd of commands) {
      const hay = `opencli ${cmd.site} ${cmd.name} ${cmd.domain ?? ''} ${cmd.description ?? ''}`.toLowerCase();
      if (tokens.every((tok) => hay.includes(tok))) {
        matches.push({
          id: `cmd:${cmd.site}/${cmd.name}`,
          group: 'commands',
          title: `opencli ${cmd.site} ${cmd.name}`,
          subtitle: cmd.description,
          keywords: hay,
          site: cmd.site,
          onSelect: () => onSelectCommand(cmd),
        });
        if (matches.length >= 30) break;
      }
    }
    return matches;
  }, [allItems, commands, onSelectCommand, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    itemRefs.current.length = filtered.length;
    setActiveIndex((prev) =>
      filtered.length === 0 ? 0 : Math.min(prev, filtered.length - 1),
    );
  }, [filtered.length]);

  useEffect(() => {
    itemRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, query]);

  function runItem(item: PaletteItem | undefined) {
    if (!item) return;
    onOpenChange(false);
    item.onSelect();
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (filtered.length ? (prev + 1) % filtered.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) =>
        filtered.length ? (prev - 1 + filtered.length) % filtered.length : 0,
      );
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runItem(filtered[activeIndex]);
    }
  }

  const groups: Array<{ key: PaletteItem['group']; label: string }> = [
    { key: 'pages', label: t('commandPaletteGroupPages') },
    { key: 'actions', label: t('commandPaletteGroupActions') },
    { key: 'commands', label: t('commandPaletteGroupCommands') },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showClose={false}
        onKeyDown={handleKeyDown}
        className="top-[18%] translate-y-0 w-[min(92vw,560px)] p-0 overflow-hidden"
      >
        <DialogTitle className="sr-only">{t('commandPaletteHint')}</DialogTitle>
        <div className="flex shrink-0 items-center gap-2.5 border-b border-border/80 px-3.5 py-2.5">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('commandPalettePlaceholder')}
            autoFocus
            className="w-full bg-transparent text-[13.5px] text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <kbd className="rounded border border-border/80 bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            ESC
          </kbd>
        </div>

        <ScrollArea className="max-h-[380px]">
          <div className="p-2">
            {filtered.length === 0 ? (
              <div className="py-10 text-center text-xs text-muted-foreground">
                {t('commandPaletteEmpty')}
              </div>
            ) : (
              groups.map((group) => {
                const groupItems = filtered.filter((item) => item.group === group.key);
                if (groupItems.length === 0) return null;
                return (
                  <div key={group.key} className="mb-2 last:mb-0">
                    <div className="px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                      {group.label}
                    </div>
                    <div className="space-y-0.5">
                      {groupItems.map((item) => {
                        const globalIdx = filtered.indexOf(item);
                        const active = globalIdx === activeIndex;
                        const Icon = item.icon;
                        return (
                          <button
                            key={item.id}
                            ref={(el) => {
                              itemRefs.current[globalIdx] = el;
                            }}
                            type="button"
                            onMouseEnter={() => setActiveIndex(globalIdx)}
                            onClick={() => runItem(item)}
                            className={cn(
                              'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors cursor-pointer',
                              active
                                ? 'bg-accent text-accent-foreground'
                                : 'text-foreground hover:bg-accent/60',
                            )}
                          >
                            {item.site ? (
                              <SiteLogo site={item.site} size="sm" className="size-5 rounded" />
                            ) : Icon ? (
                              <Icon className="size-4 shrink-0 text-muted-foreground" />
                            ) : null}
                            <div className="min-w-0 flex-1">
                              <div
                                className={cn(
                                  'text-xs font-medium truncate',
                                  item.group === 'commands' && 'font-mono',
                                )}
                              >
                                {item.title}
                              </div>
                              {item.subtitle && (
                                <div className="text-[11px] text-muted-foreground truncate">
                                  {item.subtitle}
                                </div>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
