// Local-only sink: finalized, privacy-stripped activities are appended to one
// JSONL file per GMAN session under <root>/sessions/. No account, no network.
// This is what the local viewer reads, so it must only ever hold the stripped
// activity records, never raw hook or OTLP payloads.
//
// Idempotent by event_id: the ids already present in a session file are loaded
// the first time that session is written, so an outbox replay after a crash
// acknowledges as "duplicate" instead of appending a second copy.

import fs from "fs";
import path from "path";
import type { ActivityEnvelope, ActivitySink, SinkHealth, SinkResult } from "@gman-ai/activity-core";

const SESSION_FILE = /^[0-9a-f-]{8,64}$/i;

export class LocalFileSink implements ActivitySink {
  readonly id: string;
  /** Writes under ~/.gman on this machine, so it keeps plain repository and branch names. */
  readonly local = true;
  private readonly seen = new Map<string, Set<string>>();

  constructor(private readonly dir: string, id = "local-file") {
    this.id = id;
  }

  /** Path of one session's JSONL file. Session ids are GMAN UUIDs; anything else is refused. */
  fileFor(sessionId: string): string {
    if (!SESSION_FILE.test(sessionId)) throw new Error("invalid session id");
    return path.join(this.dir, `${sessionId}.jsonl`);
  }

  private ensureDir(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(this.dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("sessions dir is not a real directory");
  }

  private idsFor(sessionId: string): Set<string> {
    let ids = this.seen.get(sessionId);
    if (ids) return ids;
    ids = new Set<string>();
    try {
      for (const line of fs.readFileSync(this.fileFor(sessionId), "utf8").split("\n")) {
        if (!line) continue;
        try {
          const id = JSON.parse(line)?.event_id;
          if (typeof id === "string") ids.add(id);
        } catch {
          /* a torn final line from a crash is ignored; its record is re-appended */
        }
      }
    } catch (e: any) {
      if (e?.code !== "ENOENT") throw e;
    }
    this.seen.set(sessionId, ids);
    return ids;
  }

  async deliver(batch: readonly ActivityEnvelope[]): Promise<SinkResult[]> {
    const out: SinkResult[] = [];
    try {
      this.ensureDir();
    } catch {
      return batch.map((e) => ({ event_id: e.event_id, outcome: "retry" as const, reason: "local_sink_dir_unavailable" }));
    }
    for (const e of batch) {
      let ids: Set<string>;
      try {
        ids = this.idsFor(e.session_id);
      } catch {
        out.push({ event_id: e.event_id, outcome: "reject", reason: "local_sink_bad_session" });
        continue;
      }
      if (ids.has(e.event_id)) {
        out.push({ event_id: e.event_id, outcome: "duplicate", reason: "local_duplicate" });
        continue;
      }
      try {
        const line = JSON.stringify({ event_id: e.event_id, session_id: e.session_id, activity: e.activity }) + "\n";
        const fd = fs.openSync(this.fileFor(e.session_id), fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
        try {
          fs.writeSync(fd, line);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        ids.add(e.event_id);
        out.push({ event_id: e.event_id, outcome: "ack", reason: "local_written" });
      } catch {
        out.push({ event_id: e.event_id, outcome: "retry", reason: "local_write_failed" });
      }
    }
    return out;
  }

  async health(): Promise<SinkHealth> {
    try {
      this.ensureDir();
      fs.accessSync(this.dir, fs.constants.W_OK);
      return { ok: true, detail: "local sessions directory writable" };
    } catch {
      return { ok: false, detail: "local sessions directory not writable" };
    }
  }
}
