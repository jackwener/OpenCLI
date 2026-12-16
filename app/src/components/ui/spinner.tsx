import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/cn';

const SIZE_CLASSES = {
  xs: 'size-3.5',
  sm: 'size-4',
  md: 'size-5',
} as const;

export function Spinner({
  size = 'md',
  className,
}: {
  size?: keyof typeof SIZE_CLASSES;
  className?: string;
}) {
  return (
    <Loader2
      className={cn(SIZE_CLASSES[size], 'animate-spin text-primary', className)}
      aria-label="Loading"
    />
  );
}
