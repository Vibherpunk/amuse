import type { NextFunction, Request, Response } from "express";
import { allowedHosts, allowTailnet } from "../lib/config";
import { hasTailscaleFunnelHeader, isPublicClientIp, isSameOriginHost, isTailnetHost, normalizeHostHeader } from "../lib/tailnet";
import type { AuthUser } from "../lib/types";

/** Amuse runs on your own machine for one person, so every request acts as that owner. */
export const OWNER_ID = "owner";

declare global {
  namespace Express {
    interface User extends AuthUser {}
    interface Request {
      user?: User;
    }
  }
}

export function ownerMiddleware(req: Request, _res: Response, next: NextFunction) {
  req.user = { id: OWNER_ID };
  next();
}

/**
 * Only answers requests addressed to localhost (plus any explicit AMUSE_ALLOWED_HOSTS or opt-in
 * Tailscale tailnet hosts via AMUSE_ALLOW_TAILNET), refuses public internet traffic (including
 * Tailscale Funnel), and only accepts changes from Amuse's own pages, so other websites open in
 * your browser (including DNS-rebinding tricks and sandboxed frames) can't drive your agent.
 */
const DEFAULT_LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"] as const;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function createLocalOnlyGuard(extraHosts: Iterable<string> = allowedHosts, options: { allowTailnet?: boolean } = { allowTailnet }) {
  const localHosts = new Set<string>(DEFAULT_LOCAL_HOSTS);
  for (const h of extraHosts) {
    const clean = normalizeHostHeader(h, { allowUnbracketedIpv6: true });
    if (clean) localHosts.add(clean);
  }
  const tailnetEnabled = options.allowTailnet ?? allowTailnet;
  return function localOnlyGuardMiddleware(req: Request, res: Response, next: NextFunction) {
    if (hasTailscaleFunnelHeader(req.headers["tailscale-funnel-request"])) {
      res.status(403).send("Amuse refuses requests from the public internet via Tailscale Funnel.");
      return;
    }
    if (isPublicClientIp(req.socket?.remoteAddress)) {
      res.status(403).send("Amuse refuses requests from public internet addresses.");
      return;
    }
    const rawHost = req.headers.host ?? "";
    const host = normalizeHostHeader(rawHost);
    const hostAllowed = host !== "" && (localHosts.has(host) || (tailnetEnabled && isTailnetHost(host)));
    if (!hostAllowed) {
      res.status(403).send("Amuse only accepts requests to localhost (or hosts enabled via AMUSE_ALLOWED_HOSTS / AMUSE_ALLOW_TAILNET).");
      return;
    }
    const site = req.headers["sec-fetch-site"];
    const origin = req.headers.origin;
    const sameOrigin = !!origin && isSameOriginHost(origin, rawHost);
    if (origin && !sameOrigin) {
      // Includes "null", the origin of sandboxed frames and generated pages.
      res.status(403).json({ error: "Cross-origin requests are not allowed" });
      return;
    }
    if (!SAFE_METHODS.has(req.method)) {
      if (site && site !== "same-origin") {
        res.status(403).json({ error: "Cross-site requests are not allowed" });
        return;
      }
      // HTML forms can't send JSON, so requiring it rules out form-based request forgery.
      if (req.method !== "DELETE" && !req.is("application/json")) {
        res.status(415).json({ error: "Send JSON (Content-Type: application/json)" });
        return;
      }
    }
    next();
  };
}

export const localOnlyGuard = createLocalOnlyGuard();

/** Amuse's own pages can't be framed by other sites; generated pages set their own policy. */
export function securityHeaders(req: Request, res: Response, next: NextFunction) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  if (!/^\/api\/(artifacts|spaces)\/\d+\/raw$/.test(req.path)) {
    res.setHeader("X-Frame-Options", "DENY");
    // frame-src 'self' also stops a generated page from navigating its frame to another site.
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'; frame-src 'self'");
  }
  next();
}
