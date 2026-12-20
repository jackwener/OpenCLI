import {
  resolveSiteBrandIcon,
  resolveSiteIconAsset,
  siteLogoHue,
  siteLogoInitial,
} from '@/lib/site-icons';
import { cn } from '@/lib/cn';

/** Compute linearized WCAG relative luminance (0..1) of a 6-digit hex color to spot dark-on-dark icons. */
function isDarkBrandHex(hex: string): boolean {
  const clean = hex.replace(/^#/, '');
  if (clean.length !== 6) return false;
  const toLinear = (channel: number) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  const r = toLinear(parseInt(clean.slice(0, 2), 16) / 255);
  const g = toLinear(parseInt(clean.slice(2, 4), 16) / 255);
  const b = toLinear(parseInt(clean.slice(4, 6), 16) / 255);
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance < 0.1;
}

export function SiteLogo({
  site,
  size = 'md',
  className,
}: {
  site: string;
  size?: 'sm' | 'md';
  className?: string;
}) {
  const box = size === 'sm' ? 'size-6 rounded-md' : 'size-7 rounded-lg';
  const imgSize = size === 'sm' ? 'size-3.5' : 'size-4';
  const brand = resolveSiteBrandIcon(site);
  const asset = resolveSiteIconAsset(site);

  if (brand) {
    const darkHex = isDarkBrandHex(brand.hex);
    return (
      <span
        className={cn(
          box,
          'inline-flex shrink-0 items-center justify-center border border-border/70 bg-muted/70 text-foreground',
          className,
        )}
        aria-hidden="true"
      >
        <svg
          viewBox="0 0 24 24"
          className={cn(imgSize, darkHex && 'dark:fill-current')}
          fill={`#${brand.hex}`}
        >
          <path d={brand.path} />
        </svg>
      </span>
    );
  }

  if (asset) {
    return (
      <span
        className={cn(
          box,
          'inline-flex shrink-0 items-center justify-center border border-border/70 bg-muted/60 overflow-hidden',
          className,
        )}
        aria-hidden="true"
      >
        <img src={asset} alt="" className={cn(imgSize, 'object-contain')} loading="lazy" />
      </span>
    );
  }

  const hue = siteLogoHue(site);
  return (
    <span
      className={cn(
        box,
        'inline-flex shrink-0 items-center justify-center text-[11px] font-semibold text-white select-none',
        className,
      )}
      style={{
        background: `linear-gradient(135deg, hsl(${hue} 58% 48%), hsl(${(hue + 28) % 360} 58% 40%))`,
      }}
      aria-hidden="true"
    >
      {siteLogoInitial(site)}
    </span>
  );
}
