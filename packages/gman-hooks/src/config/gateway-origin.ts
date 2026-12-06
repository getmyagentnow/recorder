// The one shared, pure gateway-origin validator. A gateway target is
// security configuration, not an arbitrary URL: it must be an http/https,
// origin-only URL (no userinfo/query/fragment, path empty or "/"), and an
// External origin must be https. Both the hooks delivery config and the recorder
// delivery-target config validate through this single function — never a second
// ad-hoc regex.
export type TargetClass = "loopback" | "external";
export type GatewayOriginError = "gateway_url_invalid" | "gateway_url_not_origin" | "gateway_url_insecure";
export type GatewayOrigin = { origin: string; klass: TargetClass };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost", "[::1]"]);

/** Classify a hostname strictly (loopback vs external) — no caller assertion is trusted. */
export function classifyHost(host: string): TargetClass {
  const isV4Loopback = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  return LOOPBACK_HOSTS.has(host) || isV4Loopback ? "loopback" : "external";
}

/** Validate a gateway origin; returns the normalized origin + class, or a typed error. */
export function validateGatewayOrigin(raw: unknown): GatewayOrigin | { error: GatewayOriginError } {
  if (typeof raw !== "string" || raw.length === 0) return { error: "gateway_url_invalid" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: "gateway_url_invalid" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { error: "gateway_url_invalid" };
  if (!url.hostname) return { error: "gateway_url_invalid" };
  // Origin-only: no userinfo, query, or fragment; path empty or "/".
  if (url.username || url.password || url.search || url.hash || !(url.pathname === "" || url.pathname === "/")) {
    return { error: "gateway_url_not_origin" };
  }
  const klass = classifyHost(url.hostname);
  if (klass === "external" && url.protocol !== "https:") return { error: "gateway_url_insecure" };
  return { origin: url.origin, klass };
}
