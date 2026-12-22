import { OnCallSection } from "@/components/OnCallSection";
import { FollowUpsSection } from "@/components/FollowUpsSection";
import { InsightsSection } from "@/components/InsightsSection";
import { useState } from "react";
import { ReportPanel, PERIODS } from "@/components/ReportPanel";
import { Select } from "@/components/ui/form";
import { buttonVariants } from "@/components/ui/button";
import { reportCsvUrl } from "@/lib/api";
import { TeamsSection } from "@/components/TeamsSection";
import { MaintenanceSection } from "@/components/MaintenanceSection";
import { AuditSection } from "@/components/AuditSection";
import { DecisionGuideSection } from "@/components/DecisionGuideSection";
import { McpAgentSettings } from "@/components/McpAgentSettings";
import { SeverityDefinitionsSection } from "@/components/SeverityDefinitionsSection";
import { PickListsSection } from "@/components/PickListsSection";
import { FeatureRequestsSection } from "@/components/FeatureRequestsSection";
import type { StatusResponse } from "@/types";
import { PageHeader } from "@/components/ui/page";

// These sections are self-fetching (own /api call), so the pages are thin.
// A leading h1 gives each page a title; the section supplies the rest.

export function OnCallPage() {
  return (
    <div>
      <PageHeader
        title="On-call"
        live
        description="Who gets paged when an alert fires, and in what order. Engineering takes turns on a rotation you manage here."
      />
      <OnCallSection />
    </div>
  );
}

export function FollowUpsPage() {
  return (
    <div>
      <PageHeader
        title="Follow-ups"
        description="What we said we’d fix after each incident, and the history of past incidents."
      />
      <FollowUpsSection />
    </div>
  );
}

export function InsightsPage() {
  // One period for the whole page: the headline numbers and the trends read the same window.
  const [period, setPeriod] = useState("30d");
  return (
    <div>
      <PageHeader
        title="Insights"
        description="How many incidents we’ve had and how quickly we handled them."
        actions={
          <>
            <Select className="h-8 w-auto" value={period} onChange={(e) => setPeriod(e.target.value)} aria-label="Period">
              {PERIODS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </Select>
            <a className={buttonVariants({ variant: "outline", size: "sm" })} href={reportCsvUrl(period)}>
              Export CSV
            </a>
          </>
        }
      />
      <ReportPanel period={period} />
      <InsightsSection period={period} />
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
    <div>
      <PageHeader
        title="Maintenance"
        description="Planned work, scheduled ahead so people know it’s not an incident."
      />
      <MaintenanceSection windows={data.maintenance} components={data.components} onChange={onChange} />
    </div>
  );
}

export function McpAgentsPage() {
  return (
    <div>
      <PageHeader
        title="MCP agents"
        description="Tokens that let AI agents (Claude, scripts, bots) read incidents and act on them through the MCP connector at /mcp."
      />
      <McpAgentSettings />
    </div>
  );
}

export function SeverityDefinitionsPage() {
  return (
    <div>
      <PageHeader
        title="Severity definitions"
        description="What each severity means for this team, so everyone picks the same one. Optional: the defaults work as they are."
      />
      <SeverityDefinitionsSection />
    </div>
  );
}

export function RegionsComponentsPage() {
  return (
    <div>
      <PageHeader
        title="Regions and components"
        description="What people can pick as affected regions and status-page components. Optional: the defaults work as they are."
      />
      <PickListsSection />
    </div>
  );
}

export function AuditPage({ data }: { data: StatusResponse }) {
  return (
    <div>
      <PageHeader
        title="Audit log"
        description="Every change anyone made, in Slack or here, with who did it and when. Entries can’t be edited or deleted."
      />
      <AuditSection names={data.user_names} />
    </div>
  );
}

export function DecisionGuidePage() {
  return (
    <div>
      <PageHeader
        title="Decision guide"
        description="Not sure if something is an incident, or how serious? Follow this. It’s the same fixed criteria the Slack flow uses."
      />
      <DecisionGuideSection />
    </div>
  );
}

export function FeatureRequestsPage() {
  return (
    <div>
      <PageHeader
        title="Feature requests"
        description="Ideas and improvements for this incident tool. See what others have asked for, upvote what you want, and add your own."
      />
      <FeatureRequestsSection />
    </div>
  );
}
