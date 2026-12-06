// Durable cloud-forwarding consent.
//
// Consent is a non-secret, durable flag under <GMAN_HOME> (consent.json) that
// persists across daemon restarts without ever storing a cloud credential in
// project settings. Safe default: Off. GMAN_ENABLE_CLOUD_FORWARDING is a
// one-process override (1 = on, 0 = off) that wins over the durable file.
import { safeWriteFileAtomic } from "../settings/atomic-write.ts";
import { readOwnedFileIfExists } from "../runtime/secure-io.ts";
import type { GmanLayout } from "../runtime/paths.ts";

export const ENV_FORWARDING = "GMAN_ENABLE_CLOUD_FORWARDING";

export class ConsentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConsentError";
  }
}

/** Read the consent flag with root-validated absence; null iff the file is (safely) absent. */
function readConsentRaw(L: GmanLayout): boolean | null {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(L.consentPath, L.root, 0o600); // validates the root even when absent
  } catch (e: any) {
    throw new ConsentError(`consent file is unsafe/unreadable: ${e?.message ?? e}`);
  }
  if (raw == null) return null;
  let val: unknown;
  try {
    val = JSON.parse(raw.toString("utf8"))?.forwarding_enabled;
  } catch {
    throw new ConsentError("consent file is not valid JSON");
  }
  if (typeof val !== "boolean") throw new ConsentError("consent file has no boolean forwarding_enabled");
  return val;
}

/** Read the durable consent flag; absent → false (safe default off). */
export function readConsent(L: GmanLayout): boolean {
  return readConsentRaw(L) ?? false;
}

/** Persist the durable consent flag (atomic, 0600; refuses to overwrite an unlocked file). */
export function setForwarding(L: GmanLayout, enabled: boolean): void {
  if (typeof enabled !== "boolean") throw new ConsentError("forwarding consent must be a boolean");
  try {
    safeWriteFileAtomic(L.consentPath, JSON.stringify({ forwarding_enabled: enabled }, null, 2) + "\n", { mode: 0o600, requireExistingMode: 0o600, trustedRoot: L.root });
  } catch (e: any) {
    throw new ConsentError(`refusing to write consent: ${e?.message ?? e}`);
  }
}

export type ForwardingSource = "env" | "file" | "default";
export interface ForwardingResolution {
  enabled: boolean;
  source: ForwardingSource;
}

/** Resolve effective forwarding consent: env one-process override ▸ durable file ▸ default off. */
export function resolveForwarding(L: GmanLayout, env: NodeJS.ProcessEnv = process.env): ForwardingResolution {
  const ov = env[ENV_FORWARDING];
  if (ov === "1") return { enabled: true, source: "env" };
  if (ov === "0") return { enabled: false, source: "env" };
  if (ov != null && ov !== "") throw new ConsentError(`${ENV_FORWARDING} must be '1' or '0' (got '${ov}')`);
  const v = readConsentRaw(L); // throws on an unsafe root/path even when absent
  if (v == null) return { enabled: false, source: "default" };
  return { enabled: v, source: "file" };
}
