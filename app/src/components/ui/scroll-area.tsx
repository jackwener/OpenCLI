import * as React from 'react';
import { ScrollArea as BaseScrollArea } from '@base-ui/react/scroll-area';
import { cn } from '@/lib/cn';

export function ScrollArea({
  className,
  viewportClassName,
  children,
}: {
  className?: string;
  viewportClassName?: string;
  children: React.ReactNode;
}) {
  return (
    <BaseScrollArea.Root className={cn('relative flex flex-col overflow-hidden', className)}>
      <BaseScrollArea.Viewport
        className={cn('min-h-0 flex-1 w-full overscroll-contain', viewportClassName)}
      >
        <BaseScrollArea.Content>{children}</BaseScrollArea.Content>
      </BaseScrollArea.Viewport>
      <BaseScrollArea.Scrollbar
        orientation="vertical"
        className="pointer-events-none flex w-2 touch-none select-none p-0.5 opacity-0 transition-opacity duration-150 data-[hovering]:pointer-events-auto data-[hovering]:opacity-100 data-[scrolling]:pointer-events-auto data-[scrolling]:opacity-100"
      >
        <BaseScrollArea.Thumb className="relative flex-1 rounded-full bg-foreground/20 hover:bg-foreground/35" />
      </BaseScrollArea.Scrollbar>
    </BaseScrollArea.Root>
  );
}
