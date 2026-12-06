// Review non-blocking #6: two overlapping subagents must not be merged by
// ordering. Lifecycle (hook) and summary (OTel) stay separate activities.
import { describe, expect, it } from "vitest";
import { normalize, type SourceRecord } from "../src";

const S = "11111111-1111-4111-9111-111111111111";

function hook(eventName: string, payload: Record<string, unknown>, idx: number): SourceRecord {
  return {
    kind: "hook",
    event_name: eventName,
    payload: { session_id: S, hook_event_name: eventName, ...payload },
    received_at_ms: 1770000000000 + idx,
    capture_id: "hooks",
    record_index: idx,
  };
}

function summary(attrs: Record<string, unknown>, idx: number): SourceRecord {
  return {
    kind: "otel-log",
    event_name: "subagent_completed",
    attrs: { "session.id": S, "event.name": "subagent_completed", ...attrs },
    time_unix_nano: String(1770000001000000000 + idx),
    capture_id: "otel",
    record_index: idx,
  };
}

describe("overlapping subagents", () => {
  it("emits separate lifecycle and summary activities, never a merged record", () => {
    const s = normalize([
      hook("SubagentStart", { agent_id: "agentA", agent_type: "Explore" }, 0),
      hook("SubagentStart", { agent_id: "agentB", agent_type: "Explore" }, 1),
      hook("SubagentStop", { agent_id: "agentB", agent_type: "Explore" }, 2),
      hook("SubagentStop", { agent_id: "agentA", agent_type: "Explore" }, 3),
      summary({ agent_type: "Explore", total_tokens: "100", total_tool_uses: "2", duration_ms: "500" }, 0),
      summary({ agent_type: "Explore", total_tokens: "200", total_tool_uses: "3", duration_ms: "700" }, 1),
    ]);
    const lifecycle = s.activities.filter((a) => a.activity_type === "subagent.lifecycle");
    const summaries = s.activities.filter((a) => a.activity_type === "subagent.summary");
    expect(lifecycle).toHaveLength(4);
    expect(summaries).toHaveLength(2);
    // Summaries must not have acquired an agent_id (no ordering-based attribution)
    for (const sm of summaries) {
      expect(sm.subagent?.agent_id).toBeUndefined();
      expect(sm.correlation.agent_id).toBeUndefined();
    }
    // Lifecycle events keep their explicit ids
    const ids = new Set(lifecycle.map((a) => a.subagent?.agent_id));
    expect(ids).toEqual(new Set(["agentA", "agentB"]));
  });
});
