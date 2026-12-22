import * as React from "react";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

/**
 * One row of a list (incidents, follow-ups, alerts, rotation, shifts).
 *
 * Desktop: title + meta on the left, badges/actions on the right.
 * Below `sm` it stacks so the title never loses to the badges: title on its
 * own line (wraps in full), meta under it, then badges/actions (#210).
 */
export function ListRow({
  title,
  titleExtra,
  meta,
  aside,
  to,
  leading,
  className,
  children,
}: {
  /** Main text. Wraps in full on phones, truncates to one line from `sm` up. */
  title: React.ReactNode;
  /** Small inline badges kept next to the title (e.g. "Paused", "Override"). */
  titleExtra?: React.ReactNode;
  /** Secondary line under the title. */
  meta?: React.ReactNode;
  /** Badges and buttons: right-hand side on desktop, own line on phones. */
  aside?: React.ReactNode;
  /** Makes the whole row a link. */
  to?: string;
  /** Something before the text, e.g. a rotation position number. */
  leading?: React.ReactNode;
  className?: string;
  /** Extra content under the row (e.g. an alert's escalation trail). */
  children?: React.ReactNode;
}) {
  const body = (
    <>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {leading ? <div className="shrink-0">{leading}</div> : null}
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span
                data-list-row-title
                className="min-w-0 break-words text-sm font-medium [overflow-wrap:anywhere] sm:line-clamp-1"
              >
                {title}
              </span>
              {titleExtra}
            </div>
            {meta ? <div className="mt-0.5 break-words text-xs text-muted-foreground">{meta}</div> : null}
          </div>
        </div>
        {aside ? <div className="flex flex-wrap items-center gap-2 sm:shrink-0 sm:flex-nowrap">{aside}</div> : null}
      </div>
      {children}
    </>
  );
  const cls = cn("block px-5 py-3.5", to && "transition-colors hover:bg-muted/50", className);
  return to ? (
    <Link to={to} className={cls}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}
