import { useState } from "react";
import { PostIncidentFlowSection } from "@/components/PostIncidentFlowSection";
import { PostmortemSection } from "@/components/PostmortemSection";
import type { IncidentUpdate } from "@/types";

/**
 * The post-incident checklist and the post-mortem it describes. They load
 * separately, so each post-mortem action here reloads the checklist too (#777).
 */
export function PostIncidentSection({ incidentId, timeline }: { incidentId: string; timeline?: IncidentUpdate[] }) {
  const [actions, setActions] = useState(0);
  return (
    <>
      <PostIncidentFlowSection incidentId={incidentId} refreshKey={actions} />
      <PostmortemSection incidentId={incidentId} timeline={timeline} onAction={() => setActions((n) => n + 1)} />
    </>
  );
}
