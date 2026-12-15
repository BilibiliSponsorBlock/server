import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function ItemGroup({ className, ...props }: ComponentProps<"ul">) {
  return <ul data-slot="item-group" className={cn("flex flex-col divide-y", className)} {...props} />;
}

export function Item({ className, ...props }: ComponentProps<"li">) {
  return <li data-slot="item" className={cn("flex items-center gap-4 p-4 text-sm", className)} {...props} />;
}

export function ItemContent({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="item-content" className={cn("flex min-w-0 flex-col gap-1 wrap-anywhere", className)} {...props} />;
}

export function ItemActions({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="item-actions" className={cn("flex flex-wrap items-center gap-2", className)} {...props} />;
}
