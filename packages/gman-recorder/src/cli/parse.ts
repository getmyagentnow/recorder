// A pure command parser. It produces a fully-validated
// execution plan {op, mutatesState, stdinMode, ...} before any filesystem or
// stdin access, so an invalid or read-only command never creates state or reads
// input, and only the exact `auth login --stdin` plan reads stdin. Grammar is
// exact: unknown flags, extra arguments, and duplicate flags are all rejected.
export type StdinMode = "none" | "required" | "prompt";

export type Op =
  | "help"
  | "version"
  | "status"
  | "doctor"
  | "install"
  | "uninstall"
  | "hook"
  | "pipeline"
  | "start"
  | "stop"
  | "restart"
  | "daemon-child"
  | "rotate-secret"
  | "auth-login"
  | "auth-logout"
  | "auth-status"
  | "forwarding-set"
  | "forwarding-status"
  | "init"
  | "open"
  | "last"
  | "delivery-target"
  | "delivery-resume"
  | "delivery-status"
  | "sinks-list"
  | "sinks-add"
  | "sinks-remove"
  | "sinks-test"
  | "sinks-migrate"
  | "sinks-sql"
  | "pending";

export interface Plan {
  op: Op;
  mutatesState: boolean; // true → an approved mutating handler; only these ensureLayout()
  stdinMode: StdinMode; // only "required" reads stdin
  json?: boolean;
  forwardingEnable?: boolean;
  purge?: boolean;
  hookEvent?: string;
  pipelineMode?: "once" | "drain";
  foreground?: boolean;
  newPort?: boolean;
  daemonNonce?: string;
  rotateMode?: "stage" | "finalize" | "status";
  probe?: boolean;
  verbose?: boolean;
  md?: boolean;
  pendingVerb?: string;
  helpExitOk?: boolean; // explicit `help` → exit 0; no-args → usage (exit 2)
  // init
  userScope?: boolean;
  noOtel?: boolean;
  noStart?: boolean;
  yes?: boolean;
  cloud?: boolean;
  gateway?: string;
  // uninstall
  all?: boolean;
  // open
  sessionArg?: string;
  noOpen?: boolean;
  // delivery target
  targetArg?: string;
  // sinks
  sinkId?: string;
  sinkType?: "postgres" | "file" | "gateway";
  schema?: string;
  urlEnv?: string;
  noTest?: boolean;
  fromVersion?: number;
  // open
  fromSink?: string;
}

export interface ParseError {
  error: string;
}

export function isParseError(x: Plan | ParseError): x is ParseError {
  return (x as ParseError).error !== undefined;
}


const count = (tokens: string[], flag: string): number => tokens.filter((t) => t === flag).length;

export function parseCommand(argv: string[]): Plan | ParseError {
  const [verb, ...rest] = argv;
  switch (verb) {
    case undefined:
      return { op: "help", mutatesState: false, stdinMode: "none", helpExitOk: false };
    case "help":
    case "--help":
    case "-h":
      if (rest.length) return { error: "usage: gman help" };
      return { op: "help", mutatesState: false, stdinMode: "none", helpExitOk: true };

    case "version":
    case "--version": {
      if (count(rest, "--json") > 1 || rest.some((t) => t !== "--json")) return { error: "usage: gman version [--json]" };
      return { op: "version", mutatesState: false, stdinMode: "none", json: rest.includes("--json") };
    }

    case "status": {
      if (count(rest, "--json") > 1 || rest.some((t) => t !== "--json")) return { error: "usage: gman status [--json]" };
      return { op: "status", mutatesState: false, stdinMode: "none", json: rest.includes("--json") };
    }

    case "doctor": {
      const ok = ["--probe", "--verbose"];
      if (ok.some((f) => count(rest, f) > 1) || rest.some((t) => !ok.includes(t))) return { error: "usage: gman doctor [--verbose] [--probe]" };
      return { op: "doctor", mutatesState: false, stdinMode: "none", probe: rest.includes("--probe"), verbose: rest.includes("--verbose") };
    }

    case "last": {
      const ok = ["--md", "--json"];
      if (ok.some((f) => count(rest, f) > 1) || rest.some((t) => !ok.includes(t)) || rest.length > 1) return { error: "usage: gman last [--md | --json]" };
      return { op: "last", mutatesState: false, stdinMode: "none", md: rest.includes("--md"), json: rest.includes("--json") };
    }

    case "install": {
      if (count(rest, "--new-port") > 1 || rest.some((t) => t !== "--new-port")) return { error: "usage: gman install [--new-port]" };
      // install creates the managed home → the mutating-plan ensureLayout() gate.
      return { op: "install", mutatesState: true, stdinMode: "none", newPort: rest.includes("--new-port") };
    }

    case "start": {
      if (count(rest, "--foreground") > 1 || rest.some((t) => t !== "--foreground")) return { error: "usage: gman start [--foreground]" };
      return { op: "start", mutatesState: false, stdinMode: "none", foreground: rest.includes("--foreground") };
    }

    case "stop": {
      if (rest.length) return { error: "usage: gman stop" };
      return { op: "stop", mutatesState: false, stdinMode: "none" };
    }

    case "restart": {
      if (rest.length) return { error: "usage: gman restart" };
      return { op: "restart", mutatesState: false, stdinMode: "none" };
    }

    case "rotate-secret": {
      const flags = rest.filter((t) => t === "--finalize" || t === "--status");
      if (flags.length !== rest.length || rest.length > 1) return { error: "usage: gman rotate-secret [--finalize | --status]" };
      return { op: "rotate-secret", mutatesState: false, stdinMode: "none", rotateMode: rest.includes("--finalize") ? "finalize" : rest.includes("--status") ? "status" : "stage" };
    }

    case "__daemon": {
      // Hidden internal verb (detached handoff). Refused without a nonce; the
      // handler additionally refuses without a valid single-use startup record.
      if (rest.length !== 1 || !/^[0-9a-f]+$/.test(rest[0])) return { error: "unknown command: __daemon" };
      return { op: "daemon-child", mutatesState: false, stdinMode: "none", daemonNonce: rest[0] };
    }

    case "uninstall": {
      const ok = ["--purge", "--all"];
      if (rest.some((t) => !ok.includes(t)) || ok.some((f) => count(rest, f) > 1)) return { error: "usage: gman uninstall [--all] [--purge]" };
      // uninstall removes-if-present; an absent home is a no-op, so it never ensureLayout()s.
      return { op: "uninstall", mutatesState: false, stdinMode: "none", purge: rest.includes("--purge"), all: rest.includes("--all") };
    }

    case "init": {
      const usage = { error: "usage: gman init [--user] [--no-otel] [--no-start] [--yes] [--cloud [--key-stdin] [--gateway <https-origin>]]" };
      const bool = ["--user", "--no-otel", "--no-start", "--yes", "-y", "--cloud", "--key-stdin"];
      let gateway: string | undefined;
      const seen = new Set<string>();
      for (let i = 0; i < rest.length; i++) {
        const t = rest[i];
        if (t === "--gateway") {
          if (gateway !== undefined || i + 1 >= rest.length) return usage;
          gateway = rest[++i];
          continue;
        }
        if (!bool.includes(t) || seen.has(t)) return usage;
        seen.add(t);
      }
      const cloud = seen.has("--cloud");
      if ((seen.has("--key-stdin") || gateway !== undefined) && !cloud) return usage;
      return {
        op: "init",
        mutatesState: true,
        stdinMode: seen.has("--key-stdin") ? "required" : "none",
        userScope: seen.has("--user"),
        noOtel: seen.has("--no-otel"),
        noStart: seen.has("--no-start"),
        yes: seen.has("--yes") || seen.has("-y"),
        cloud,
        ...(gateway !== undefined ? { gateway } : {}),
      };
    }

    case "open": {
      const usage = { error: "usage: gman open [<session-id>] [--from <sink>] [--json] [--no-open]" };
      let sessionArg: string | undefined;
      let fromSink: string | undefined;
      const flags = ["--json", "--no-open"];
      for (let i = 0; i < rest.length; i++) {
        const t = rest[i];
        if (flags.includes(t)) continue;
        if (t === "--from") {
          if (fromSink !== undefined || i + 1 >= rest.length) return usage;
          fromSink = rest[++i];
          continue;
        }
        if (t.startsWith("-") || sessionArg !== undefined || !/^[0-9A-Za-z-]{4,64}$/.test(t)) return usage;
        sessionArg = t;
      }
      if (flags.some((f) => count(rest, f) > 1)) return usage;
      return { op: "open", mutatesState: false, stdinMode: "none", json: rest.includes("--json"), noOpen: rest.includes("--no-open"), ...(sessionArg ? { sessionArg } : {}), ...(fromSink ? { fromSink } : {}) };
    }

    case "sinks": {
      const usage = {
        error:
          "usage: gman sinks <list | add postgres <name> [--url-stdin] [--schema <name>] [--url-env <VAR>] [--no-test] | add file <name> | add gateway <name> | remove <name> | test <name> | migrate <name> [--yes] | sql (<name> | --schema <name>) [--from <version>]>",
      };
      const [sub, ...args] = rest;
      const opts = (allowed: string[], valued: string[]) => {
        const flags = new Set<string>();
        const values: Record<string, string> = {};
        const positional: string[] = [];
        for (let i = 0; i < args.length; i++) {
          const t = args[i];
          if (valued.includes(t)) {
            if (values[t] !== undefined || i + 1 >= args.length) return null;
            values[t] = args[++i];
          } else if (allowed.includes(t)) {
            if (flags.has(t)) return null;
            flags.add(t);
          } else if (t.startsWith("-")) return null;
          else positional.push(t);
        }
        return { flags, values, positional };
      };
      if (sub === "list" && args.length === 0) return { op: "sinks-list", mutatesState: false, stdinMode: "none" };
      if (sub === "add") {
        const o = opts(["--url-stdin", "--no-test"], ["--schema", "--url-env"]);
        if (!o || o.positional.length !== 2) return usage;
        const [type, sinkId] = o.positional;
        if (type === "file" || type === "gateway") {
          if (o.flags.size || Object.keys(o.values).length) return usage;
          return { op: "sinks-add", mutatesState: true, stdinMode: "none", sinkType: type, sinkId };
        }
        if (type !== "postgres") return usage;
        return {
          op: "sinks-add",
          mutatesState: true,
          stdinMode: o.flags.has("--url-stdin") ? "required" : "prompt",
          sinkType: "postgres",
          sinkId,
          noTest: o.flags.has("--no-test"),
          ...(o.values["--schema"] ? { schema: o.values["--schema"] } : {}),
          ...(o.values["--url-env"] ? { urlEnv: o.values["--url-env"] } : {}),
        };
      }
      if ((sub === "remove" || sub === "test") && args.length === 1 && !args[0].startsWith("-")) return { op: sub === "remove" ? "sinks-remove" : "sinks-test", mutatesState: sub === "remove", stdinMode: "none", sinkId: args[0] };
      if (sub === "migrate") {
        const o = opts(["--yes", "-y"], []);
        if (!o || o.positional.length !== 1) return usage;
        return { op: "sinks-migrate", mutatesState: false, stdinMode: "none", sinkId: o.positional[0], yes: o.flags.has("--yes") || o.flags.has("-y") };
      }
      if (sub === "sql") {
        const o = opts([], ["--schema", "--from"]);
        if (!o || o.positional.length > 1 || (o.positional.length === 1) === (o.values["--schema"] !== undefined)) return usage;
        const from = o.values["--from"];
        if (from !== undefined && !/^\d{1,4}$/.test(from)) return usage;
        return { op: "sinks-sql", mutatesState: false, stdinMode: "none", ...(o.positional[0] ? { sinkId: o.positional[0] } : { schema: o.values["--schema"] }), ...(from !== undefined ? { fromVersion: Number(from) } : {}) };
      }
      return usage;
    }

    case "delivery": {
      const [sub, ...args] = rest;
      if (sub === "target" && args.length === 1) return { op: "delivery-target", mutatesState: true, stdinMode: "none", targetArg: args[0] };
      if (sub === "resume" && args.length === 0) return { op: "delivery-resume", mutatesState: false, stdinMode: "none" };
      if (sub === "status" && args.length === 0) return { op: "delivery-status", mutatesState: false, stdinMode: "none" };
      return { error: "usage: gman delivery <target <https-origin|local> | resume | status>" };
    }

    case "hook": {
      // The host-invoked capture writer. Exactly one event token; never creates
      // the managed home (a stray hook on an uninstalled machine is a no-op).
      if (rest.length !== 1 || rest[0].startsWith("-")) return { error: "usage: gman hook <event>" };
      return { op: "hook", mutatesState: false, stdinMode: "none", hookEvent: rest[0] };
    }

    case "pipeline": {
      const flags = rest.filter((t) => t === "--once" || t === "--drain");
      if (flags.length !== rest.length || count(rest, "--once") > 1 || count(rest, "--drain") > 1 || (rest.includes("--once") && rest.includes("--drain"))) {
        return { error: "usage: gman pipeline [--once | --drain]" };
      }
      return { op: "pipeline", mutatesState: false, stdinMode: "none", pipelineMode: rest.includes("--drain") ? "drain" : "once" };
    }

    case "auth": {
      const [sub, ...flags] = rest;
      if (sub === "login") {
        if (count(flags, "--stdin") > 1 || flags.some((t) => t !== "--stdin")) return { error: "usage: gman auth login [--stdin]" };
        const stdin = flags.includes("--stdin");
        // login mutates → the only handler (besides forwarding-set) that ensureLayout()s.
        return { op: "auth-login", mutatesState: true, stdinMode: stdin ? "required" : "prompt" };
      }
      if (sub === "logout") {
        if (flags.length) return { error: "usage: gman auth logout" };
        // logout removes-if-present; an absent home is a no-op, so it never ensureLayout()s.
        return { op: "auth-logout", mutatesState: false, stdinMode: "none" };
      }
      if (sub === "status") {
        if (flags.length) return { error: "usage: gman auth status" };
        return { op: "auth-status", mutatesState: false, stdinMode: "none" };
      }
      return { error: "usage: gman auth <login [--stdin] | logout | status>" };
    }

    case "forwarding": {
      const [sub, ...extra] = rest;
      if (extra.length || (sub !== "enable" && sub !== "disable" && sub !== "status")) return { error: "usage: gman forwarding <enable | disable | status>" };
      if (sub === "status") return { op: "forwarding-status", mutatesState: false, stdinMode: "none" };
      return { op: "forwarding-set", mutatesState: true, stdinMode: "none", forwardingEnable: sub === "enable" };
    }

    default:
      return { error: `unknown command: ${verb}` };
  }
}
