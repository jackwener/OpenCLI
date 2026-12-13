import { getCurrentWindow } from '@tauri-apps/api/window';
import { isTauriRuntime } from '@/lib/tauri';

export function WindowDragBar({ className = 'h-9' }: { className?: string }) {
  return (
    <div
      data-tauri-drag-region
      onMouseDown={(e) => {
        if (e.buttons !== 1 || !isTauriRuntime()) return;
        void getCurrentWindow().startDragging().catch(() => {});
      }}
      className={`fixed inset-x-0 top-0 z-40 select-none ${className}`}
      aria-hidden="true"
    />
  );
}
