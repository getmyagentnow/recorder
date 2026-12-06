// Acceptance test over one captured Claude Code OTel session, sanitized (see
// fixtures/otlp-session/PROVENANCE.json): 167 admitted OTLP-log records, request_id 19/19
// matched. Before disposition classification this session produced 68 activities including 20
// false capture gaps (19 + 1), with 83 hook meta records; the corrected output is derived here
// from the fixture, not assumed.
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { describe, expect, it } from "vitest";
import { ingestCapture, normalizeAll } from "../src";

const FIXTURE = path.join(__dirname, "fixtures", "otlp-session", "otlp-logs.json");
const PROVENANCE = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "otlp-session", "PROVENANCE.json"), "utf8"));

function normalizeFixture() {
  const raw = fs.readFileSync(FIXTURE, "utf8");
  const records = ingestCapture(raw, { capture_id: "otlp-session-logs", source_kind: "otlp-logs" });
  return { records, batch: normalizeAll(records) };
}

describe("captured OTLP session: the 20 false capture gaps are eliminated by disposition classification", () => {
  it("names its exact admitted source boundary (fixture-scoped)", () => {
    expect(PROVENANCE.admitted_record_total).toBe(167);
    const { records } = normalizeFixture();
    expect(records.length).toBe(167); // the exact admitted boundary this test asserts against
  });

  it("classifies every admitted record into exactly one disposition; conservation holds", () => {
    const { batch } = normalizeFixture();
    expect(batch.sessions.length).toBe(1);
    const d = batch.sessions[0].report.dispositions;
    // 19 assistant_response → auxiliary_joined; 1 mcp → operational; 83 hook meta → meta_ignored;
    // mapped = 2 user_prompt + 26 api_request + 18 tool_decision + 18 tool_result.
    expect(d).toEqual({ mapped: 64, auxiliary_joined: 19, operational: 1, meta_ignored: 83, unsupported: 0, malformed: 0 });
    const sum = d.mapped + d.auxiliary_joined + d.operational + d.meta_ignored + d.unsupported + d.malformed;
    expect(batch.sessions[0].report.records_received).toBe(167);
    expect(sum).toBe(167); // conservation over admitted received records
  });

  it("source-accounting and activity-output are independent measures", () => {
    const { batch } = normalizeFixture();
    const r = batch.sessions[0].report;
    // 19 auxiliary + 1 operational + 83 meta produce no activity; activities_out is derived, not
    // equal to records_received and not the pre-correction 68.
    expect(r.activities_out).toBe(46);
    expect(r.activities_out).not.toBe(r.records_received);
    expect(r.activities_out).not.toBe(68); // the pre-correction count that included the 20 false gaps
  });

  it("produces zero false capture.gap for the auxiliary/operational/meta records", () => {
    const { batch } = normalizeFixture();
    const acts = batch.sessions[0].activities;
    expect(acts.filter((a) => a.activity_type === "capture.gap").length).toBe(0);
    // no assistant_response / mcp_server_connection ever becomes an activity
    const bad = acts.filter((a) => a.source.source_event_type === "assistant_response" || a.source.source_event_type === "mcp_server_connection");
    expect(bad.length).toBe(0);
    // the behavioral activities that do exist
    const types = acts.reduce<Record<string, number>>((t, a) => ((t[a.activity_type] = (t[a.activity_type] || 0) + 1), t), {});
    expect(types).toEqual({ "prompt.submit": 2, "llm.request": 26, "tool.call": 18 });
  });

  it("all 19 assistant_response correlate exactly (no correlation-quality degradation) — no known loss", () => {
    const { batch } = normalizeFixture();
    const r = batch.sessions[0].report;
    expect(r.correlation_quality).toEqual({ incomplete: 0, ambiguous: 0, uncheckable: 0 });
    // "no known loss" is asserted (never "complete"): there is no malformed/quarantine and no
    // unsupported record in this fixture — but that is a fixture fact, not a completeness claim.
    expect(r.dispositions.malformed).toBe(0);
  });

  it("privacy: no response content and no request_id value in the report; llm.request keeps its approved request_id", () => {
    const { batch } = normalizeFixture();
    const s = batch.sessions[0];
    // reports/status carry counts + closed labels only — never a request_id value.
    expect(JSON.stringify(s.report)).not.toMatch(/req-\d/);
    // response content never appears anywhere.
    expect(JSON.stringify(s.activities)).not.toContain('"response"');
    // the approved llm.request.request_id field is still present on llm activities.
    const llm = s.activities.filter((a) => a.activity_type === "llm.request");
    expect(llm.length).toBe(26);
    expect(llm.some((a) => typeof a.llm?.request_id === "string")).toBe(true);
  });
});

describe("captured OTLP session fixture: self-contained provenance + privacy regression gate", () => {
  const DIR = path.join(__dirname, "fixtures", "otlp-session");
  const raw = fs.readFileSync(path.join(DIR, "otlp-logs.json"), "utf8");
  const prov = JSON.parse(fs.readFileSync(path.join(DIR, "PROVENANCE.json"), "utf8"));

  it("recomputed SHA-256 matches the recorded provenance checksum", () => {
    const sha = crypto.createHash("sha256").update(raw).digest("hex");
    expect(sha).toBe(prov.fixture_sha256);
  });

  it("provenance records the distinct correlation facts (26 requests, 19 responses, 19 matched)", () => {
    expect(prov.correlation.request_records).toBe(26);
    expect(prov.correlation.response_records).toBe(19);
    expect(prov.correlation.exactly_matched_responses).toBe(19);
    expect(prov.admitted_record_total).toBe(167);
    expect(prov.observation_window_utc_shifted.start).toBe("2026-01-01T00:00:00.000Z");
  });

  it("no forbidden attribute key survives (content, content-derived length, identity, message)", () => {
    const j = JSON.parse(raw);
    const keys = new Set<string>();
    for (const lr of j.resourceLogs[0].scopeLogs[0].logRecords) for (const a of lr.attributes) keys.add(a.key);
    for (const k of ["response", "response_length", "prompt", "prompt_length", "message.uuid", "user.email", "user.id", "user.account_id", "user.account_uuid", "organization.id", "terminal.type"]) {
      expect(keys.has(k), `forbidden key present: ${k}`).toBe(false);
    }
  });

  it("no email, absolute path, or content-shaped value in the raw fixture bytes", () => {
    expect(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(raw)).toBe(false);
    expect(/\/(Users|home|etc|var|tmp|root)\//.test(raw)).toBe(false);
    expect(raw.includes('"response"')).toBe(false);
    expect(raw.includes('"prompt"')).toBe(false);
  });
});
