import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import * as api from "@/lib/api";
import type { PostIncidentFlow } from "@/lib/api";
import { useLive } from "@/lib/live";
import { startLoad } from "@/lib/load";

function mark(state: api.ChecklistState): string {
  return state === "done" ? "✓" : state === "blocked" ? "✕" : "○";
}

export function PostIncidentFlowSection({
  incidentId,
  refreshKey,
}: {
  incidentId: string;
  /** Changes when something on the page may have moved a step on. */
  refreshKey: number;
}) {
  const { tick } = useLive();
  const [flow, setFlow] = useState<PostIncidentFlow | null>(null);

  useEffect(() => setFlow(null), [incidentId]);
  // A failed reload keeps the checklist that is showing; the next refresh tries again.
  useEffect(
    () => startLoad(() => api.getPostIncidentFlow(incidentId), setFlow, () => {}),
    [incidentId, refreshKey, tick],
  );

  if (!flow) return null;

  return (
    <div className="mb-3">
      <div className="mb-1 flex items-center gap-2">
        <h4 className="text-xs text-muted-foreground">Post-incident flow</h4>
        <Badge variant="outline">{flow.complete ? "Complete" : "In progress"}</Badge>
      </div>
      <ul className="space-y-1 text-sm">
        {flow.items.map((c) => (
          <li key={c.key} className="flex items-start gap-2">
            <span
              className={
                c.state === "done"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }
              aria-hidden
            >
              {mark(c.state)}
            </span>
            <span className={c.state === "done" ? "" : "text-muted-foreground"}>
              {c.label}
              <span className="ml-1 text-xs opacity-70">— {c.detail}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
