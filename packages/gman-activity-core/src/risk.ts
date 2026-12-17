// Actions worth a look before merging. Flags are worked out on the recording
// machine (see normalize/risk-flags.ts) and travel beside the record, not in it;
// the delivery worker adds them only to what it writes to the local session files.

import type { AgentActivityV1 } from "./schema/activity";

/** In the order a reader should see them. */
export const RISK_FLAGS = [
  "drops_data",
  "deletes_files",
  "force_push",
  "discards_git_work",
  "writes_outside_repo",
  "edits_secrets",
  "edits_ci",
  "edits_auth",
] as const;
export type RiskFlag = (typeof RISK_FLAGS)[number];

const TEXT: Record<RiskFlag, string> = {
  drops_data: "drop or wipe database data",
  deletes_files: "recursive delete",
  force_push: "force push",
  discards_git_work: "discard git changes",
  writes_outside_repo: "write outside the repo",
  edits_secrets: "edit a secrets file",
  edits_ci: "edit CI config",
  edits_auth: "edit auth code",
};

export const riskText = (f: RiskFlag): string => TEXT[f];

/** The flags on a record, ignoring anything this version doesn't know. */
export function riskFlagsOf(v: unknown): RiskFlag[] {
  return Array.isArray(v) ? RISK_FLAGS.filter((f) => v.includes(f)) : [];
}

/** A copy of a tool call with its flags, for the local session file. */
export function withRiskFlags(activity: unknown, flags: readonly RiskFlag[] | undefined): unknown {
  const a = activity as AgentActivityV1 | null | undefined;
  return flags?.length && a?.tool ? { ...a, tool: { ...a.tool, flags: [...flags] } } : activity;
}
