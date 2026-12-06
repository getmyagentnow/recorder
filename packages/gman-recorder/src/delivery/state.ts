// Delivery-state semantics.
//
// Capture, the configured target's identity, and the delivery state are three
// Independent facts. Capture continues locally whenever the recorder is healthy.
// When an external target is configured but consent or a credential is missing,
// delivery is paused with a typed reason and the outbox is retained — the
// configured target is never silently rewritten to loopback. Toggling consent
// changes external-delivery eligibility, not the target's identity. status/doctor
// render capture health and delivery state separately.
import { safeWriteFileAtomic } from "../settings/atomic-write.ts";
import { readOwnedFileIfExists } from "../runtime/secure-io.ts";
import { validateGatewayOrigin } from "../../../gman-hooks/src/config/gateway-origin.ts";
import type { GmanLayout } from "../runtime/paths.ts";
import type { CredentialResolution } from "../auth/credentials.ts";

export class DeliveryConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveryConfigError";
  }
}

// A discriminated union: a loopback target has no id; an external target carries
// exactly one validated, non-secret id.
// "local" (set by `gman init`) writes finalized activities to files under GMAN_HOME
// for the local viewer; "loopback" is the original dev default (no file present).
export type TargetConfig = { kind: "loopback" } | { kind: "local" } | { kind: "external"; id: string };

/**
 * The single external-target-id validator: an external target id must be a valid
 * External gateway origin per the one shared gateway-origin contract (http/https,
 * origin-only, external must be https). This reuses the same validator the hooks
 * delivery config uses — no second ad-hoc regex — so credential-bearing URLs,
 * non-origin paths, insecure external URLs, and non-http schemes are all refused.
 */
export function validateExternalId(id: unknown): asserts id is string {
  const v = validateGatewayOrigin(id);
  if ("error" in v) throw new DeliveryConfigError(`external target id is not a valid gateway origin (${v.error})`);
  if (v.klass !== "external") throw new DeliveryConfigError("an external target must be an external origin, not loopback");
}

/** Normalize + validate a target into the discriminated union (throws on malformed). */
export function normalizeTarget(obj: any): TargetConfig {
  if (obj?.kind === "loopback") return { kind: "loopback" };
  if (obj?.kind === "local") return { kind: "local" };
  if (obj?.kind === "external") {
    const id = obj.id; // read once — a hostile accessor cannot return valid-then-invalid
    const v = validateGatewayOrigin(id);
    if ("error" in v) throw new DeliveryConfigError(`external target id is not a valid gateway origin (${v.error})`);
    if (v.klass !== "external") throw new DeliveryConfigError("an external target must be an external origin, not loopback");
    return { kind: "external", id: v.origin }; // the exact canonical origin the validator returned
  }
  throw new DeliveryConfigError("delivery target kind must be 'external', 'local' or 'loopback'");
}

/** Read the configured target identity; absent → the local loopback dev sink (root-validated). */
export function readDeliveryTarget(L: GmanLayout): TargetConfig {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(L.deliveryTargetPath, L.root, 0o600); // validates root even when absent
  } catch (e: any) {
    throw new DeliveryConfigError(`delivery target config is unsafe/unreadable: ${e?.message ?? e}`);
  }
  if (raw == null) return { kind: "loopback" };
  try {
    return normalizeTarget(JSON.parse(raw.toString("utf8")));
  } catch (e) {
    if (e instanceof DeliveryConfigError) throw e;
    throw new DeliveryConfigError("delivery target config is not valid JSON");
  }
}

/** Persist the configured target identity (validated, atomic; refuses an unlocked/traversed file). */
export function setDeliveryTarget(L: GmanLayout, cfg: TargetConfig): void {
  const doc = normalizeTarget(cfg);
  try {
    safeWriteFileAtomic(L.deliveryTargetPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600, requireExistingMode: 0o600, trustedRoot: L.root });
  } catch (e: any) {
    if (e instanceof DeliveryConfigError) throw e;
    throw new DeliveryConfigError(`refusing to write delivery target: ${e?.message ?? e}`);
  }
}

export type DeliveryState = "ready" | "paused" | "local";
export type PauseReason = "consent_disabled" | "missing_credential" | "invalid_credential";

// Local recorder capture state — not an end-to-end pipeline-health claim (that is
// the health report's job). "running" means the capture daemon is provably live and
// its receiver is listening — liveness, never a claim that capture succeeded;
// a valid installation alone is never "running". "corrupt" is present-but-
// invalid managed state (distinct from "not_running"/absent). "unknown" when it
// cannot be told (degraded daemon, unsafe authority).
export type CaptureState = "running" | "not_running" | "unknown" | "corrupt";

export interface DeliveryStatus {
  capture: { state: CaptureState };
  delivery: {
    state: DeliveryState;
    target: TargetConfig; // identity is never mutated by pausing
    reason?: PauseReason; // only when paused
    outboxRetained: boolean;
  };
}

export interface DeliveryInput {
  captureState: CaptureState;
  target: TargetConfig;
  forwardingEnabled: boolean;
  credential: Pick<CredentialResolution, "present" | "valid">;
}

/**
 * Assemble the separated capture + delivery status. An external target with
 * missing/invalid consent or credential is paused (typed reason, outbox
 * retained) — the target identity is preserved, never rewritten to loopback.
 */
export function assembleDeliveryStatus(input: DeliveryInput): DeliveryStatus {
  const capture = { state: input.captureState };
  const target = normalizeTarget(input.target); // validates identity (external requires a valid id)
  if (target.kind !== "external") {
    // no external target → the local/loopback dev sink delivers locally
    return { capture, delivery: { state: "local", target, outboxRetained: false } };
  }
  let reason: PauseReason | undefined;
  if (!input.forwardingEnabled) reason = "consent_disabled";
  else if (!input.credential.present) reason = "missing_credential";
  else if (!input.credential.valid) reason = "invalid_credential";
  if (reason) {
    return { capture, delivery: { state: "paused", target, reason, outboxRetained: true } };
  }
  return { capture, delivery: { state: "ready", target, outboxRetained: false } };
}
