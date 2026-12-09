import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import { cn } from '@/lib/cn';

export const Tabs = BaseTabs.Root;
export const TabsContent = BaseTabs.Panel;

export function TabsList({ className, ...props }: BaseTabs.List.Props) {
  return (
    <BaseTabs.List
      className={cn(
        'inline-flex h-8.5 items-center gap-0.5 rounded-lg border border-border/80 bg-muted/70 p-0.5 text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}

export function TabsTrigger({ className, ...props }: BaseTabs.Tab.Props) {
  return (
    <BaseTabs.Tab
      className={cn(
        'inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-all cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 hover:text-foreground data-[active]:bg-card data-[active]:text-foreground data-[active]:shadow-[0_1px_2px_rgb(0_0_0/0.08)] data-[disabled]:pointer-events-none data-[disabled]:opacity-45',
        className,
      )}
      {...props}
    />
  );
}
