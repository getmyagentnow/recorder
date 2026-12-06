// Formatting-preserving edits to Claude Code settings files. Every function is
// pure (text in, text out) and touches only the keys it names: the user's own
// keys, ordering, indentation and line endings are left byte-for-byte as they
// were. Re-serializing the whole document (JSON.stringify) would rewrite a
// user's hand-formatted settings on every install and uninstall.
import { parse, modify, applyEdits, type FormattingOptions, type ParseError } from "jsonc-parser";
import { createHash } from "node:crypto";

export class SettingsEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsEditError";
  }
}

export const sha256 = (v: string): string => "sha256:" + createHash("sha256").update(v, "utf8").digest("hex");

/** Parse a settings document strictly. Empty → {}. Comments, trailing commas or a non-object → refuse. */
export function parseSettings(text: string | null, label = "settings"): Record<string, any> {
  if (text == null || text.trim() === "") return {};
  const errors: ParseError[] = [];
  const doc = parse(text, errors, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: true });
  if (errors.length) throw new SettingsEditError(`refusing to edit ${label}: it is not valid JSON`);
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new SettingsEditError(`refusing to edit ${label}: the top level is not an object`);
  return doc;
}

/** Indentation and line endings as the file already uses them (2 spaces / LF for a new file). */
export function detectFormatting(text: string | null): FormattingOptions {
  const eol = text && text.includes("\r\n") ? "\r\n" : "\n";
  if (!text) return { insertSpaces: true, tabSize: 2, eol };
  const m = /\n([ \t]+)\S/.exec(text);
  if (m && m[1].startsWith("\t")) return { insertSpaces: false, tabSize: 1, eol };
  if (m) return { insertSpaces: true, tabSize: m[1].length, eol };
  return { insertSpaces: true, tabSize: 2, eol };
}

function edit(text: string, path: (string | number)[], value: unknown, fmt: FormattingOptions, opts: { isArrayInsertion?: boolean } = {}): string {
  return applyEdits(text, modify(text, path, value, { formattingOptions: fmt, ...opts }));
}

/** Start from a fresh, empty object when there is no file (or it is blank). */
function baseText(text: string | null): string {
  return text == null || text.trim() === "" ? "{}\n" : text;
}

export interface HookEntry {
  type: "command";
  command: string;
  timeout: number;
  async: true;
}

/**
 * Add one hook group per event unless a group already holds that exact command.
 * Returns the new text and the events that were added. Idempotent.
 */
export function addHooks(text: string | null, events: readonly string[], commandFor: (event: string) => string): { text: string; added: string[] } {
  let out = baseText(text);
  const fmt = detectFormatting(text);
  const added: string[] = [];
  for (const event of events) {
    const doc = parseSettings(out);
    const cmd = commandFor(event);
    const list = doc.hooks?.[event];
    const present = Array.isArray(list) && list.some((g: any) => Array.isArray(g?.hooks) && g.hooks.some((h: any) => h?.command === cmd));
    if (present) continue;
    if (doc.hooks !== undefined && (doc.hooks === null || typeof doc.hooks !== "object" || Array.isArray(doc.hooks))) {
      throw new SettingsEditError("refusing to edit settings: 'hooks' is not an object");
    }
    if (list !== undefined && !Array.isArray(list)) throw new SettingsEditError(`refusing to edit settings: hooks.${event} is not an array`);
    const group = { hooks: [{ type: "command", command: cmd, timeout: 5, async: true } satisfies HookEntry] };
    out = Array.isArray(list) ? edit(out, ["hooks", event, -1], group, fmt, { isArrayInsertion: true }) : edit(out, ["hooks", event], [group], fmt);
    added.push(event);
  }
  return { text: out, added };
}

/**
 * Remove exactly the given commands. A group left with no hooks is removed; an
 * event array left empty is removed; `hooks` itself is removed only when it is
 * empty and it did not exist before we installed (`keepEmptyHooksKey` false).
 */
export function removeHooks(text: string | null, ownedCommands: readonly string[], opts: { keepEmptyHooksKey: boolean; keepEmptyEvents?: readonly string[] }): { text: string | null; removed: number } {
  if (text == null) return { text: null, removed: 0 };
  const owned = new Set(ownedCommands);
  const fmt = detectFormatting(text);
  let out = text;
  let removed = 0;
  const doc = parseSettings(out);
  const hooks = doc.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return { text, removed: 0 };
  for (const event of Object.keys(hooks)) {
    const list = hooks[event];
    if (!Array.isArray(list)) continue;
    for (let gi = list.length - 1; gi >= 0; gi--) {
      const g = list[gi];
      if (!Array.isArray(g?.hooks)) continue;
      const mine = g.hooks.map((h: any, i: number) => (owned.has(h?.command) ? i : -1)).filter((i: number) => i >= 0);
      if (!mine.length) continue;
      removed += mine.length;
      if (mine.length === g.hooks.length) out = edit(out, ["hooks", event, gi], undefined, fmt);
      else for (const hi of mine.reverse()) out = edit(out, ["hooks", event, gi, "hooks", hi], undefined, fmt);
    }
    const after = parseSettings(out).hooks?.[event];
    if (Array.isArray(after) && after.length === 0 && !(opts.keepEmptyEvents ?? []).includes(event)) out = edit(out, ["hooks", event], undefined, fmt);
  }
  const afterHooks = parseSettings(out).hooks;
  if (!opts.keepEmptyHooksKey && afterHooks && typeof afterHooks === "object" && Object.keys(afterHooks).length === 0) out = edit(out, ["hooks"], undefined, fmt);
  return { text: out, removed };
}

/** Commands currently installed for each event (for doctor's "hooks present and current" check). */
export function hookCommands(text: string | null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const hooks = parseSettings(text).hooks;
  if (!hooks || typeof hooks !== "object") return out;
  for (const [event, list] of Object.entries<any>(hooks)) {
    if (!Array.isArray(list)) continue;
    out.set(event, list.flatMap((g: any) => (Array.isArray(g?.hooks) ? g.hooks.map((h: any) => h?.command).filter((c: unknown) => typeof c === "string") : [])));
  }
  return out;
}

/** Set env keys (only those whose value differs). Returns the new text and the keys written. */
export function setEnv(text: string | null, kv: Record<string, string>): { text: string; changed: string[] } {
  let out = baseText(text);
  const fmt = detectFormatting(text);
  const doc = parseSettings(out);
  if (doc.env !== undefined && (doc.env === null || typeof doc.env !== "object" || Array.isArray(doc.env))) throw new SettingsEditError("refusing to edit settings: 'env' is not an object");
  const changed: string[] = [];
  for (const [k, v] of Object.entries(kv)) {
    if (doc.env?.[k] === v) continue;
    out = edit(out, ["env", k], v, fmt);
    changed.push(k);
  }
  return { text: out, changed };
}

/**
 * Remove env keys we own: a key is removed only while its current value still
 * hashes to what we wrote, so a value the user changed is preserved. `env`
 * itself is dropped only if it is empty and did not exist before we wrote it.
 */
export function removeEnv(text: string | null, ownedFps: Record<string, string>, opts: { keepEmptyEnvKey: boolean }): { text: string | null; removed: string[]; preserved: string[] } {
  if (text == null) return { text: null, removed: [], preserved: [] };
  const fmt = detectFormatting(text);
  let out = text;
  const env = parseSettings(out).env;
  const removed: string[] = [];
  const preserved: string[] = [];
  if (env && typeof env === "object" && !Array.isArray(env)) {
    for (const [k, fp] of Object.entries(ownedFps)) {
      if (!(k in env)) continue;
      if (typeof env[k] === "string" && sha256(env[k]) === fp) {
        out = edit(out, ["env", k], undefined, fmt);
        removed.push(k);
      } else preserved.push(k);
    }
  }
  const after = parseSettings(out).env;
  if (!opts.keepEmptyEnvKey && after && typeof after === "object" && Object.keys(after).length === 0) out = edit(out, ["env"], undefined, fmt);
  return { text: out, removed, preserved };
}

/** True when a document has no keys at all (used to delete a file we created and emptied). */
export function isEmptyDocument(text: string | null): boolean {
  if (text == null) return true;
  return Object.keys(parseSettings(text)).length === 0;
}
