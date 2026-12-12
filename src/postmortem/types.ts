// Post-mortem model. Mirrors migrations/0003_postmortems.sql. See ROADMAP.md.

export const POSTMORTEM_STATUSES = ["draft", "published"] as const;
export type PostmortemStatus = (typeof POSTMORTEM_STATUSES)[number];

export interface ActionItem {
  id: string;
  postmortem_id: string;
  description: string;
  owner: string | null;
  done: boolean;
  created_at: string;
  jira_key: string | null;
  owner_slack_id?: string | null;
  due_at?: string | null;
  /** "ai" while it is the model's untouched suggestion (#436); null once a person wrote or reworded it. */
  source?: string | null;
}

export interface Postmortem {
  id: string;
  incident_id: string;
  status: PostmortemStatus;
  summary: string;
  impact: string;
  root_cause: string;
  contributing_factors: string;
  created_at: string;
  updated_at: string;
  published_at: string | null;
}

export interface PostmortemWithItems extends Postmortem {
  action_items: ActionItem[];
}

/** The editable fields a human (or the auto-draft) can set. */
export interface PostmortemDraft {
  summary: string;
  impact: string;
  root_cause: string;
  contributing_factors: string;
  action_items: ActionItemInput[];
}

/**
 * An action item in a saved draft: a bare description (the auto-draft), or
 * `{id, description}` from an editor, so a reworded item keeps its identity
 * and with it its owner, due date, done state, Jira key and nudge history.
 * `source: "ai"` marks a model suggestion (#436); only the server sets it.
 */
export type ActionItemInput = string | { id?: string; description: string; source?: "ai" };
