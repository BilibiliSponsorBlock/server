import { useRef, type ReactNode } from "react";
import { CheckCircle2, ChevronLeft, ChevronRight, CircleAlert, Info } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Pagination, PaginationContent, PaginationItem } from "@/components/ui/pagination";
import { cn } from "@/lib/utils";

export function Feedback({ kind = "info", children }: { kind?: "error" | "success" | "info"; children: ReactNode }) {
  const Icon = kind === "error" ? CircleAlert : kind === "success" ? CheckCircle2 : Info;
  return <Alert role={kind === "error" ? "alert" : "status"} variant={kind === "error" ? "destructive" : "default"}>
    <Icon aria-hidden /><AlertDescription>{children}</AlertDescription>
  </Alert>;
}

export function Loading({ children }: { children: ReactNode }) {
  return <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
    <Spinner />{children}
  </div>;
}

const tones = {
  neutral: "bg-muted text-muted-foreground",
  good: "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  warn: "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300",
  bad: "border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-300",
};
export function StatusBadge({ tone = "neutral", children }: { tone?: keyof typeof tones; children: ReactNode }) {
  return <Badge className={cn("w-fit gap-1 px-1.5 py-0.5 whitespace-nowrap [&_svg]:size-3.5", tones[tone])}>{children}</Badge>;
}

export type Confirmation = { action: string; description: string; destructive?: boolean; confirm: () => void };

export function ConfirmDialog({ request, close }: { request: Confirmation | null; close: () => void }) {
  // A single dialog serves many rows, so Radix has no fixed trigger to restore.
  const trigger = useRef<HTMLElement | null>(null);
  return <AlertDialog open={!!request} onOpenChange={open => { if (!open) close(); }}>
    {request && <AlertDialogContent
      onOpenAutoFocus={() => { trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        trigger.current?.focus({ preventScroll: true });
      }}
    >
      <AlertDialogTitle className="text-lg font-semibold">确认{request.action}？</AlertDialogTitle>
      <AlertDialogDescription className="text-sm leading-relaxed whitespace-pre-line text-muted-foreground wrap-anywhere">{request.description}</AlertDialogDescription>
      <div className="mt-2 flex justify-end gap-2">
        <AlertDialogCancel asChild><Button variant="outline">取消</Button></AlertDialogCancel>
        <AlertDialogAction asChild><Button variant={request.destructive ? "destructive" : "default"} onClick={request.confirm}>{request.action}</Button></AlertDialogAction>
      </div>
    </AlertDialogContent>}
  </AlertDialog>;
}

export function Pager({ page, hasMore, busy, onPage, children }: {
  page: number; hasMore: boolean; busy: boolean; onPage: (page: number) => void; children: ReactNode;
}) {
  return <Pagination className="py-3">
    <PaginationContent>
      <PaginationItem><Button variant="outline" size="sm" className="gap-1 px-2" disabled={busy || page <= 1} onClick={() => onPage(page - 1)}>
        <ChevronLeft aria-hidden />上一页
      </Button></PaginationItem>
      <PaginationItem className="text-xs text-muted-foreground tabular-nums">{children}</PaginationItem>
      <PaginationItem><Button variant="outline" size="sm" className="gap-1 px-2" disabled={busy || !hasMore} onClick={() => onPage(page + 1)}>
        下一页<ChevronRight aria-hidden />
      </Button></PaginationItem>
    </PaginationContent>
  </Pagination>;
}
