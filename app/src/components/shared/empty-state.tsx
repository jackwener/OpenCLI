import * as React from 'react';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/cn';

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn('flex flex-col items-center justify-center text-center px-6 py-10', className)}>
      <div className="mb-3 inline-flex size-10 items-center justify-center rounded-xl border border-border/80 bg-muted/70 text-muted-foreground">
        {icon}
      </div>
      <p className="text-sm font-medium text-foreground">{title}</p>
      {description && (
        <p className="mt-1 max-w-sm text-xs text-muted-foreground leading-relaxed">{description}</p>
      )}
      {action && <div className="mt-4">{action}</div>}
    </Card>
  );
}
