import { Progress as BaseProgress } from '@base-ui/react/progress';
import { cn } from '@/lib/cn';

export function Progress({
  value,
  className,
  'aria-label': ariaLabel,
}: {
  value: number | null;
  className?: string;
  'aria-label'?: string;
}) {
  return (
    <BaseProgress.Root
      value={value}
      aria-label={ariaLabel}
      className={cn('w-full', className)}
    >
      <BaseProgress.Track className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <BaseProgress.Indicator className="oc-progress-indeterminate h-full rounded-full bg-primary transition-[width] duration-200 ease-out" />
      </BaseProgress.Track>
    </BaseProgress.Root>
  );
}
