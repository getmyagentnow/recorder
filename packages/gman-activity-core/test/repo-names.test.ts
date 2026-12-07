import { describe, expect, it } from "vitest";
import { agentActivitySchema, withoutPlainRepoNames } from "../src";
import { hasPlainRepoNames } from "../src/repo-names";
import { normalizeFullSession as normalizeFullSessionFixture } from "./helpers";

const ID = "0123456789abcdef0123456789abcdef";
const BID = "fedcba9876543210fedcba9876543210";

describe("session.repo", () => {
  const base = normalizeFullSessionFixture().activities.find((a) => a.activity_type === "session.start")!;
  const withRepo = { ...base, session: { ...base.session!, repo: { id: ID, branch_id: BID, name: "github.com/acme/api", branch: "feat/billing" } } };

  it("validates against the schema", () => {
    expect(() => agentActivitySchema.parse(withRepo)).not.toThrow();
    expect(() => agentActivitySchema.parse({ ...withRepo, session: { ...withRepo.session, repo: { id: ID } } })).not.toThrow();
  });

  it("rejects ids that aren't 32 lowercase hex and unknown keys", () => {
    for (const repo of [{ id: "short" }, { id: ID.toUpperCase() }, { id: ID, branch_id: "x" }, { id: ID, url: "https://x" }, { id: ID, name: "x".repeat(129) }]) {
      expect(() => agentActivitySchema.parse({ ...withRepo, session: { ...withRepo.session, repo } })).toThrow();
    }
  });

  it("withoutPlainRepoNames keeps the ids, drops the names, and leaves the input alone", () => {
    const out = withoutPlainRepoNames(withRepo);
    expect(out.session!.repo).toEqual({ id: ID, branch_id: BID });
    expect(withRepo.session.repo.name).toBe("github.com/acme/api");
    expect(JSON.stringify(out)).not.toContain("acme");
    expect(JSON.stringify(out)).not.toContain("billing");
    expect(hasPlainRepoNames(out)).toBe(false);
    expect(hasPlainRepoNames(withRepo)).toBe(true);
  });

  it("returns records without names unchanged", () => {
    expect(withoutPlainRepoNames(base)).toBe(base);
    const hashed = { ...withRepo, session: { ...withRepo.session, repo: { id: ID } } };
    expect(withoutPlainRepoNames(hashed)).toBe(hashed);
    for (const v of [null, undefined, 3, "x", {}]) expect(withoutPlainRepoNames(v)).toBe(v);
  });
});
