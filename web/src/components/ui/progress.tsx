import type { ComponentProps } from "react";
import * as ProgressPrimitive from "@radix-ui/react-progress";
import { cn } from "@/lib/utils";

export function Progress({ className, value, max = 100, ...props }: ComponentProps<typeof ProgressPrimitive.Root>) {
  return <ProgressPrimitive.Root data-slot="progress" value={value} max={max}
    className={cn("relative h-2 w-full overflow-hidden rounded-full bg-muted", className)} {...props}>
    <ProgressPrimitive.Indicator data-slot="progress-indicator" className="size-full bg-primary transition-transform motion-reduce:transition-none"
      style={{ transform: `translateX(-${100 - 100 * (value ?? 0) / max}%)` }} />
  </ProgressPrimitive.Root>;
}
