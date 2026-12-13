import {
  resolveSiteBrandIcon,
  resolveSiteIconAsset,
  siteLogoHue,
  siteLogoInitial,
} from '@/lib/site-icons';
import { cn } from '@/lib/cn';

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
    return (
      <span
        className={cn(
          box,
          'inline-flex shrink-0 items-center justify-center border border-border/70 bg-muted/70',
          className,
        )}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" className={imgSize} fill={`#${brand.hex}`}>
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
