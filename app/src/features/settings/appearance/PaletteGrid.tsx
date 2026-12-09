import { Check } from 'lucide-react';
import { cn } from '@/lib/cn';
import type { TranslationKey } from '@/lib/i18n';
import { PALETTES, type ColorPalette } from '@/lib/palettes';

type T = (key: TranslationKey) => string;

export function PaletteGrid({
  value,
  onChange,
  t,
}: {
  value: ColorPalette;
  onChange: (next: ColorPalette) => void;
  t: T;
}) {
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
      {PALETTES.map((palette) => {
        const selected = palette.id === value;
        const modeTag =
          palette.supportsLight && !palette.supportsDark
            ? t('paletteLightOnly')
            : !palette.supportsLight && palette.supportsDark
              ? t('paletteDarkOnly')
              : null;

        return (
          <button
            key={palette.id}
            type="button"
            onClick={() => onChange(palette.id)}
            aria-pressed={selected}
            className={cn(
              'group relative flex flex-col gap-2 rounded-xl border p-2.5 text-left transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
              selected
                ? 'border-primary bg-[var(--primary-soft)] shadow-[0_0_0_1px_var(--primary)]'
                : 'border-border/80 bg-card hover:border-border hover:bg-accent/50',
            )}
          >
            {/* Mini desktop surface preview */}
            <div
              className="flex h-12 w-full overflow-hidden rounded-lg border border-black/10 dark:border-white/10"
              style={{ backgroundColor: palette.swatchBackground }}
            >
              <div
                className="w-1/4 h-full border-r border-black/10 dark:border-white/10 opacity-85"
                style={{ backgroundColor: palette.swatchBackground }}
              />
              <div className="flex-1 p-2 flex flex-col justify-between">
                <div
                  className="h-3 w-full rounded-[4px]"
                  style={{ backgroundColor: palette.swatchSurface }}
                />
                <div className="flex items-center justify-between gap-1.5">
                  <div
                    className="h-2 w-1/2 rounded-full opacity-75"
                    style={{ backgroundColor: palette.swatchSurface }}
                  />
                  <div
                    className="h-2.5 w-6 rounded-full"
                    style={{ backgroundColor: palette.swatchAccent }}
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-1.5 px-0.5">
              <div className="min-w-0">
                <div className="text-xs font-medium text-foreground truncate">{palette.label}</div>
                {modeTag && (
                  <div className="text-[10.5px] text-muted-foreground leading-tight">
                    {modeTag}
                  </div>
                )}
              </div>
              {selected && (
                <span className="inline-flex size-4.5 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
                  <Check className="size-3 stroke-[2.5]" />
                </span>
              )}
            </div>
          </button>
        );
      })}
    </div>
  );
}
