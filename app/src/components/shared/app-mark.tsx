import appIconUrl from '@/assets/app-icon.png';
import { cn } from '@/lib/cn';

const SIZE_CLASSES = {
  sm: 'size-7 rounded-lg',
  md: 'size-8 rounded-[9px]',
  lg: 'size-11 rounded-xl',
  xl: 'size-16 rounded-2xl',
} as const;

export function AppMark({
  size = 'md',
  className,
}: {
  size?: keyof typeof SIZE_CLASSES;
  className?: string;
}) {
  return (
    <img
      src={appIconUrl}
      alt="OpenCLIApp"
      draggable={false}
      className={cn(
        SIZE_CLASSES[size],
        'shrink-0 object-cover select-none ring-1 ring-black/8 dark:ring-white/10 shadow-xs',
        className,
      )}
    />
  );
}
