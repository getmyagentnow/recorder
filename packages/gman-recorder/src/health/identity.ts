// Installation identity + durable sequence authority
//.
//
// Two root-level files with one shared lifecycle:
//   <GMAN_HOME>/installation-id   — UUIDv4, 0600. The tenant-authenticated,
//                                   installation-scoped assertion of identity.
//   <GMAN_HOME>/installation-seq  — the next unused sequence number, 0600.
// Both survive ordinary uninstall (they are evidence-lifecycle, never `owned`)
// and are deleted only by --purge — retaining the id while resetting seq would
// make every post-reinstall report acknowledged-stale forever. A purge deletes
// both together, so the next install mints a new identity with a fresh seq.
//
// Sequence allocation is durable-before-USE: the next value is persisted
// (0600, fsynced via the atomic-write primitive) before the allocated value is
// returned, so a crash after allocation can only produce a gap (legal), never
// a reuse. Three-state authority reads throughout: absent | valid |
// unsafe_or_corrupt — an unsafe or corrupt file is a typed error, never
// silently regenerated (that would fork the identity).
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { safeWriteFileAtomic } from "../settings/atomic-write.ts";
import { readOwnedFileIfExists, lstatSafe } from "../runtime/secure-io.ts";
import type { GmanLayout } from "../runtime/paths.ts";

export class IdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityError";
  }
}

// ---------------------------------------------------------------------------
// Durable attempt authority. Minting writes two files and purging removes two
// files; either can be interrupted between members. A single-use journal
// (<root>/installation-identity.journal, 0600) is written durably before the
// first member is touched and cleared durably after the last, so recovery
// converges the pair together. A half-present pair without a journal remains
// unexplained authority drift and refuses fail-closed. While a journal is
// present, non-lifecycle readers (the daemon's channel) see a typed
// in-progress state — they never race the transaction or trigger recovery
// themselves; recovery runs only in the writer-lock-held lifecycle flows.
// ---------------------------------------------------------------------------

export const identityJournalPath = (L: GmanLayout): string => path.join(L.root, "installation-identity.journal");

interface IdentityJournal {
  op: "mint" | "purge";
  /** The identity being minted (mint only) — recovery completes with exactly this id. */
  installation_id?: string;
}

type JournalRead = { state: "absent" } | { state: "valid"; journal: IdentityJournal } | { state: "unsafe_or_corrupt"; error: string };

function readJournal(L: GmanLayout): JournalRead {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(identityJournalPath(L), L.root, 0o600);
  } catch (e: any) {
    return { state: "unsafe_or_corrupt", error: `identity journal is unsafe: ${e?.message ?? e}` };
  }
  if (raw == null) return { state: "absent" };
  try {
    const o = JSON.parse(raw.toString("utf8"));
    if (o?.op === "purge") return { state: "valid", journal: { op: "purge" } };
    if (o?.op === "mint" && typeof o.installation_id === "string" && UUID_V4_RE.test(o.installation_id)) {
      return { state: "valid", journal: { op: "mint", installation_id: o.installation_id } };
    }
    return { state: "unsafe_or_corrupt", error: "identity journal is schema-invalid" };
  } catch {
    return { state: "unsafe_or_corrupt", error: "identity journal is not valid JSON" };
  }
}

function writeJournal(L: GmanLayout, j: IdentityJournal): void {
  safeWriteFileAtomic(identityJournalPath(L), JSON.stringify(j) + "\n", { mode: 0o600, trustedRoot: L.root });
}

/** Verified + durable journal clear: a surviving journal throws; the root dir is fsynced. */
function clearJournal(L: GmanLayout): void {
  const p = identityJournalPath(L);
  try {
    if (lstatSafe(p)) fs.unlinkSync(p);
  } catch {
    /* verified below */
  }
  if (lstatSafe(p)) throw new IdentityError(`identity journal could not be verifiably removed: ${p}`);
  const dfd = fs.openSync(L.root, "r");
  try {
    fs.fsyncSync(dfd);
  } finally {
    fs.closeSync(dfd);
  }
}

/** Verified removal of one identity member (no-follow lstat guard; absent is a no-op). */
function removeMember(p: string): void {
  const st = lstatSafe(p);
  if (!st) return;
  if (!st.isFile() || st.isSymbolicLink()) throw new IdentityError(`identity member is not a regular file; refusing removal: ${p}`);
  fs.unlinkSync(p);
  if (lstatSafe(p)) throw new IdentityError(`identity member could not be verifiably removed: ${p}`);
}

/**
 * Converge a prior interrupted identity transaction from its durable journal.
 * Must be called only from writer-lock-held lifecycle flows (install/purge).
 * Returns what was done. A corrupt/unsafe journal is a typed error, retained.
 */
export function recoverIdentityPair(L: GmanLayout): "idle" | "recovered_mint" | "recovered_purge" {
  const j = readJournal(L);
  if (j.state === "absent") return "idle";
  if (j.state === "unsafe_or_corrupt") throw new IdentityError(j.error);
  if (j.journal.op === "purge") {
    removeMember(L.installationSeqPath);
    removeMember(L.installationIdPath);
    clearJournal(L);
    return "recovered_purge";
  }
  // mint: complete with exactly the journaled identity.
  const minted = j.journal.installation_id!;
  const id = readInstallationIdFile(L);
  if (id.state === "unsafe_or_corrupt") throw new IdentityError(id.error);
  if (id.state === "valid" && id.installationId !== minted) {
    throw new IdentityError(`identity journal names a different id than the installed one; refusing (drift): ${identityJournalPath(L)}`);
  }
  const seq = readSeq(L);
  if (seq.state === "unsafe_or_corrupt") throw new IdentityError(seq.error);
  if (seq.state === "absent") persistSeq(L, 1); // an existing seq from the interrupted attempt is kept
  if (id.state === "absent") safeWriteFileAtomic(L.installationIdPath, minted + "\n", { mode: 0o600, trustedRoot: L.root });
  clearJournal(L);
  return "recovered_mint";
}

/**
 * Journaled pair removal for `--purge`: durable intent before the first
 * member is unlinked. Interruption at any boundary is converged by
 * recoverIdentityPair at the next lifecycle operation.
 */
export function beginIdentityPurge(L: GmanLayout): void {
  writeJournal(L, { op: "purge" });
}
export function completeIdentityPurge(L: GmanLayout): void {
  if (lstatSafe(L.installationSeqPath) || lstatSafe(L.installationIdPath)) {
    throw new IdentityError("identity purge did not remove both members; journal retained as recovery authority");
  }
  clearJournal(L);
}

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_SEQ = Number.MAX_SAFE_INTEGER; // 2^53 - 1 (contract cap)

export type IdentityRead =
  | { state: "valid"; installationId: string }
  | { state: "absent" }
  | { state: "unsafe_or_corrupt"; error: string };

/** The raw id-file read (no journal awareness) — recovery's building block. */
function readInstallationIdFile(L: GmanLayout): IdentityRead {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(L.installationIdPath, L.root, 0o600);
  } catch (e: any) {
    return { state: "unsafe_or_corrupt", error: `installation-id is unsafe: ${e?.message ?? e}` };
  }
  if (raw == null) return { state: "absent" };
  const id = raw.toString("utf8").trim();
  if (!UUID_V4_RE.test(id)) return { state: "unsafe_or_corrupt", error: "installation-id is not a UUIDv4" };
  return { state: "valid", installationId: id };
}

/**
 * Three-state read of the installation id. Never mutates. While an identity
 * transaction journal is present, the identity is in progress — reported as
 * unsafe (typed) so non-lifecycle readers idle rather than racing it.
 */
export function readInstallationId(L: GmanLayout): IdentityRead {
  if (lstatSafe(identityJournalPath(L))) return { state: "unsafe_or_corrupt", error: "identity transaction in progress (journal present)" };
  return readInstallationIdFile(L);
}

type SeqRead = { state: "valid"; next: number } | { state: "absent" } | { state: "unsafe_or_corrupt"; error: string };

function readSeq(L: GmanLayout): SeqRead {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(L.installationSeqPath, L.root, 0o600);
  } catch (e: any) {
    return { state: "unsafe_or_corrupt", error: `installation-seq is unsafe: ${e?.message ?? e}` };
  }
  if (raw == null) return { state: "absent" };
  const s = raw.toString("utf8").trim();
  if (!/^[1-9]\d{0,15}$/.test(s)) return { state: "unsafe_or_corrupt", error: "installation-seq is not a positive integer" };
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_SEQ) return { state: "unsafe_or_corrupt", error: "installation-seq is out of range" };
  return { state: "valid", next: n };
}

function persistSeq(L: GmanLayout, next: number): void {
  // safeWriteFileAtomic: O_EXCL scratch, fsync, atomic rename, parent fsync.
  safeWriteFileAtomic(L.installationSeqPath, String(next) + "\n", { mode: 0o600, trustedRoot: L.root });
}

/**
 * Install-flow minting (idempotent). A valid existing pair is kept exactly
 * (reinstall = same identity, seq continuity). Absent files are minted; a
 * Half-present or unsafe pair is authority drift and refuses fail-closed —
 * regenerating either half would fork the identity or replay sequence numbers.
 */
export function ensureInstallationIdentity(L: GmanLayout): { installationId: string; minted: boolean } {
  // Converge any prior interrupted mint/purge first (writer lock is held by
  // the install flow) — recovery completes the pair together from the journal.
  recoverIdentityPair(L);
  const id = readInstallationIdFile(L);
  const seq = readSeq(L);
  if (id.state === "unsafe_or_corrupt") throw new IdentityError(id.error);
  if (seq.state === "unsafe_or_corrupt") throw new IdentityError(seq.error);
  if (id.state === "valid" && seq.state === "valid") return { installationId: id.installationId, minted: false };
  if (id.state === "valid" || seq.state === "valid") {
    // Half-present without a journal is unexplained drift — never regenerated.
    throw new IdentityError(
      `installation identity is half-present (id ${id.state}, seq ${seq.state}); refusing to regenerate — review ${L.installationIdPath} / ${L.installationSeqPath}`
    );
  }
  const installationId = randomUUID();
  // Durable attempt authority before the first member write: a crash at any
  // later boundary is converged by recoverIdentityPair — completing the pair
  // with exactly this id — never left half-present.
  writeJournal(L, { op: "mint", installation_id: installationId });
  persistSeq(L, 1);
  safeWriteFileAtomic(L.installationIdPath, installationId + "\n", { mode: 0o600, trustedRoot: L.root });
  clearJournal(L);
  return { installationId, minted: true };
}

/**
 * Allocate the next sequence number. The successor is persisted durably before
 * the allocated value is returned — a crash between persist and use produces a
 * legal gap, never a reuse. Absent/unsafe authority is a typed error (the
 * health channel stays idle rather than asserting an unauthorized identity).
 */
export function allocateSeq(L: GmanLayout): number {
  // An in-progress identity transaction owns the pair; allocation waits it out.
  if (lstatSafe(identityJournalPath(L))) throw new IdentityError("identity transaction in progress (journal present)");
  const r = readSeq(L);
  if (r.state === "absent") throw new IdentityError("installation-seq is absent; run: gman install");
  if (r.state === "unsafe_or_corrupt") throw new IdentityError(r.error);
  if (r.next >= MAX_SEQ) throw new IdentityError("installation-seq is exhausted");
  persistSeq(L, r.next + 1);
  return r.next;
}
