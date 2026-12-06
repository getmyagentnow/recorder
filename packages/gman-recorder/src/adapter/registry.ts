// Internal, versioned adapter registry. Claude Code
// is the only first adapter, registered behind this internal interface. An
// unsupported adapter resolves to an explicit, non-fatal result (never a throw or
// a crash). There is no public plugin API: the registry is internal to the
// recorder and cannot be extended by third-party code at runtime.
export const ACTIVITY_CONTRACT = "gman.activity.v1";
/** The internal adapter-interface version. Bumped when the behavioral contract changes. */
export const ADAPTER_INTERFACE_VERSION = 1 as const;

export interface AgentAdapter {
  id: string; // stable adapter id, e.g. "claude-code"
  displayName: string;
  observedVersion: string; // the observed host version, e.g. "observed-2.1.167"
  activityContract: string; // the activity contract this adapter emits
  /** Which internal adapter-interface version this adapter implements. */
  interfaceVersion: number;
  // ---- behavioral contract (invoked by lifecycle wiring; not a public plugin API) ----
  /** The exact argv the host's hook should invoke, given the managed launcher path. */
  hookInvocation(launcherPath: string): string[];
  /** The relative settings file this adapter's host loads a secret header from. */
  settingsRelPath(): string;
}

export type AdapterResolution =
  | { supported: true; adapter: AgentAdapter }
  | { supported: false; id: string; reason: string };

export const CLAUDE_CODE_ADAPTER: AgentAdapter = Object.freeze({
  id: "claude-code",
  displayName: "Claude Code",
  observedVersion: "observed-2.1.167",
  activityContract: ACTIVITY_CONTRACT,
  interfaceVersion: ADAPTER_INTERFACE_VERSION,
  hookInvocation(launcherPath: string): string[] {
    return [launcherPath, "hook"];
  },
  settingsRelPath(): string {
    return ".claude/settings.local.json";
  },
});

export class AdapterRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();
  private defaultId: string | null = null;

  register(a: AgentAdapter, opts: { asDefault?: boolean } = {}): void {
    if (!a?.id) throw new Error("adapter must have an id");
    if (a.interfaceVersion !== ADAPTER_INTERFACE_VERSION) throw new Error(`adapter '${a.id}' implements interface v${a.interfaceVersion}, expected v${ADAPTER_INTERFACE_VERSION}`);
    if (typeof a.hookInvocation !== "function" || typeof a.settingsRelPath !== "function") throw new Error(`adapter '${a.id}' does not implement the behavioral contract`);
    if (this.adapters.has(a.id)) throw new Error(`adapter already registered: ${a.id}`);
    this.adapters.set(a.id, Object.freeze({ ...a }));
    if (opts.asDefault || this.defaultId === null) this.defaultId = a.id;
  }

  /** Resolve an adapter by id; an unknown id is explicit + non-fatal (never throws). */
  resolve(id: string): AdapterResolution {
    const a = this.adapters.get(id);
    if (a) return { supported: true, adapter: a };
    return { supported: false, id, reason: `no adapter is registered for '${id}' (unsupported — non-fatal)` };
  }

  list(): AgentAdapter[] {
    return [...this.adapters.values()];
  }

  default(): AgentAdapter {
    if (!this.defaultId) throw new Error("no default adapter registered");
    return this.adapters.get(this.defaultId)!;
  }
}

/** The recorder's built-in registry: Claude Code only, as the default first adapter. */
export function defaultRegistry(): AdapterRegistry {
  const r = new AdapterRegistry();
  r.register(CLAUDE_CODE_ADAPTER, { asDefault: true });
  return r;
}
