import { declareIncident as declare, type DeclareResult } from "../src/incidents/commands";

/**
 * declareIncident for tests where Slack works: fails if the incident has no
 * channel (#685), so callers can use channelId without checking for null.
 */
export async function declareIncident(...args: Parameters<typeof declare>): Promise<DeclareResult & { channelId: string }> {
  const r = await declare(...args);
  if (!r.channelId) throw new Error(`${r.incidentId} was declared without a channel`);
  return { ...r, channelId: r.channelId };
}
