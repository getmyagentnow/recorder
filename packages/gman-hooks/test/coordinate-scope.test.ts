// Coordinate-scoped delivery failure classification and cross-channel
// credential pause bookkeeping.
import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { classifyResponse } from "../src/delivery/response-policy";
import { DeliveryWorker } from "../src/delivery/queue";

describe("409 discrimination: typed coordinate incompatibility vs idempotent duplicate", () => {
  it("pauses the event channel on a typed activity-contract rejection", () => {
    expect(classifyResponse({ status: 409, code: "activity_contract_unsupported" })).toEqual({
      disposition: "pause_worker",
      reason: "incompatible_activity_contract",
    });
  });
  it("pauses the event channel on a typed envelope rejection", () => {
    expect(classifyResponse({ status: 409, code: "envelope_unsupported" })).toEqual({
      disposition: "pause_worker",
      reason: "incompatible_envelope",
    });
  });
  it("keeps treating an untyped 409 as the idempotency acknowledgement", () => {
    expect(classifyResponse({ status: 409 })).toEqual({ disposition: "acknowledged", reason: "duplicate_409" });
    expect(classifyResponse({ status: 409, code: "seq_reused_with_different_content" })).toEqual({
      disposition: "acknowledged",
      reason: "duplicate_409",
    });
  });
  it("still pauses on credential rejections regardless of body", () => {
    expect(classifyResponse({ status: 401, code: "anything" }).reason).toBe("credential_rejected_401");
    expect(classifyResponse({ status: 403 }).reason).toBe("credential_rejected_403");
  });
});

describe("cross-channel credential pause records the rejected credentialId", () => {
  it("pause() from any channel binds the active credentialId for rotation recovery", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-xchan-"));
    try {
      const stateFile = path.join(tmp, "worker-state.json");
      const worker = new DeliveryWorker({
        outbox: {} as never, // pump() is never called here
        target: { baseUrl: "https://gw.example.com", apiKey: "k".repeat(40) },
        fetcher: async () => ({ status: 200 }),
        rand: () => 0.5,
        stateFile,
        credentialId: "cred-abc",
      });
      worker.pause("credential_rejected_401"); // what the health channel invokes on its own 401
      const persisted = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      expect(persisted.paused).toBe(true);
      expect(persisted.pausedReason).toBe("credential_rejected_401");
      expect(persisted.rejectedCredentialId).toBe("cred-abc");
      // A non-credential pause never binds a credentialId.
      const stateFile2 = path.join(tmp, "worker-state-2.json");
      const worker2 = new DeliveryWorker({
        outbox: {} as never,
        target: { baseUrl: "https://gw.example.com" },
        fetcher: async () => ({ status: 200 }),
        rand: () => 0.5,
        stateFile: stateFile2,
        credentialId: "cred-abc",
      });
      worker2.pause("incompatible_activity_contract");
      const persisted2 = JSON.parse(fs.readFileSync(stateFile2, "utf8"));
      expect(persisted2.rejectedCredentialId).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
