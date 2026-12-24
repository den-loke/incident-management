import * as React from "react";
import { Info } from "lucide-react";
import { cn } from "@/lib/utils";
import { UpdatedAgo } from "@/lib/live";

/**
 * Page title + one line on what the page is for. Every page starts with this,
 * so nobody has to guess what they're looking at.
 */
export function PageHeader({
  title,
  description,
  actions,
  live,
}: {
  title: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  /** Show "Updated 12s ago" for pages that refresh themselves. */
  live?: boolean;
}) {
  return (
    <div className="mb-8 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0 max-w-2xl">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {description ? <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{description}</p> : null}
      </div>
      {actions || live ? (
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-3">
          {live ? <UpdatedAgo /> : null}
          {actions}
        </div>
      ) : null}
    </div>
  );
}

/** A titled block within a page, with an optional explanation and action. */
export function Section({
  title,
  description,
  action,
  className,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={cn("mb-10", className)}>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 max-w-2xl">
          <h2 className="text-base font-semibold tracking-tight">{title}</h2>
          {description ? <p className="mt-0.5 text-sm text-muted-foreground">{description}</p> : null}
        </div>
        {action ? <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

/**
 * What to show when a list is empty: say what would be here, and exactly how
 * to get something here.
 */
export function EmptyState({
  title,
  children,
  action,
  className,
}: {
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("px-5 py-8 text-center", className)}>
      <p className="text-sm font-medium">{title}</p>
      {children ? <div className="mx-auto mt-1.5 max-w-md text-sm text-muted-foreground">{children}</div> : null}
      {action ? <div className="mt-4 flex justify-center gap-2">{action}</div> : null}
    </div>
  );
}

/** A short inline explanation (how something works, where a value comes from). */
export function Hint({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("flex gap-2.5 rounded-md bg-muted/60 px-3.5 py-3 text-sm text-muted-foreground", className)}>
      <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <div className="min-w-0 leading-relaxed">{children}</div>
    </div>
  );
}

/** A labelled form field with optional help text under it. */
export function Field({
  label,
  hint,
  className,
  children,
}: {
  label: string;
  hint?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <label className={cn("block space-y-1.5", className)}>
      <span className="text-sm font-medium">{label}</span>
      {children}
      {hint ? <span className="block text-xs text-muted-foreground">{hint}</span> : null}
    </label>
  );
}
