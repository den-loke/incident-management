import { OnCallSection } from "@/components/OnCallSection";
import { FollowUpsSection } from "@/components/FollowUpsSection";
import { InsightsSection } from "@/components/InsightsSection";
import { ReportPanel } from "@/components/ReportPanel";
import { TeamsSection } from "@/components/TeamsSection";
import { MaintenanceSection } from "@/components/MaintenanceSection";
import { AuditSection } from "@/components/AuditSection";
import { DecisionGuideSection } from "@/components/DecisionGuideSection";
import { McpAgentSettings } from "@/components/McpAgentSettings";
import type { StatusResponse } from "@/types";
import { PageHeader } from "@/components/ui/page";

// These sections are self-fetching (own /api call), so the pages are thin.
// A leading h1 gives each page a title; the section supplies the rest.

export function OnCallPage() {
  return (
    <div>
      <PageHeader
        title="On-call"
        description="Who gets paged when an alert fires, and in what order. Engineering takes turns on a rotation you manage here."
      />
      <OnCallSection />
    </div>
  );
}

export function FollowUpsPage() {
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold tracking-tight">Follow-ups</h1>
      <FollowUpsSection />
    </div>
  );
}

export function InsightsPage() {
  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold tracking-tight">Insights</h1>
      <ReportPanel />
      <InsightsSection />
    </div>
  );
}

export function TeamsPage() {
  return (
    <div>
      <PageHeader
        title="Teams"
        description="The fixed teams the incident process uses: who can be on call and lead, who confirms fixes for customers, and who is kept informed."
      />
      <TeamsSection />
    </div>
  );
}

export function MaintenancePage({ data, onChange }: { data: StatusResponse; onChange: () => void }) {
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold tracking-tight">Maintenance</h1>
      <MaintenanceSection windows={data.maintenance} onChange={onChange} />
    </div>
  );
}

export function McpAgentsPage() {
  return <div className="space-y-4"><h1 className="text-xl font-semibold tracking-tight">MCP agents</h1><McpAgentSettings /></div>;
}

export function AuditPage({ data }: { data: StatusResponse }) {
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold tracking-tight">Audit log</h1>
      <p className="text-sm text-muted-foreground">
        Append-only record of state-changing actions — who did what, and when.
      </p>
      <AuditSection names={data.user_names} />
    </div>
  );
}

export function DecisionGuidePage() {
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold tracking-tight">Decision guide</h1>
      <p className="text-sm text-muted-foreground">
        How we classify and route incidents at LOKE — fixed criteria, not a config surface.
      </p>
      <DecisionGuideSection />
    </div>
  );
}
