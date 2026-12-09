import net from "node:net";

const tailnetV4 = new net.BlockList();
tailnetV4.addSubnet("100.64.0.0", 10, "ipv4");

const tailnetV6 = new net.BlockList();
tailnetV6.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

// Non-public client IP ranges allowed to reach Amuse directly (loopback, LAN/Docker bridges, link-local, Tailscale CGNAT/ULA).
const nonPublicClientV4 = new net.BlockList();
for (const [addr, prefix] of [
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  nonPublicClientV4.addSubnet(addr, prefix, "ipv4");
}

const nonPublicClientV6 = new net.BlockList();
nonPublicClientV6.addAddress("::1", "ipv6");
for (const [addr, prefix] of [
  ["fc00::", 7],
  ["fe80::", 10],
] as const) {
  nonPublicClientV6.addSubnet(addr, prefix, "ipv6");
}

const embedsV4 = new net.BlockList();
embedsV4.addSubnet("::ffff:0:0", 96, "ipv6");
embedsV4.addSubnet("::", 96, "ipv6");
embedsV4.addSubnet("64:ff9b::", 96, "ipv6");

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const INVALID_HOST_CHARS_RE = /[\s/@?#\\*]/;

function isValidPort(portStr: string): boolean {
  if (!/^[1-9]\d{0,4}$/.test(portStr)) return false;
  return Number(portStr) <= 65535;
}

function canonicalizeIpv6(addr: string): string {
  const bare = addr.replace(/^\[|\]$/g, "");
  if (!net.isIPv6(bare)) return "";
  try {
    return new URL(`http://[${bare}]`).hostname;
  } catch {
    return "";
  }
}

function expandIpv6Groups(ip6: string): number[] | null {
  const halves = ip6.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const out: number[] = [];
    for (const part of side.split(":")) {
      if (part.includes(".")) {
        if (!net.isIPv4(part)) return null;
        const octets = part.split(".").map(Number);
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
        out.push(parseInt(part, 16));
      }
    }
    return out;
  };
  const left = parseSide(halves[0] ?? "");
  const right = halves.length === 2 ? parseSide(halves[1] ?? "") : [];
  if (!left || !right) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function extractEmbeddedV4(ip6: string): string | null {
  const groups = expandIpv6Groups(ip6);
  if (!groups) return null;
  const hi = groups[6]!;
  const lo = groups[7]!;
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

/**
 * Normalize an HTTP Host header or configured host entry to a lowercase host without port.
 * IPv6 literals are returned in RFC 5952 bracketed form (e.g. "[fd7a:115c:a1e0::1]").
 * Unbracketed IPv6 literals are only accepted when `allowUnbracketedIpv6` is set (for env config).
 */
export function normalizeHostHeader(raw: string, opts: { allowUnbracketedIpv6?: boolean } = {}): string {
  const trimmed = raw.trim();
  if (!trimmed || INVALID_HOST_CHARS_RE.test(trimmed)) return "";

  if (trimmed.startsWith("[")) {
    const match = /^\[([^\]]+)\](?::([^:]+))?$/.exec(trimmed);
    if (!match) return "";
    const [, addr, port] = match;
    if (port !== undefined && !isValidPort(port)) return "";
    return canonicalizeIpv6(addr!);
  }

  if (opts.allowUnbracketedIpv6 && net.isIPv6(trimmed)) {
    return canonicalizeIpv6(trimmed);
  }

  if (trimmed.includes(":")) {
    const idx = trimmed.indexOf(":");
    if (trimmed.indexOf(":", idx + 1) !== -1) return "";
    const port = trimmed.slice(idx + 1);
    if (!isValidPort(port)) return "";
    const name = trimmed.slice(0, idx).toLowerCase().replace(/\.$/, "");
    return name && !name.includes("[") && !name.includes("]") ? name : "";
  }

  const name = trimmed.toLowerCase().replace(/\.$/, "");
  return name && !name.includes("[") && !name.includes("]") ? name : "";
}

/** True for Tailscale IPv4 (100.64.0.0/10) or Tailscale IPv6 ULA (fd7a:115c:a1e0::/48) literals. */
export function isTailnetIp(raw: string): boolean {
  const bare = raw.trim().replace(/^\[|\]$/g, "");
  const family = net.isIP(bare);
  if (family === 4) return tailnetV4.check(bare, "ipv4");
  if (family === 6) return tailnetV6.check(bare, "ipv6");
  return false;
}

/** True for Tailscale MagicDNS machine hostnames (<machine>.<tailnet>.ts.net). */
export function isTailnetDnsHost(raw: string): boolean {
  const h = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!h || h.length > 253) return false;
  const labels = h.split(".");
  if (labels.length < 4) return false;
  if (labels[labels.length - 2] !== "ts" || labels[labels.length - 1] !== "net") return false;
  return labels.every((label) => DNS_LABEL_RE.test(label));
}

/** True for normalized Tailscale tailnet hosts (IPv4 CGNAT, IPv6 ULA, or MagicDNS .ts.net). */
export function isTailnetHost(normalizedHost: string): boolean {
  return isTailnetIp(normalizedHost) || isTailnetDnsHost(normalizedHost);
}

/**
 * True when a socket remoteAddress is a globally routable public internet IP.
 * Missing or non-IP values return false so unit tests and local Unix sockets are unaffected.
 */
export function isPublicClientIp(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const clean =
    remoteAddress
      .trim()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  const family = net.isIP(clean);
  if (family === 4) return !nonPublicClientV4.check(clean, "ipv4");
  if (family === 6) {
    if (clean === "::1") return false;
    if (embedsV4.check(clean, "ipv6")) {
      const v4 = extractEmbeddedV4(clean);
      return v4 ? !nonPublicClientV4.check(v4, "ipv4") : false;
    }
    return !nonPublicClientV6.check(clean, "ipv6");
  }
  return false;
}

/**
 * Tailscale injects `Tailscale-Funnel-Request: ?1` on requests forwarded from the public internet
 * via Tailscale Funnel (and omits it for tailnet-only Tailscale Serve).
 */
export function hasTailscaleFunnelHeader(header: string | string[] | undefined): boolean {
  if (Array.isArray(header)) return header.some((v) => v.trim().length > 0);
  return typeof header === "string" && header.trim().length > 0;
}

/**
 * Compare an HTTP Origin header against the request's Host header, normalizing default scheme
 * ports (:80 for http, :443 for https), trailing DNS dots, and IPv6 formatting.
 */
export function isSameOriginHost(origin: string, rawHost: string): boolean {
  const trimmedHost = rawHost.trim();
  if (!trimmedHost || INVALID_HOST_CHARS_RE.test(trimmedHost)) return false;
  try {
    const parsedOrigin = new URL(origin);
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") return false;
    if (parsedOrigin.username || parsedOrigin.password || parsedOrigin.pathname !== "/" || parsedOrigin.search || parsedOrigin.hash) return false;
    const expected = new URL(`${parsedOrigin.protocol}//${trimmedHost}`);
    if (expected.username || expected.password || expected.pathname !== "/" || expected.search || expected.hash) return false;
    const oHost = parsedOrigin.host.toLowerCase().replace(/\.(:|$)/, "$1");
    const eHost = expected.host.toLowerCase().replace(/\.(:|$)/, "$1");
    return oHost === eHost;
  } catch {
    return false;
  }
}
