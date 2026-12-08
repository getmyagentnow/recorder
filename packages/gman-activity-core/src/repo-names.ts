// Plain repository and branch names stay on the recording machine unless the
// user opts in. The delivery worker applies this to every record it hands a sink
// that is not local, so a new sink gets the hashed form by default.

import type { AgentActivityV1 } from "./schema/activity";

/** True when the record carries a plain repository or branch name. */
export function hasPlainRepoNames(activity: unknown): boolean {
  const repo = (activity as AgentActivityV1 | null)?.session?.repo;
  return !!repo && (repo.name !== undefined || repo.branch !== undefined);
}

/**
 * The record with `session.repo.name` and `session.repo.branch` removed; the
 * keyed ids stay. Returns the same object when there is nothing to remove, and
 * never modifies its input (the outbox keeps the full record for local sinks).
 */
export function withoutPlainRepoNames<T>(activity: T): T {
  if (!hasPlainRepoNames(activity)) return activity;
  const a = activity as unknown as AgentActivityV1;
  const { name: _name, branch: _branch, ...ids } = a.session!.repo!;
  return { ...a, session: { ...a.session!, repo: ids } } as unknown as T;
}
