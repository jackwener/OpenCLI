import * as React from 'react';
import { Select as BaseSelect } from '@base-ui/react/select';
import { Check, ChevronDown } from 'lucide-react';
import { cn } from '@/lib/cn';

export const Select = BaseSelect.Root;
export const SelectValue = BaseSelect.Value;

export function SelectTrigger({
  className,
  children,
  ...props
}: BaseSelect.Trigger.Props) {
  return (
    <BaseSelect.Trigger
      className={cn(
        'inline-flex h-8.5 min-w-[156px] items-center justify-between gap-2 rounded-lg border border-input bg-background/75 px-3 text-[13px] text-foreground shadow-[0_1px_1px_rgb(0_0_0/0.03)] transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 cursor-pointer',
        className,
      )}
      {...props}
    >
      <span className="truncate text-left">{children}</span>
      <BaseSelect.Icon className="text-muted-foreground shrink-0">
        <ChevronDown className="size-3.5" />
      </BaseSelect.Icon>
    </BaseSelect.Trigger>
  );
}

export function SelectContent({
  className,
  children,
  sideOffset = 6,
  ...props
}: BaseSelect.Popup.Props & { sideOffset?: number }) {
  return (
    <BaseSelect.Portal>
      <BaseSelect.Positioner
        sideOffset={sideOffset}
        alignItemWithTrigger={false}
        className="z-50 outline-none"
      >
        <BaseSelect.Popup
          className={cn(
            'min-w-[var(--anchor-width)] max-h-72 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-[0_10px_30px_-8px_rgb(0_0_0/0.24)] outline-none transition-all duration-120 data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.97] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.97]',
            className,
          )}
          {...props}
        >
          <BaseSelect.List className="flex flex-col gap-0.5">{children}</BaseSelect.List>
        </BaseSelect.Popup>
      </BaseSelect.Positioner>
    </BaseSelect.Portal>
  );
}

export function SelectItem({
  className,
  children,
  ...props
}: BaseSelect.Item.Props & { children: React.ReactNode }) {
  return (
    <BaseSelect.Item
      className={cn(
        'relative flex w-full cursor-pointer select-none items-center gap-2 rounded-md py-1.5 pl-7 pr-2.5 text-[13px] outline-none transition-colors data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-45',
        className,
      )}
      {...props}
    >
      <BaseSelect.ItemIndicator className="absolute left-2 inline-flex items-center justify-center text-primary">
        <Check className="size-3.5 stroke-[2.5]" />
      </BaseSelect.ItemIndicator>
      <BaseSelect.ItemText className="truncate">{children}</BaseSelect.ItemText>
    </BaseSelect.Item>
  );
}
