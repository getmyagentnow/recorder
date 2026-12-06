// Opaque, collision-resistant, node-namespaced capture identifiers.
// A capture_id encodes a protected local installation/node namespace so a
// remote consumer can tell "available on this capture host" from "remotely
// retrievable" — it is not a filesystem path.

import { randomBytes, createHash } from "crypto";

/**
 * A stable per-installation node namespace. Derived once and stored; here we
 * derive from a provided seed so tests are deterministic. In production the
 * installer persists a random 16-byte seed under 0600.
 */
export function nodeNamespace(seed: string): string {
  return createHash("sha256").update(`gman-node:${seed}`).digest("hex").slice(0, 16);
}

/** Opaque capture id: <node>.<random>. Random part is unguessable. */
export function newCaptureId(nodeNs: string, randomFn: () => Buffer = () => randomBytes(12)): string {
  return `${nodeNs}.${randomFn().toString("hex")}`;
}

export function captureNodeOf(captureId: string): string | null {
  const dot = captureId.indexOf(".");
  return dot > 0 ? captureId.slice(0, dot) : null;
}

/** True when the capture id belongs to this host's namespace (retrievable locally). */
export function isLocalCapture(captureId: string, nodeNs: string): boolean {
  return captureNodeOf(captureId) === nodeNs;
}
