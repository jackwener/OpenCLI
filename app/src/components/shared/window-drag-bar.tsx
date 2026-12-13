import { getCurrentWindow } from '@tauri-apps/api/window';
import { cn } from '@/lib/cn';
import { isTauriRuntime } from '@/lib/tauri';

export function WindowDragBar({
  inFlow = false,
  className,
}: {
  inFlow?: boolean;
  className?: string;
}) {
  return (
    <div
      data-tauri-drag-region
      onMouseDown={(event) => {
        // Only start dragging on primary single-click so macOS double-click-to-zoom works.
        if (event.button !== 0 || event.detail !== 1 || !isTauriRuntime()) return;
        void getCurrentWindow().startDragging().catch(() => {});
      }}
      className={cn(
        'oc-window-drag-bar h-9 select-none',
        inFlow ? 'w-full shrink-0' : 'fixed inset-x-0 top-0 z-40',
        className,
      )}
      aria-hidden="true"
    />
  );
}
