import { useEffect, useState } from 'react';
import { cn } from '@/lib/cn';

function normalizeTime(raw: string): string {
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(raw.trim());
  if (!match) return '12:00';
  const h = Math.min(23, Math.max(0, Number(match[1])));
  const m = Math.min(59, Math.max(0, Number(match[2])));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Lightweight 24h HH:mm input using native <input type="time"> with local draft state so typing/arrow-stepping never blurs. */
export function TimeInput({
  value,
  onChange,
  disabled,
  className,
  'aria-label': ariaLabel,
}: {
  value: string;
  onChange: (next: string) => void | Promise<unknown>;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}) {
  const normalizedProp = normalizeTime(value);
  const [draft, setDraft] = useState(normalizedProp);

  useEffect(() => {
    setDraft(normalizedProp);
  }, [normalizedProp]);

  function commit(raw: string) {
    if (!raw.trim()) {
      setDraft(normalizedProp);
      return;
    }
    const next = normalizeTime(raw);
    setDraft(next);
    if (next !== normalizedProp) {
      try {
        const res = onChange(next);
        if (res && typeof (res as Promise<unknown>).catch === 'function') {
          void (res as Promise<unknown>).catch(() => {
            setDraft(normalizedProp);
          });
        }
      } catch {
        setDraft(normalizedProp);
      }
    }
  }

  return (
    <input
      type="time"
      value={draft}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={(e) => {
        setDraft(e.target.value);
      }}
      onBlur={(e) => commit(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          // Delegate commit to onBlur so pressing Enter never fires onChange twice.
          e.currentTarget.blur();
        }
      }}
      className={cn(
        'h-8 rounded-lg border border-input bg-background/75 px-2.5 font-mono text-xs tabular text-foreground transition-colors focus-visible:outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
    />
  );
}
