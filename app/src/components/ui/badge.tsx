import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/cn';

const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium leading-tight tracking-[0.01em] whitespace-nowrap transition-colors',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary text-primary-foreground',
        secondary: 'border-border/70 bg-secondary text-secondary-foreground',
        outline: 'border-border bg-transparent text-muted-foreground',
        accent: 'border-[var(--primary-soft-border)] bg-[var(--primary-soft)] text-primary',
        success: 'border-success/25 bg-success/12 text-success',
        warning: 'border-warning/30 bg-warning/14 text-warning',
        danger: 'border-danger/30 bg-danger/12 text-danger',
      },
    },
    defaultVariants: {
      variant: 'secondary',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
