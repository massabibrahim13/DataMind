import { cn } from 'cn';
import { ChevronDown } from 'lucide-react';
import type * as React from 'react';

export function Select({ className, children, ...props }: React.ComponentProps<'select'>) {
  return (
    <div className="relative inline-flex w-full items-center">
      <select
        data-slot="select"
        className={cn(
          'h-8 w-full appearance-none rounded-lg border border-input bg-background pr-7 pl-2.5 text-sm text-foreground transition-colors focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-1 disabled:cursor-not-allowed disabled:opacity-50',
          className,
        )}
        {...props}
      >
        {children}
      </select>
      <ChevronDown aria-hidden className="pointer-events-none absolute right-2 size-3.5 text-muted-foreground" />
    </div>
  );
}
