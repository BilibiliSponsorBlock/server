import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function Alert({ className, variant = "default", ...props }: ComponentProps<"div"> & { variant?: "default" | "destructive" }) {
  return <div data-slot="alert" role="alert" className={cn(
    "flex w-full items-start gap-3 rounded-xl border bg-card px-4 py-3 text-sm text-card-foreground [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0",
    variant === "destructive" && "border-destructive/25 bg-destructive/5 text-destructive", className,
  )} {...props} />;
}

export function AlertDescription({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="alert-description" className={cn("min-w-0 flex-1 text-sm leading-relaxed wrap-anywhere", className)} {...props} />;
}
