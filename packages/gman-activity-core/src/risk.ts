// Actions worth a look before merging. Flags are worked out on the recording
// machine (see normalize/risk-flags.ts) and kept in its local session files; the
// delivery worker removes them from every record that goes anywhere else.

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

/** The record without `tool.flags`. Same object when there are none; never modifies its input. */
export function withoutRiskFlags<T>(activity: T): T {
  const a = activity as unknown as AgentActivityV1 | null | undefined;
  if (a?.tool?.flags === undefined) return activity;
  const { flags: _flags, ...tool } = a.tool;
  return { ...a, tool } as unknown as T;
}
