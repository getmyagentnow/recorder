// Delivery-state controller. When the resolved DeliveryConfig is `paused`, no
// DeliveryWorker is constructed (it requires a real IngestTarget, and no dummy/
// fallback target is ever fabricated). This tiny controller persists the closed
// pause reason so `status`/`doctor` can report it and a restart can re-evaluate.
//
// Fail-safe read: an absent file means "no prior delivery pause" (ready). A
// Present-but-corrupt file, or a paused state carrying an unknown/future reason,
// resolves to paused("unknown") — a pause we cannot understand must not resume.

import fs from "fs";
import path from "path";
import { KNOWN_PAUSE_REASONS, type PauseReason } from "../config/runtime-config";

export type PauseReasonOrUnknown = PauseReason | "unknown";
export type DeliveryState = { status: "ready" } | { status: "paused"; reason: PauseReasonOrUnknown };

export class DeliveryStateController {
  constructor(private readonly file: string) {}

  read(): DeliveryState {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch (e: any) {
      if (e && e.code === "ENOENT") return { status: "ready" }; // no prior state
      return { status: "paused", reason: "unknown" }; // present but unreadable → fail safe
    }
    let o: any;
    try {
      o = JSON.parse(raw);
    } catch {
      return { status: "paused", reason: "unknown" }; // corrupt → fail safe
    }
    if (o && o.status === "ready") return { status: "ready" };
    if (o && o.status === "paused") {
      return { status: "paused", reason: KNOWN_PAUSE_REASONS.has(o.reason) ? (o.reason as PauseReason) : "unknown" };
    }
    return { status: "paused", reason: "unknown" }; // unrecognized shape → fail safe
  }

  private write(s: DeliveryState): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  setPaused(reason: PauseReasonOrUnknown): void {
    this.write({ status: "paused", reason });
  }
  setReady(): void {
    this.write({ status: "ready" });
  }
}
