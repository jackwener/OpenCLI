import * as React from 'react';
import { cn } from '@/lib/cn';

export function Label({ className, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return (
    <label
      className={cn('text-xs font-medium text-foreground/90 leading-none select-none', className)}
      {...props}
    />
  );
}
