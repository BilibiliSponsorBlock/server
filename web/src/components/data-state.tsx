import { AlertCircle, RefreshCw, Inbox } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
export function DataError({ message, onRetry, className }: { message: string; onRetry: () => void; className?: string }) {
  return <div role="alert" className={cn("flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4 text-sm", className)}><span className="flex items-center gap-2 text-muted-foreground"><AlertCircle className="size-4 shrink-0" />{message}</span><Button size="sm" variant="outline" onClick={onRetry}><RefreshCw />重试</Button></div>;
}
export function EmptyState({ title = "还没有数据", description = "每一份贡献，都会让这里更丰富。" }: { title?: string; description?: string }) {
  return <div className="flex min-h-52 flex-col items-center justify-center gap-3 px-6 py-12 text-center"><span className="rounded-2xl bg-muted p-4 text-muted-foreground"><Inbox className="size-6" /></span><p className="font-medium">{title}</p><p className="max-w-sm text-sm leading-relaxed text-muted-foreground">{description}</p></div>;
}
