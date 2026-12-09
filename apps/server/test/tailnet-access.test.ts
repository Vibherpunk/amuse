import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { parseAllowedHosts, parseBooleanEnv, validateTailnetBindIp } from "../src/lib/config";
import {
  hasTailscaleFunnelHeader,
  isPublicClientIp,
  isSameOriginHost,
  isTailnetDnsHost,
  isTailnetHost,
  isTailnetIp,
  normalizeHostHeader,
} from "../src/lib/tailnet";
import { createLocalOnlyGuard } from "../src/middlewares/owner";

function runGuard(
  guard: ReturnType<typeof createLocalOnlyGuard>,
  opts: {
    host?: string;
    method?: string;
    origin?: string;
    secFetchSite?: string;
    contentType?: string;
    funnelHeader?: string | string[];
    remoteAddress?: string;
  },
) {
  const headers: Record<string, string | string[] | undefined> = {
    host: opts.host,
    origin: opts.origin,
    "sec-fetch-site": opts.secFetchSite,
    "content-type": opts.contentType,
    "tailscale-funnel-request": opts.funnelHeader,
  };
  let statusCode = 200;
  let body: unknown = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    send(payload: unknown) {
      body = payload;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;
  const req = {
    method: opts.method ?? "GET",
    headers,
    socket: { remoteAddress: opts.remoteAddress },
    is(type: string) {
      return (opts.contentType ?? "").toLowerCase().includes(type.toLowerCase());
    },
  } as unknown as Request;
  const next = vi.fn();
  guard(req, res, next);
  return { statusCode, body, calledNext: next.mock.calls.length === 1 };
}

describe("tailnet address, host, and origin helpers", () => {
  it("normalizes IPv4, hostnames, trailing dots, and IPv6 host entries without corrupting IPv6", () => {
    expect(normalizeHostHeader("localhost:3000")).toBe("localhost");
    expect(normalizeHostHeader("100.64.0.10:3001")).toBe("100.64.0.10");
    expect(normalizeHostHeader("My-Box.your-tailnet.ts.net.:8448")).toBe("my-box.your-tailnet.ts.net");
    expect(normalizeHostHeader("[::1]:3000")).toBe("[::1]");
    expect(normalizeHostHeader("[0:0:0:0:0:0:0:1]:3000")).toBe("[::1]");
    expect(normalizeHostHeader("[FD7A:115C:A1E0:0:0:0:0:1234]:3001")).toBe("[fd7a:115c:a1e0::1234]");
    // Unbracketed IPv6 is invalid in an HTTP Host header per RFC 9110, but accepted in AMUSE_ALLOWED_HOSTS.
    expect(normalizeHostHeader("fd7a:115c:a1e0::1234")).toBe("");
    expect(normalizeHostHeader("fd7a:115c:a1e0::1234", { allowUnbracketedIpv6: true })).toBe("[fd7a:115c:a1e0::1234]");
    expect(normalizeHostHeader("::1", { allowUnbracketedIpv6: true })).toBe("[::1]");
    expect(parseAllowedHosts("100.64.0.10:3001, fd7a:115c:a1e0::1234, [fd7a:115c:a1e0::5678]:3001, localhost:99999, localhost:abc, *")).toEqual([
      "100.64.0.10",
      "[fd7a:115c:a1e0::1234]",
      "[fd7a:115c:a1e0::5678]",
    ]);
    expect(parseBooleanEnv(undefined)).toBe(false);
    expect(parseBooleanEnv("0")).toBe(false);
    expect(parseBooleanEnv("1")).toBe(true);
    expect(parseBooleanEnv(" TRUE ")).toBe(true);
  });

  it("classifies Tailscale IPv4 CGNAT, IPv6 ULA, and MagicDNS machine hostnames with strict boundaries", () => {
    expect(isTailnetIp("100.64.0.0")).toBe(true);
    expect(isTailnetIp("100.64.0.10")).toBe(true);
    expect(isTailnetIp("100.127.255.255")).toBe(true);
    expect(isTailnetIp("100.63.255.255")).toBe(false);
    expect(isTailnetIp("100.128.0.0")).toBe(false);
    expect(isTailnetIp("10.0.0.5")).toBe(false);
    expect(isTailnetIp("192.168.1.5")).toBe(false);
    expect(isTailnetIp("127.0.0.1")).toBe(false);
    expect(isTailnetIp("203.0.113.5")).toBe(false);

    expect(isTailnetIp("fd7a:115c:a1e0::1")).toBe(true);
    expect(isTailnetIp("[fd7a:115c:a1e0:ab12::99]")).toBe(true);
    expect(isTailnetIp("fd7a:115c:a1e1::1")).toBe(false);
    expect(isTailnetIp("fe80::1")).toBe(false);
    expect(isTailnetIp("2606:4700:4700::1111")).toBe(false);

    expect(isTailnetDnsHost("my-mac.your-tailnet.ts.net")).toBe(true);
    expect(isTailnetDnsHost("sub.my-mac.your-tailnet.ts.net.")).toBe(true);
    expect(isTailnetDnsHost("ts.net")).toBe(false);
    expect(isTailnetDnsHost("your-tailnet.ts.net")).toBe(false);
    expect(isTailnetDnsHost("evil-ts.net")).toBe(false);
    expect(isTailnetDnsHost("my-mac.your-tailnet.ts.net.evil.example")).toBe(false);

    expect(isTailnetHost("100.64.0.10")).toBe(true);
    expect(isTailnetHost("[fd7a:115c:a1e0::1]")).toBe(true);
    expect(isTailnetHost("my-mac.your-tailnet.ts.net")).toBe(true);
    expect(isTailnetHost("evil.example")).toBe(false);
  });

  it("refuses non-Tailscale AMUSE_TAILNET_IP values at startup", () => {
    expect(validateTailnetBindIp(undefined)).toBeNull();
    expect(validateTailnetBindIp("")).toBeNull();
    expect(validateTailnetBindIp("100.64.0.10")).toBeNull();
    expect(validateTailnetBindIp("[fd7a:115c:a1e0::1]")).toBeNull();
    expect(validateTailnetBindIp("0.0.0.0")).toMatch(/not a Tailscale tailnet address/);
    expect(validateTailnetBindIp("192.168.1.10")).toMatch(/not a Tailscale tailnet address/);
    expect(validateTailnetBindIp("203.0.113.5")).toMatch(/not a Tailscale tailnet address/);
  });

  it("distinguishes public internet client IPs from loopback, Tailscale, and Docker bridge peers", () => {
    expect(isPublicClientIp(undefined)).toBe(false);
    expect(isPublicClientIp("127.0.0.1")).toBe(false);
    expect(isPublicClientIp("::1")).toBe(false);
    expect(isPublicClientIp("::ffff:127.0.0.1")).toBe(false);
    expect(isPublicClientIp("100.64.0.25")).toBe(false);
    expect(isPublicClientIp("::ffff:100.64.0.25")).toBe(false);
    expect(isPublicClientIp("fd7a:115c:a1e0::25")).toBe(false);
    expect(isPublicClientIp("172.18.0.1")).toBe(false);
    expect(isPublicClientIp("192.168.65.1")).toBe(false);
    expect(isPublicClientIp("fe80::1%en0")).toBe(false);

    expect(isPublicClientIp("203.0.113.5")).toBe(true);
    expect(isPublicClientIp("::ffff:203.0.113.5")).toBe(true);
    expect(isPublicClientIp("::ffff:cb00:7105")).toBe(true);
    expect(isPublicClientIp("2606:4700:4700::1111")).toBe(true);
  });

  it("normalizes default scheme ports and IPv6 formatting in same-origin checks", () => {
    expect(isSameOriginHost("https://my-mac.your-tailnet.ts.net", "my-mac.your-tailnet.ts.net:443")).toBe(true);
    expect(isSameOriginHost("https://my-mac.your-tailnet.ts.net:443", "my-mac.your-tailnet.ts.net")).toBe(true);
    expect(isSameOriginHost("https://my-mac.your-tailnet.ts.net:8448", "my-mac.your-tailnet.ts.net:8448")).toBe(true);
    expect(isSameOriginHost("http://100.64.0.10", "100.64.0.10:80")).toBe(true);
    expect(isSameOriginHost("http://100.64.0.10:3001", "100.64.0.10:3001")).toBe(true);
    expect(isSameOriginHost("http://[fd7a:115c:a1e0::1]:3001", "[FD7A:115C:A1E0:0:0:0:0:1]:3001")).toBe(true);

    expect(isSameOriginHost("http://my-mac.your-tailnet.ts.net", "my-mac.your-tailnet.ts.net:443")).toBe(false);
    expect(isSameOriginHost("http://100.64.0.10:3001", "100.64.0.10:3000")).toBe(false);
    expect(isSameOriginHost("null", "100.64.0.10:3001")).toBe(false);
    expect(isSameOriginHost("https://evil.example", "100.64.0.10:3001")).toBe(false);
    expect(isSameOriginHost("https://user@my-mac.your-tailnet.ts.net", "my-mac.your-tailnet.ts.net")).toBe(false);
    expect(isSameOriginHost("https://my-mac.your-tailnet.ts.net/path", "my-mac.your-tailnet.ts.net")).toBe(false);
    expect(isSameOriginHost("file://localhost", "localhost")).toBe(false);
  });

  it("detects Tailscale Funnel headers", () => {
    expect(hasTailscaleFunnelHeader("?1")).toBe(true);
    expect(hasTailscaleFunnelHeader(["?1"])).toBe(true);
    expect(hasTailscaleFunnelHeader(undefined)).toBe(false);
    expect(hasTailscaleFunnelHeader("   ")).toBe(false);
  });
});

describe("localOnlyGuard Tailscale tailnet policy", () => {
  it("stays strictly loopback-only by default when allowTailnet is false", () => {
    const defaultGuard = createLocalOnlyGuard([], { allowTailnet: false });
    expect(runGuard(defaultGuard, { host: "localhost:3000" }).calledNext).toBe(true);
    expect(runGuard(defaultGuard, { host: "127.0.0.1:3001" }).calledNext).toBe(true);
    expect(runGuard(defaultGuard, { host: "[::1]:3001" }).calledNext).toBe(true);

    expect(runGuard(defaultGuard, { host: "100.64.0.10:3001" })).toMatchObject({ statusCode: 403, calledNext: false });
    expect(runGuard(defaultGuard, { host: "[fd7a:115c:a1e0::1]:3001" })).toMatchObject({ statusCode: 403, calledNext: false });
    expect(runGuard(defaultGuard, { host: "my-mac.your-tailnet.ts.net:8448" })).toMatchObject({ statusCode: 403, calledNext: false });
  });

  it("allows Tailscale IPv4, IPv6, and MagicDNS hosts plus same-origin writes when allowTailnet is true", () => {
    const guard = createLocalOnlyGuard([], { allowTailnet: true });

    expect(runGuard(guard, { host: "100.64.0.10:3001", remoteAddress: "100.64.0.99" }).calledNext).toBe(true);
    expect(
      runGuard(guard, {
        host: "100.64.0.10:3001",
        method: "POST",
        origin: "http://100.64.0.10:3001",
        secFetchSite: "same-origin",
        contentType: "application/json",
        remoteAddress: "172.18.0.1",
      }).calledNext,
    ).toBe(true);

    expect(
      runGuard(guard, {
        host: "my-mac.your-tailnet.ts.net:443",
        method: "PATCH",
        origin: "https://my-mac.your-tailnet.ts.net",
        secFetchSite: "same-origin",
        contentType: "application/json",
        remoteAddress: "127.0.0.1",
      }).calledNext,
    ).toBe(true);

    expect(
      runGuard(guard, {
        host: "my-mac.your-tailnet.ts.net:8448",
        method: "POST",
        origin: "https://my-mac.your-tailnet.ts.net:8448",
        secFetchSite: "same-origin",
        contentType: "application/json",
        remoteAddress: "127.0.0.1",
      }).calledNext,
    ).toBe(true);

    expect(
      runGuard(guard, {
        host: "[FD7A:115C:A1E0:0:0:0:0:1]:3001",
        method: "POST",
        origin: "http://[fd7a:115c:a1e0::1]:3001",
        secFetchSite: "same-origin",
        contentType: "application/json",
        remoteAddress: "fd7a:115c:a1e0::2",
      }).calledNext,
    ).toBe(true);

    // Non-tailnet LAN and public hosts stay blocked unless explicitly added to AMUSE_ALLOWED_HOSTS.
    expect(runGuard(guard, { host: "10.0.0.5:3001" })).toMatchObject({ statusCode: 403, calledNext: false });
    expect(runGuard(guard, { host: "192.168.1.10:3001" })).toMatchObject({ statusCode: 403, calledNext: false });
    expect(runGuard(guard, { host: "evil.example:3001" })).toMatchObject({ statusCode: 403, calledNext: false });
  });

  it("unconditionally rejects public Tailscale Funnel requests and public internet client IPs", () => {
    const tailnetGuard = createLocalOnlyGuard(["my-mac.your-tailnet.ts.net"], { allowTailnet: true });

    expect(
      runGuard(tailnetGuard, {
        host: "my-mac.your-tailnet.ts.net",
        funnelHeader: "?1",
        remoteAddress: "127.0.0.1",
      }),
    ).toMatchObject({ statusCode: 403, calledNext: false });

    expect(
      runGuard(tailnetGuard, {
        host: "100.64.0.10:3001",
        remoteAddress: "203.0.113.5",
      }),
    ).toMatchObject({ statusCode: 403, calledNext: false });

    expect(
      runGuard(tailnetGuard, {
        host: "100.64.0.10:3001",
        remoteAddress: "::ffff:203.0.113.5",
      }),
    ).toMatchObject({ statusCode: 403, calledNext: false });

    expect(
      runGuard(tailnetGuard, {
        host: "100.64.0.10:3001",
        remoteAddress: "2606:4700:4700::1111",
      }),
    ).toMatchObject({ statusCode: 403, calledNext: false });
  });

  it("still blocks cross-origin, cross-site, and non-JSON writes when tailnet access is enabled", () => {
    const guard = createLocalOnlyGuard([], { allowTailnet: true });

    expect(
      runGuard(guard, {
        host: "100.64.0.10:3001",
        method: "POST",
        origin: "https://evil.example",
        contentType: "application/json",
      }),
    ).toMatchObject({ statusCode: 403, calledNext: false });

    expect(
      runGuard(guard, {
        host: "100.64.0.10:3001",
        method: "POST",
        origin: "null",
        contentType: "application/json",
      }),
    ).toMatchObject({ statusCode: 403, calledNext: false });

    expect(
      runGuard(guard, {
        host: "100.64.0.10:3001",
        method: "POST",
        origin: "http://100.64.0.10:3001",
        secFetchSite: "cross-site",
        contentType: "application/json",
      }),
    ).toMatchObject({ statusCode: 403, calledNext: false });

    expect(
      runGuard(guard, {
        host: "100.64.0.10:3001",
        method: "POST",
        origin: "http://100.64.0.10:3001",
        secFetchSite: "same-origin",
        contentType: "application/x-www-form-urlencoded",
      }),
    ).toMatchObject({ statusCode: 415, calledNext: false });
  });
});
