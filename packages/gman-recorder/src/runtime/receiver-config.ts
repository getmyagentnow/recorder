// Receiver port allocation + classification. The recorded
// port lives in state/receiver.json, which is a target of the settings
// transaction (predeclared, CAS-applied, backed up, rolled back) — this module
// never writes it. An allocation is a hint: the daemon's bind is authoritative,
// and a collision at start is a typed safe failure, never a silent reallocation.
import net from "node:net";
import { readOwnedFileIfExists } from "./secure-io.ts";
import type { GmanLayout } from "./paths.ts";

export class ReceiverConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReceiverConfigError";
  }
}

/** The exact bytes the settings transaction writes for the port target. */
export const receiverPortContent = (port: number): string => JSON.stringify({ port }, null, 2) + "\n";

/**
 * Pure probe: bind 127.0.0.1:0, read the ephemeral port, close, return the
 * number. No file is written — persistence happens only inside the settings
 * transaction. The result is a hint, never a guarantee of later availability.
 */
export function allocateReceiverPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/** True iff `port` is currently bindable on loopback (a point-in-time probe). */
export function probeBindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

/**
 * Read the recorded port. Absent (verified) → null. Unsafe or corrupt → typed
 * ReceiverConfigError — the file is authority and is never treated as absent
 * and silently overwritten.
 */
export function readReceiverPort(L: GmanLayout): number | null {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(receiverPortPath(L), L.root, 0o600);
  } catch (e: any) {
    throw new ReceiverConfigError(`receiver.json is unsafe (${e?.message ?? e}); fail closed — repair with: gman install --new-port`);
  }
  if (raw == null) return null;
  let o: any;
  try {
    o = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new ReceiverConfigError("receiver.json is corrupt; fail closed — repair with: gman install --new-port");
  }
  if (!Number.isInteger(o?.port) || o.port < 1 || o.port > 65535) throw new ReceiverConfigError("receiver.json schema invalid; repair with: gman install --new-port");
  return o.port;
}

export function receiverPortPath(L: GmanLayout): string {
  return `${L.stateDir}/receiver.json`;
}

export type PortDecision =
  | { action: "preserve"; port: number; reason: "available" | "held_by_current_daemon" }
  | { action: "allocate"; port: number; reason: "absent" }
  | { action: "refuse"; port: number; reason: "occupied_by_other" };

/**
 * Reinstall classification (running-daemon-aware, idempotent):
 *  - held by the verified current GMAN daemon → preserve (never reallocate
 *    beneath a live daemon);
 *  - available → preserve;
 *  - occupied by something else → refuse (typed; remediation is --new-port);
 *  - absent → allocate fresh.
 * An unsafe/corrupt receiver.json throws from readReceiverPort (fail closed).
 * `daemonHoldsPort` is the caller-supplied evidence check (fresh heartbeat with
 * matching token + receiverPort).
 */
export async function classifyRecordedPort(L: GmanLayout, daemonHoldsPort: (port: number) => boolean): Promise<PortDecision> {
  const recorded = readReceiverPort(L);
  if (recorded == null) return { action: "allocate", port: await allocateReceiverPort(), reason: "absent" };
  if (daemonHoldsPort(recorded)) return { action: "preserve", port: recorded, reason: "held_by_current_daemon" };
  if (await probeBindable(recorded)) return { action: "preserve", port: recorded, reason: "available" };
  return { action: "refuse", port: recorded, reason: "occupied_by_other" };
}
