import { cn } from '@/lib/cn';

function normalizeTime(raw: string): string {
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(raw.trim());
  if (!match) return '12:00';
  const h = Math.min(23, Math.max(0, Number(match[1])));
  const m = Math.min(59, Math.max(0, Number(match[2])));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Lightweight 24h HH:mm input using native <input type="time">. */
export function TimeInput({
  value,
  onChange,
  disabled,
  className,
  'aria-label': ariaLabel,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}) {
  return (
    <input
      type="time"
      value={normalizeTime(value)}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={(e) => {
        if (e.target.value) onChange(normalizeTime(e.target.value));
      }}
      className={cn(
        'h-8 rounded-lg border border-input bg-background/75 px-2.5 font-mono text-xs tabular text-foreground transition-colors focus-visible:outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
    />
  );
}
