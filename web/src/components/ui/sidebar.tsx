import type { ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

// Keep the same links visible as a horizontal menu on narrow screens.
export function Sidebar({ className, ...props }: ComponentProps<"aside">) {
  return <aside data-slot="sidebar" className={cn(
    "grid grid-cols-[1fr_auto] items-center gap-3 border-b bg-card p-3 lg:sticky lg:top-0 lg:flex lg:h-dvh lg:flex-col lg:items-stretch lg:gap-5 lg:border-r lg:border-b-0 lg:p-4", className,
  )} {...props} />;
}

export function SidebarMenu({ className, ...props }: ComponentProps<"ul">) {
  return <ul data-slot="sidebar-menu" className={cn("flex gap-1 lg:flex-col", className)} {...props} />;
}

export function SidebarMenuItem({ className, ...props }: ComponentProps<"li">) {
  return <li data-slot="sidebar-menu-item" className={cn("min-w-0 flex-1 lg:flex-none", className)} {...props} />;
}

export function SidebarMenuButton({ isActive = false, className, ...props }: ComponentProps<typeof Button> & { isActive?: boolean }) {
  return <Button data-slot="sidebar-menu-button" data-active={isActive} aria-current={isActive ? "page" : undefined}
    variant={isActive ? "secondary" : "ghost"} className={cn(
      "h-auto w-full flex-col gap-1 px-1 text-xs lg:h-10 lg:flex-row lg:justify-start lg:gap-3 lg:px-3 lg:text-sm", className,
    )} {...props} />;
}
