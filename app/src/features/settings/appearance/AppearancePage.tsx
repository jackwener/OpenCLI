import { Globe, Monitor, Moon, Palette, Sun } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import type { TranslationKey } from '@/lib/i18n';
import type { ColorPalette } from '@/lib/palettes';
import type { Language, ThemeMode } from '@/lib/types';
import { PaletteGrid } from './PaletteGrid';

type T = (key: TranslationKey) => string;

export function AppearancePage({
  language,
  setLanguage,
  theme,
  setTheme,
  palette,
  setPalette,
  t,
}: {
  language: Language;
  setLanguage: (next: Language) => void;
  theme: ThemeMode;
  setTheme: (next: ThemeMode) => void;
  palette: ColorPalette;
  setPalette: (next: ColorPalette) => void;
  t: T;
}) {
  const themeLabels: Record<ThemeMode, string> = {
    system: t('system'),
    light: t('light'),
    dark: t('dark'),
  };

  return (
    <div className="space-y-5">
      <div className="oc-hero-surface rounded-xl border border-border/80 p-5 shadow-[0_1px_2px_rgb(0_0_0/0.03)]">
        <h1 className="text-[19px] font-semibold tracking-[-0.024em]">{t('appearance')}</h1>
        <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
          {t('heroAppearance')}
        </p>
      </div>

      {/* Language & Theme mode */}
      <Card>
        <CardContent className="p-4 space-y-3.5">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-2.5 min-w-0">
              <Globe className="size-4 text-primary shrink-0" />
              <div className="text-[13px] font-medium text-foreground">{t('language')}</div>
            </div>
            <Select
              value={language}
              onValueChange={(value) => {
                if (value === 'en' || value === 'zh-CN') setLanguage(value);
              }}
            >
              <SelectTrigger>
                <SelectValue>
                  {(val: string | null) => (val === 'zh-CN' ? '简体中文' : 'English')}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="en">English</SelectItem>
                <SelectItem value="zh-CN">简体中文</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <Separator />

          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-2.5 min-w-0">
              {theme === 'light' ? (
                <Sun className="size-4 text-primary shrink-0" />
              ) : theme === 'dark' ? (
                <Moon className="size-4 text-primary shrink-0" />
              ) : (
                <Monitor className="size-4 text-primary shrink-0" />
              )}
              <div className="text-[13px] font-medium text-foreground">{t('theme')}</div>
            </div>
            <Select
              value={theme}
              onValueChange={(value) => {
                if (value === 'system' || value === 'light' || value === 'dark') setTheme(value);
              }}
            >
              <SelectTrigger>
                <SelectValue>
                  {(val: string | null) =>
                    val === 'light' || val === 'dark' || val === 'system'
                      ? themeLabels[val]
                      : themeLabels.system
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="system">{t('system')}</SelectItem>
                <SelectItem value="light">{t('light')}</SelectItem>
                <SelectItem value="dark">{t('dark')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      {/* 12 Curated Palettes */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <Palette className="size-4 text-primary shrink-0" />
            <CardTitle>{t('colorTheme')}</CardTitle>
          </div>
          <CardDescription>{t('colorThemeHint')}</CardDescription>
        </CardHeader>
        <CardContent className="pt-1">
          <PaletteGrid value={palette} onChange={setPalette} t={t} />
        </CardContent>
      </Card>
    </div>
  );
}
