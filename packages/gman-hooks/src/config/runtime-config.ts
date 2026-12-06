// Typed configuration resolver. Produces two independent, immutable results:
//   CaptureConfig  — always constructible; capture must never be blocked by delivery.
//   DeliveryConfig — ready(target) | paused(closed reason code).
// Credential + gateway resolve once at startup. A restart re-resolves.

import { resolvePaths, DEFAULT_LIMITS, cloudForwardingEnabled, type GmanPaths, type Limits } from "../config";
import { type IngestTarget } from "../delivery/ingest-client";
import { validateGatewayOrigin } from "./gateway-origin";
import {
  StaticCredentialProvider,
  EnvCredentialProvider,
  FileCredentialProvider,
  resolveCredential,
  type CredSource,
} from "../credentials/provider";

/** Closed set of delivery pause reasons — enum only, never raw exception text. */
export type PauseReason =
  | "credential_missing"
  | "credential_invalid_shape"
  | "credential_file_unsafe_permissions"
  | "credential_file_symlink"
  | "credential_file_malformed"
  | "credential_file_too_large"
  | "credential_provider_error"
  | "gateway_url_invalid"
  | "gateway_url_insecure"
  | "gateway_url_not_origin"
  | "cloud_forwarding_disabled"
  | "credential_rejected_401"
  | "credential_rejected_403";

/** The complete, recognized set of pause reasons. Anything else (corrupt / future) is "unknown". */
export const KNOWN_PAUSE_REASONS: ReadonlySet<string> = new Set<PauseReason>([
  "credential_missing",
  "credential_invalid_shape",
  "credential_file_unsafe_permissions",
  "credential_file_symlink",
  "credential_file_malformed",
  "credential_file_too_large",
  "credential_provider_error",
  "gateway_url_invalid",
  "gateway_url_insecure",
  "gateway_url_not_origin",
  "cloud_forwarding_disabled",
  "credential_rejected_401",
  "credential_rejected_403",
]);

/** Reasons a restart may clear when its own corrective condition holds. */
export const RESTART_CLEARABLE: ReadonlySet<PauseReason> = new Set<PauseReason>([
  "credential_missing",
  "credential_invalid_shape",
  "credential_file_unsafe_permissions",
  "credential_file_symlink",
  "credential_file_malformed",
  "credential_file_too_large",
  "credential_provider_error",
  "credential_rejected_401",
  "credential_rejected_403",
]);

/** Safe default target: loopback (passes the delivery gate, no external exposure). */
export const DEFAULT_GATEWAY_URL = "http://127.0.0.1:9999";

export interface CaptureConfig {
  paths: GmanPaths;
  limits: Limits;
  receiverPort?: number;
  localSecret?: string;
}

export type DeliveryConfig =
  | {
      status: "ready";
      target: IngestTarget;
      credentialId?: string;
      keyPrefix?: string;
      source?: CredSource;
      /** Deliver to the local file sink instead of `target` (local-only mode; `target` is unused). */
      sink?: "local-file";
      /**
       * Durable forwarding consent was resolved by the caller (the recorder's consent
       * file). The worker then permits the external target the same way the
       * GMAN_ENABLE_CLOUD_FORWARDING=1 env flag does.
       */
      cloudConsent?: boolean;
      /**
       * Several destinations at once, each with its own progress in the outbox.
       * When present, `sink` is ignored and `target`/credential serve the gateway
       * sink, if one is listed.
       */
      sinks?: ResolvedSink[];
      /** The sink that progress lines written before `sinks` existed belong to. */
      legacySink?: string;
    }
  | { status: "paused"; reason: PauseReason };

/**
 * One configured destination, resolved by the caller at startup. Secrets (the
 * Postgres URL) live only in this in-memory value, never in heartbeat/state.
 * "unavailable" is a configured sink that can't be built right now; its worker
 * pauses with `reason` so the problem is visible and other sinks carry on.
 */
export type ResolvedSink =
  | { id: string; type: "file" }
  | { id: string; type: "gateway" }
  | { id: string; type: "postgres"; url: string; schema: string }
  | { id: string; type: "unavailable"; reason: string };

export interface ResolveOptions {
  targetArg?: string; // --target
  runtimeKey?: string; // explicit runtime/embedding credential
}

type GatewayResult = { url: string; klass: "loopback" | "external" } | { error: PauseReason };

/** Gateway URL is security configuration — validated through the one shared origin validator. */
export function resolveGatewayUrl(opts: ResolveOptions, env: NodeJS.ProcessEnv): GatewayResult {
  const raw = opts.targetArg ?? env.GMAN_GATEWAY_URL ?? DEFAULT_GATEWAY_URL;
  const v = validateGatewayOrigin(raw);
  if ("error" in v) return { error: v.error };
  if (v.klass === "external" && !cloudForwardingEnabled(env)) return { error: "cloud_forwarding_disabled" };
  return { url: v.origin, klass: v.klass };
}

/** Resolve the delivery configuration (fail closed; capture is resolved separately). */
export function resolveDeliveryConfig(opts: ResolveOptions, env: NodeJS.ProcessEnv, paths: GmanPaths): DeliveryConfig {
  const gw = resolveGatewayUrl(opts, env);
  if ("error" in gw) return { status: "paused", reason: gw.error };

  const cred = resolveCredential([
    new StaticCredentialProvider(opts.runtimeKey),
    new EnvCredentialProvider(env),
    new FileCredentialProvider(paths.credentials),
  ]);

  if (cred.status === "invalid" || cred.status === "error") return { status: "paused", reason: cred.reason };
  if (cred.status === "absent") {
    if (gw.klass === "external") return { status: "paused", reason: "credential_missing" };
    return { status: "ready", target: { baseUrl: gw.url } }; // loopback permitted without a Bearer
  }
  return {
    status: "ready",
    target: { baseUrl: gw.url, apiKey: cred.apiKey },
    credentialId: cred.credentialId,
    keyPrefix: cred.keyPrefix,
    source: cred.source,
  };
}

export interface RuntimeConfig {
  capture: CaptureConfig;
  delivery: DeliveryConfig;
}

export function resolveRuntimeConfig(
  opts: ResolveOptions,
  env: NodeJS.ProcessEnv = process.env,
  paths: GmanPaths = resolvePaths(),
  limits: Limits = DEFAULT_LIMITS,
  captureExtras: { receiverPort?: number; localSecret?: string } = {}
): RuntimeConfig {
  return {
    capture: { paths, limits, receiverPort: captureExtras.receiverPort, localSecret: captureExtras.localSecret },
    delivery: resolveDeliveryConfig(opts, env, paths),
  };
}
