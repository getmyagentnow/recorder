// POSIX shell quoting for hook command strings. A hook
// command is a single string the host runs through a shell, so every argv token
// (notably an absolute launcher path that may contain spaces or shell
// metacharacters) must be serialized safely — never a bare space-join.
const SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** Quote one argument for POSIX sh: safe tokens pass through; everything else is single-quoted. */
export function shellQuote(arg: string): string {
  if (arg.length === 0) return "''";
  if (SAFE.test(arg)) return arg;
  // wrap in single quotes; an embedded ' becomes '\'' (close, escaped quote, reopen).
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

/** Serialize an argv into one shell-safe command string. */
export function shellJoin(argv: string[]): string {
  return argv.map(shellQuote).join(" ");
}
