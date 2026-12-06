// Claude session_id -> stable GMAN v4 UUID. Defuses the gateway's strict-
// v4 normalization that would otherwise scatter one session per event. The
// mapping is persisted so it survives restarts and resume.

import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";

export class SessionMap {
  private map = new Map<string, string>();

  constructor(
    private readonly file: string,
    private readonly mint: () => string = () => randomUUID()
  ) {
    this.load();
  }

  private load(): void {
    try {
      const obj = JSON.parse(fs.readFileSync(this.file, "utf8")) as Record<string, string>;
      for (const [k, v] of Object.entries(obj)) this.map.set(k, v);
    } catch {
      /* fresh */
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.map)), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** Return the stable v4 for a Claude session, minting+persisting on first sight. */
  resolve(claudeSessionId: string): string {
    const existing = this.map.get(claudeSessionId);
    if (existing) return existing;
    const v4 = this.mint();
    this.map.set(claudeSessionId, v4);
    this.persist();
    return v4;
  }

  snapshot(): Record<string, string> {
    return Object.fromEntries(this.map);
  }
}
