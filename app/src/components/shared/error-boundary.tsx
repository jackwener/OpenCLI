import React from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { makeT } from '@/lib/i18n';
import { readStoredLanguage } from '@/hooks/use-appearance';
import { formatError, tauri } from '@/lib/tauri';

function FatalFallback({ error }: { error: unknown }) {
  const t = makeT(readStoredLanguage());
  return (
    <div className="grid h-dvh w-screen place-items-center bg-background px-6 text-foreground">
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-lg">
        <div className="inline-flex items-center gap-1.5 rounded-full border border-danger/30 bg-danger/10 px-2.5 py-0.5 text-[11px] font-medium text-danger">
          <AlertTriangle className="size-3" />
          <span>{t('fatalBadge')}</span>
        </div>
        <h1 className="mt-3 text-xl font-semibold tracking-[-0.025em]">{t('fatalTitle')}</h1>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{t('fatalBody')}</p>
        <pre className="mt-4 max-h-40 overflow-auto rounded-lg border border-border bg-muted/60 p-3 font-mono text-[11.5px] whitespace-pre-wrap selectable">
          {formatError(error)}
        </pre>
        <div className="mt-5 flex justify-end">
          <Button onClick={() => window.location.reload()}>
            <RotateCw />
            {t('fatalReload')}
          </Button>
        </div>
      </div>
    </div>
  );
}

export class RootErrorBoundary extends React.Component<
  { windowLabel: string; children: React.ReactNode },
  { error: unknown }
> {
  state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo) {
    console.error('OpenCLIApp root render failed', error, info);
    void tauri
      .reportFrontendError(
        this.props.windowLabel,
        `${formatError(error)}\n${info.componentStack ?? ''}`,
      )
      .catch(() => {});
  }

  render() {
    if (this.state.error) return <FatalFallback error={this.state.error} />;
    return this.props.children;
  }
}
