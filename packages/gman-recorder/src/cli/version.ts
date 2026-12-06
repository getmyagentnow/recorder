// Version reporting. `gman version` reports the
// recorder version, the active adapter (id/observed host version), the activity
// contract, and gateway compatibility. Gateway compat is evidence-based:
// per-coordinate verdicts from the durable compat cache under the configured
// external target — "unknown" until a probe or live exchange has produced
// evidence, never an assumption.
import type { AdapterRegistry } from "../adapter/registry.ts";
import type { GmanLayout } from "../runtime/paths.ts";
import { readDeliveryTarget } from "../delivery/state.ts";
import { readVerdict } from "../health/compat.ts";
import { ENVELOPE_VERSION_SPOKEN, HEALTH_SCHEMA } from "../health/report.ts";

export const RECORDER_VERSION = "0.1.0";

export interface VersionReport {
  recorder: string;
  adapter: string; // "<id>/<observedVersion>"
  activity_contract: string;
  gateway_compat: string;
}

/** Evidence-based per-coordinate compat summary; typed fallbacks, never a guess. */
function gatewayCompat(registry: AdapterRegistry, L: GmanLayout | undefined): string {
  if (!L) return "unknown (no compat evidence)";
  try {
    const target = readDeliveryTarget(L);
    if (target.kind !== "external") return "local-only (no gateway configured)";
    const a = registry.default();
    const key = { origin: target.id, recorderVersion: RECORDER_VERSION, own: { activity: a.activityContract, envelope: ENVELOPE_VERSION_SPOKEN, health: HEALTH_SCHEMA } };
    const now = Date.now();
    const parts = (["activity", "envelope", "health"] as const).map((c) => `${c}=${readVerdict(L, key, c, now).verdict}`);
    return parts.join(" ");
  } catch {
    return "unknown (no compat evidence)";
  }
}

export function versionReport(registry: AdapterRegistry, L?: GmanLayout): VersionReport {
  const a = registry.default();
  return {
    recorder: RECORDER_VERSION,
    adapter: `${a.id}/${a.observedVersion}`,
    activity_contract: a.activityContract,
    gateway_compat: gatewayCompat(registry, L),
  };
}
