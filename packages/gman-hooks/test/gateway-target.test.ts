// Gateway target validation (security config) + absent-credential + cloud-gate cases.

import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveGatewayUrl, resolveDeliveryConfig, resolvePaths, DEFAULT_GATEWAY_URL } from "../src";

let root: string;
beforeEach(() => (root = fs.mkdtempSync(path.join(os.tmpdir(), "gman-gw-"))));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const VALID = "gman_dev_sk_" + "0".repeat(32);
const FLAG_ON = { GMAN_ENABLE_CLOUD_FORWARDING: "1" } as any;
const err = (r: ReturnType<typeof resolveGatewayUrl>) => ("error" in r ? r.error : undefined);

describe("gateway URL validation", () => {
  it("precedence: --target > GMAN_GATEWAY_URL > default", () => {
    const a = resolveGatewayUrl({ targetArg: "http://127.0.0.1:1" }, { GMAN_GATEWAY_URL: "http://127.0.0.1:2" } as any);
    expect("url" in a && a.url).toBe("http://127.0.0.1:1");
    const b = resolveGatewayUrl({}, { GMAN_GATEWAY_URL: "http://127.0.0.1:2" } as any);
    expect("url" in b && b.url).toBe("http://127.0.0.1:2");
    const c = resolveGatewayUrl({}, {} as any);
    expect("url" in c && c.url).toBe(new URL(DEFAULT_GATEWAY_URL).origin);
  });

  it("malformed → gateway_url_invalid", () => {
    expect(err(resolveGatewayUrl({ targetArg: "not-a-url" }, FLAG_ON))).toBe("gateway_url_invalid");
  });

  it("external HTTP → gateway_url_insecure (even with the flag on)", () => {
    expect(err(resolveGatewayUrl({ targetArg: "http://gw.example.com" }, FLAG_ON))).toBe("gateway_url_insecure");
  });

  it("external HTTPS + flag off → cloud_forwarding_disabled", () => {
    expect(err(resolveGatewayUrl({ targetArg: "https://gw.example.com" }, {} as any))).toBe("cloud_forwarding_disabled");
  });

  it("external HTTPS + flag on → allowed (origin-only)", () => {
    const r = resolveGatewayUrl({ targetArg: "https://gw.example.com" }, FLAG_ON);
    expect("url" in r && r.url).toBe("https://gw.example.com");
  });

  it("non-origin URLs rejected: userinfo / path / query / fragment", () => {
    expect(err(resolveGatewayUrl({ targetArg: "https://user:pass@gw.example.com" }, FLAG_ON))).toBe("gateway_url_not_origin");
    expect(err(resolveGatewayUrl({ targetArg: "https://gw.example.com/ingest" }, FLAG_ON))).toBe("gateway_url_not_origin");
    expect(err(resolveGatewayUrl({ targetArg: "https://gw.example.com/?q=1" }, FLAG_ON))).toBe("gateway_url_not_origin");
    expect(err(resolveGatewayUrl({ targetArg: "https://gw.example.com/#f" }, FLAG_ON))).toBe("gateway_url_not_origin");
  });

  it("loopback HTTP allowed while the cloud flag is off", () => {
    const r = resolveGatewayUrl({ targetArg: "http://127.0.0.1:9999" }, {} as any);
    expect("url" in r && r.url).toBe("http://127.0.0.1:9999");
  });
});

describe("delivery config — absent-credential & cloud-gate cases", () => {
  const paths = () => resolvePaths(root);
  it("external target + absent credential → paused(credential_missing)", () => {
    const d = resolveDeliveryConfig({ targetArg: "https://gw.example.com" }, FLAG_ON, paths());
    expect(d.status).toBe("paused");
    if (d.status === "paused") expect(d.reason).toBe("credential_missing");
  });
  it("loopback + absent credential → ready without a Bearer (no apiKey)", () => {
    const d = resolveDeliveryConfig({ targetArg: "http://127.0.0.1:9999" }, {} as any, paths());
    expect(d.status).toBe("ready");
    if (d.status === "ready") { expect(d.target.baseUrl).toBe("http://127.0.0.1:9999"); expect(d.target.apiKey).toBeUndefined(); }
  });
  it("external HTTPS + valid credential + flag on → ready with Bearer + credentialId/keyPrefix", () => {
    const d = resolveDeliveryConfig({ targetArg: "https://gw.example.com", runtimeKey: VALID }, FLAG_ON, paths());
    expect(d.status).toBe("ready");
    if (d.status === "ready") { expect(d.target.apiKey).toBe(VALID); expect(d.source).toBe("runtime"); expect(d.keyPrefix).toBe("00000000"); }
  });
  it("external HTTP → paused(gateway_url_insecure) regardless of a valid credential", () => {
    const d = resolveDeliveryConfig({ targetArg: "http://gw.example.com", runtimeKey: VALID }, FLAG_ON, paths());
    expect(d.status).toBe("paused");
    if (d.status === "paused") expect(d.reason).toBe("gateway_url_insecure");
  });
  it("external HTTPS + flag off → paused(cloud_forwarding_disabled); a credential change alone stays paused", () => {
    const off = resolveDeliveryConfig({ targetArg: "https://gw.example.com", runtimeKey: VALID }, {} as any, paths());
    expect(off.status).toBe("paused");
    if (off.status === "paused") expect(off.reason).toBe("cloud_forwarding_disabled");
    const stillOff = resolveDeliveryConfig({ targetArg: "https://gw.example.com", runtimeKey: "gman_dev_sk_" + "2".repeat(32) }, {} as any, paths());
    expect(stillOff.status).toBe("paused"); // flag still the gate, not the credential
  });
});
