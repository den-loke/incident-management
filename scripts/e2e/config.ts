// E2E harness configuration. Everything comes from environment variables, so no
// token, secret or workspace id is ever committed (the repo is public).
import { readFileSync } from "node:fs";

export const PERSONAS = ["manager", "engineer", "support"] as const;
export type Persona = (typeof PERSONAS)[number];

export interface E2EConfig {
  baseUrl: string;
  /** Channel the bot is in, where scenarios declare incidents. */
  channelId: string;
  personaTokens: Record<Persona, string>;
  botToken: string;
  signingSecret: string;
  practiceToken: string;
  alertSecret: string | null;
  reportDir: string;
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`E2E config: ${name} is not set`);
  return v;
}

/** Read a secret from NAME, or from the file named by NAME_FILE. */
function secret(name: string): string {
  if (process.env[name]) return process.env[name] as string;
  const file = process.env[`${name}_FILE`];
  if (file) return readFileSync(file, "utf8").trim();
  throw new Error(`E2E config: set ${name} or ${name}_FILE`);
}

export function loadConfig(): E2EConfig {
  return {
    baseUrl: (process.env.E2E_BASE_URL ?? "https://incident-management-test.lokeglobal.workers.dev").replace(/\/$/, ""),
    channelId: need("E2E_CHANNEL_ID"),
    personaTokens: {
      manager: need("SLACK_PERSONA_MANAGER_TOKEN"),
      engineer: need("SLACK_PERSONA_ENGINEER_TOKEN"),
      support: need("SLACK_PERSONA_SUPPORT_TOKEN"),
    },
    botToken: need("SLACK_APP_BOT_TOKEN"),
    signingSecret: need("SLACK_SIGNING_SECRET"),
    practiceToken: secret("PRACTICE_API_TOKEN"),
    alertSecret: process.env.ONCALL_ALERT_SECRET ?? null,
    reportDir: process.env.E2E_REPORT_DIR ?? "test-artifacts/e2e",
  };
}
