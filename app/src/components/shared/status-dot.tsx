import * as React from 'react';
import type { StatusTone } from '@/lib/status';
import { cn } from '@/lib/cn';

const DOT_TONE: Record<StatusTone, string> = {
  success: 'bg-success ring-success/25',
  warning: 'bg-warning ring-warning/30',
  danger: 'bg-danger ring-danger/30',
  neutral: 'bg-muted-foreground/50 ring-muted-foreground/15',
};

export function StatusDot({
  tone,
  pulse = false,
  className,
}: {
  tone: StatusTone;
  pulse?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-block size-2 rounded-full ring-[3px] shrink-0',
        DOT_TONE[tone],
        pulse && 'animate-pulse',
        className,
      )}
      aria-hidden="true"
    />
  );
}

export function SignalPill({
  label,
  ok,
  tone,
}: {
  label: string;
  ok?: boolean;
  tone?: StatusTone;
}) {
  const resolved: StatusTone = tone ?? (ok ? 'success' : 'warning');
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-border/75 bg-background/75 px-2.5 py-0.5 text-[11.5px] font-medium text-foreground/90">
      <StatusDot tone={resolved} className="size-1.5 ring-2" />
      <span>{label}</span>
    </span>
  );
}

export function SettingRow({
  icon,
  title,
  description,
  value,
  tone,
  action,
  className,
}: {
  icon?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  value?: React.ReactNode;
  tone?: StatusTone;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex items-center gap-3 px-4 py-3', className)}>
      {icon && (
        <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/65 text-primary">
          {icon}
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-[13.5px] font-medium text-foreground leading-snug">{title}</span>
          {value && (
            <span className="text-xs font-mono text-muted-foreground tabular truncate">{value}</span>
          )}
        </div>
        {description && (
          <div className="mt-0.5 text-xs text-muted-foreground leading-relaxed break-words">
            {description}
          </div>
        )}
      </div>
      <div className="flex items-center gap-2.5 shrink-0">
        {tone && <StatusDot tone={tone} />}
        {action}
      </div>
    </div>
  );
}
