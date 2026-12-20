import React, { Suspense, lazy, useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Toaster } from 'sonner';
import '@/styles/globals.css';
import { RootErrorBoundary } from '@/components/shared/error-boundary';
import { Spinner } from '@/components/ui/spinner';
import { useResolvedAppearanceMode } from '@/hooks/use-appearance';
import { StatusProvider, useStatus } from '@/hooks/use-status';
import { PopoverApp } from '@/features/popover/PopoverApp';
import { STORAGE_KEYS } from '@/lib/storage';
import { formatError, isTauriRuntime, tauri } from '@/lib/tauri';

// Keep lazy imports against ./SettingsApp and ./WizardApp so Vite emits
// /assets/SettingsApp-*.js and /assets/WizardApp-*.js chunks.
const SettingsApp = lazy(() => import('./SettingsApp'));
const WizardApp = lazy(() => import('./WizardApp'));

type WindowKind = 'popover' | 'settings' | 'wizard';

function resolveWindowKind(): { label: string; kind: WindowKind } {
  if (isTauriRuntime()) {
    try {
      const label = getCurrentWindow().label;
      if (label === 'settings') return { label, kind: 'settings' };
      return { label, kind: 'popover' };
    } catch {
      return { label: 'main', kind: 'popover' };
    }
  }
  const params = new URLSearchParams(window.location.search);
  const requested = params.get('window');
  if (requested === 'popover') return { label: 'main', kind: 'popover' };
  if (requested === 'wizard') return { label: 'settings', kind: 'wizard' };
  return { label: 'settings', kind: 'settings' };
}

function WindowFallback() {
  return (
    <div className="grid h-screen w-screen place-items-center bg-background text-muted-foreground">
      <Spinner size="md" />
    </div>
  );
}

function RootRouter({ kind, windowLabel }: { kind: WindowKind; windowLabel: string }) {
  const { environment } = useStatus();
  const [wizardOpen, setWizardOpen] = useState<boolean>(() => {
    if (kind === 'wizard') return true;
    if (kind !== 'settings') return false;
    if (!isTauriRuntime()) return false;
    return localStorage.getItem(STORAGE_KEYS.wizardDismissed) !== 'true';
  });

  useEffect(() => {
    if (environment?.platform) {
      document.documentElement.dataset.platform = environment.platform;
    }
  }, [environment?.platform]);

  useEffect(() => {
    const winType = kind === 'popover' ? 'popover' : 'settings';
    document.documentElement.dataset.window = winType;
    document.body.dataset.window = winType;
  }, [kind]);

  // Signal Rust once the WebView React tree has painted so initial window reveal
  // never flashes black/unthemed frames on macOS 27 / WebKit 623 (#2030).
  // When the window starts hidden (`visibilityState === 'hidden'`), WKWebView may
  // suspend `requestAnimationFrame`, so also fire a short timer fallback.
  useEffect(() => {
    let sent = false;
    const notify = () => {
      if (sent) return;
      sent = true;
      void tauri.frontendReady(windowLabel).catch(() => {});
    };
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(notify);
    });
    const timer = window.setTimeout(notify, document.visibilityState === 'hidden' ? 50 : 250);
    return () => {
      window.clearTimeout(timer);
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [windowLabel]);

  if (kind === 'popover') {
    return <PopoverApp />;
  }

  return (
    <Suspense fallback={<WindowFallback />}>
      {wizardOpen ? (
        <WizardApp
          onDismiss={() => {
            try {
              localStorage.setItem(STORAGE_KEYS.wizardDismissed, 'true');
            } catch {
              /* ignore */
            }
            setWizardOpen(false);
          }}
        />
      ) : (
        <SettingsApp onResetWizard={() => setWizardOpen(true)} />
      )}
    </Suspense>
  );
}

function AppShell() {
  const [{ label, kind }] = useState(resolveWindowKind);
  const resolvedTheme = useResolvedAppearanceMode();

  useEffect(() => {
    const onError = (event: ErrorEvent) => {
      const msg = event.error ? formatError(event.error) : event.message;
      void tauri.reportFrontendError(label, `window.error: ${msg}`).catch(() => {});
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      void tauri
        .reportFrontendError(label, `unhandledrejection: ${formatError(event.reason)}`)
        .catch(() => {});
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, [label]);

  return (
    <RootErrorBoundary windowLabel={label}>
      <StatusProvider>
        <RootRouter kind={kind} windowLabel={label} />
        <Toaster
          theme={resolvedTheme}
          position="bottom-right"
          richColors
          closeButton
          toastOptions={{
            className: 'text-xs',
          }}
        />
      </StatusProvider>
    </RootErrorBoundary>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <AppShell />
    </React.StrictMode>,
  );
}
