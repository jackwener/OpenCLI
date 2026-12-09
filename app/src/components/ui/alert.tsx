import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { AlertCircle, AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { cn } from '@/lib/cn';

const alertVariants = cva(
  'flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs leading-relaxed',
  {
    variants: {
      variant: {
        default: 'border-border bg-muted/50 text-foreground',
        warning: 'border-warning/35 bg-warning/10 text-foreground',
        danger: 'border-danger/35 bg-danger/10 text-foreground',
        success: 'border-success/35 bg-success/10 text-foreground',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

export interface AlertProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof alertVariants> {
  hideIcon?: boolean;
}

export function Alert({ className, variant = 'default', hideIcon = false, children, ...props }: AlertProps) {
  const Icon =
    variant === 'danger'
      ? AlertCircle
      : variant === 'warning'
        ? AlertTriangle
        : variant === 'success'
          ? CheckCircle2
          : Info;
  const iconColor =
    variant === 'danger'
      ? 'text-danger'
      : variant === 'warning'
        ? 'text-warning'
        : variant === 'success'
          ? 'text-success'
          : 'text-primary';

  return (
    <div role="alert" className={cn(alertVariants({ variant }), className)} {...props}>
      {!hideIcon && <Icon className={cn('mt-0.5 size-4 shrink-0', iconColor)} aria-hidden="true" />}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
