#!/usr/bin/env node
// The real `gman` executable entrypoint. It parses the
// command first (pure), then decides side effects from the plan:
//   - an invalid or read-only command creates no state and reads no stdin;
//   - only `auth login --stdin` reads stdin (bounded while streaming);
//   - a hidden interactive prompt requires both stdin and stdout to be a TTY;
//   - only an approved mutating plan calls ensureLayout().
import fs from "node:fs";
import readline from "node:readline";
import { resolveGmanHome, layout, ensureLayout } from "../runtime/paths.ts";
import { defaultRegistry } from "../adapter/registry.ts";
import { execute, EXIT, type CliIO } from "./dispatch.ts";
import { parseCommand, isParseError } from "./parse.ts";

const STDIN_LIMIT = 4098; // matches the credential shape cap (MAX_LEN + framing)

async function readBoundedStdin(limit: number): Promise<string> {
  let total = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    const b = Buffer.from(chunk);
    total += b.length;
    if (total > limit) throw new Error("stdin input exceeds the allowed size");
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Best-effort hidden-TTY secret prompt (no echo). Only offered on a real TTY. */
function promptSecret(label: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    process.stdout.write(label);
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => {};
    rl.question("", (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

function out(s: string): void {
  process.stdout.write(s + "\n");
}
function err(s: string): void {
  process.stderr.write(s + "\n");
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);

  // 1) parse first — no filesystem, no stdin.
  const plan = parseCommand(argv);
  if (isParseError(plan)) {
    err(plan.error);
    return EXIT.USAGE;
  }

  const io: CliIO = { out, err, isStdinTTY: !!process.stdin.isTTY, color: !!process.stdout.isTTY && !process.env.NO_COLOR };

  // The hook plan drains its piped payload itself (bounded prefix, full drain).
  // On a TTY there is no payload — hand it an empty stream so it can never hang.
  if (plan.op === "hook") io.stdinStream = process.stdin.isTTY ? undefined : process.stdin;

  // 2) stdin/TTY gating, decided purely from the plan.
  if (plan.stdinMode === "required") {
    // --stdin is for piped input; an interactive terminal is refused before any
    // read or state creation.
    if (process.stdin.isTTY) {
      err("--stdin requires piped input, not an interactive terminal");
      return EXIT.USAGE;
    }
    try {
      io.stdin = await readBoundedStdin(STDIN_LIMIT);
    } catch (e) {
      err(`error: ${e instanceof Error ? e.message : e}`);
      return EXIT.ERROR;
    }
  } else if (plan.stdinMode === "prompt") {
    // A hidden prompt is only meaningful on a real interactive terminal.
    if (process.stdin.isTTY && process.stdout.isTTY) io.promptSecret = promptSecret;
    else {
      err(plan.op === "sinks-add" ? "pipe the connection string with --url-stdin, or run this in a terminal" : "interactive login requires a TTY; use --stdin for non-interactive enrollment");
      return EXIT.USAGE;
    }
  }

  if (plan.op === "sinks-migrate" && process.stdin.isTTY && process.stdout.isTTY) {
    io.confirm = (q) =>
      new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(q, (a) => {
          rl.close();
          resolve(!/^\s*n/i.test(a));
        });
      });
  }

  // `init` asks once before writing settings, only on a real terminal.
  if (plan.op === "init" && process.stdin.isTTY && process.stdout.isTTY) {
    io.confirm = (q) =>
      new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(q, (a) => {
          rl.close();
          resolve(!/^\s*n/i.test(a));
        });
      });
    if (plan.cloud && plan.stdinMode !== "required") io.promptSecret = promptSecret;
  }

  // 3) Only an approved mutating plan may create the managed home.
  const root = resolveGmanHome(process.env);
  const L = plan.mutatesState ? ensureLayout(root) : layout(root);

  return execute(plan, { L, env: process.env, registry: defaultRegistry(), io, cwd: process.cwd(), selfArtifact: selfArtifact() });
}

/** The running bundle's real path (npx runs us through a symlink in its cache). */
function selfArtifact(): string | undefined {
  const p = process.argv[1];
  if (!p) return undefined;
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    err(`fatal: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
