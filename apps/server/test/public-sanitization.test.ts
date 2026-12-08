import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_RUNTIME_NOTE, parseAllowedHosts, resolveRuntimeNote } from "../src/lib/config";
import { createLocalOnlyGuard } from "../src/middlewares/owner";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

const PERSONAL_PATH_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "macOS user home path", re: /(?:^|[\s"'`=:(])\/Users\/[A-Za-z0-9._-]+\// },
  { label: "Linux user home path", re: /(?:^|[\s"'`=:(])\/home\/[A-Za-z0-9._-]+\// },
  { label: "Windows user home path", re: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/ },
  { label: "Tailscale tailnet FQDN", re: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.tail[0-9a-f]{4,}\.ts\.net\b/i },
];

const FORBIDDEN_TRACKED_PATHS: Array<{ label: string; re: RegExp }> = [
  { label: "local env file", re: /(?:^|\/)\.env(?:$|\.(?!example$))/ },
  { label: "backups directory", re: /^backups\// },
  { label: "backup snapshot file", re: /\.bak(?:-|$)/ },
];

const BINARY_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".wav", ".mp3", ".mp4", ".pdf", ".zip"]);

export function findSanitizationViolations(filePath: string, content: string): string[] {
  const hits: string[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const rule of PERSONAL_PATH_PATTERNS) {
      if (rule.re.test(line)) {
        hits.push(`${filePath}:${i + 1} (${rule.label})`);
      }
    }
  }
  return hits;
}

function listTrackedFiles(root: string): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  return out.split("\0").filter(Boolean);
}

function runGuard(
  guard: ReturnType<typeof createLocalOnlyGuard>,
  opts: { host?: string; method?: string; origin?: string; secFetchSite?: string; contentType?: string },
) {
  const headers: Record<string, string | undefined> = {
    host: opts.host,
    origin: opts.origin,
    "sec-fetch-site": opts.secFetchSite,
    "content-type": opts.contentType,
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
    is(type: string) {
      return (opts.contentType ?? "").toLowerCase().includes(type.toLowerCase());
    },
  } as unknown as Request;
  const next = vi.fn();
  guard(req, res, next);
  return { statusCode, body, calledNext: next.mock.calls.length === 1 };
}

describe("public repository sanitization", () => {
  it("flags synthetic personal home paths and tailnet FQDNs", () => {
    const macPath = ["", "Users", "alice", "app", ".env"].join("/");
    const linuxPath = ["", "home", "bob", "models"].join("/");
    const tailnetHost = ["my-box", "tail12ab34", "ts", "net"].join(".");

    expect(findSanitizationViolations("sample.yml", `volumes:\n  - ${macPath}:/data`)).toEqual(["sample.yml:2 (macOS user home path)"]);
    expect(findSanitizationViolations("sample.sh", `MODELS_DIR="${linuxPath}"`)).toEqual(["sample.sh:1 (Linux user home path)"]);
    expect(findSanitizationViolations("sample.ts", `const url = "http://${tailnetHost}:8000";`)).toEqual(["sample.ts:1 (Tailscale tailnet FQDN)"]);
    expect(findSanitizationViolations("clean.yml", "volumes:\n  - ${AMUSE_SPEACHES_DATA_DIR:-./.data/speaches}:/data")).toEqual([]);
  });

  it("contains no personal paths, tailnet FQDNs, or private env/backup files in git-tracked files", () => {
    const tracked = listTrackedFiles(REPO_ROOT);
    expect(tracked.length).toBeGreaterThan(0);

    const pathViolations: string[] = [];
    const contentViolations: string[] = [];

    for (const rel of tracked) {
      for (const rule of FORBIDDEN_TRACKED_PATHS) {
        if (rule.re.test(rel)) pathViolations.push(`${rel} (${rule.label})`);
      }
      if (BINARY_EXTS.has(path.extname(rel).toLowerCase())) continue;
      const full = path.join(REPO_ROOT, rel);
      if (!fs.existsSync(full)) continue;
      const buf = fs.readFileSync(full);
      if (buf.includes(0)) continue;
      contentViolations.push(...findSanitizationViolations(rel, buf.toString("utf8")));
    }

    expect(pathViolations).toEqual([]);
    expect(contentViolations).toEqual([]);
  });
});

describe("AMUSE_ALLOWED_HOSTS and AMUSE_RUNTIME_NOTE", () => {
  it("parses comma-separated allowed hosts while rejecting blanks, wildcards, and invalid tokens", () => {
    expect(parseAllowedHosts(undefined)).toEqual([]);
    expect(parseAllowedHosts(" , , ")).toEqual([]);
    expect(parseAllowedHosts("My-Host.local:3001, *, box.internal, bad host, foo/bar, 10.0.0.5:8080")).toEqual([
      "my-host.local",
      "box.internal",
      "10.0.0.5",
    ]);
  });

  it("allows loopback hosts plus configured AMUSE_ALLOWED_HOSTS and blocks unlisted or cross-origin requests", () => {
    const defaultGuard = createLocalOnlyGuard([]);
    expect(runGuard(defaultGuard, { host: "localhost:3000" }).calledNext).toBe(true);
    expect(runGuard(defaultGuard, { host: "127.0.0.1:3000" }).calledNext).toBe(true);
    expect(runGuard(defaultGuard, { host: "[::1]:3000" }).calledNext).toBe(true);
    expect(runGuard(defaultGuard, { host: "your-mac.local:3000" })).toMatchObject({ statusCode: 403, calledNext: false });
    expect(runGuard(defaultGuard, { host: "untrusted.example" })).toMatchObject({ statusCode: 403, calledNext: false });

    const customGuard = createLocalOnlyGuard(parseAllowedHosts("custom-host.local:3001, *, "));
    expect(runGuard(customGuard, { host: "custom-host.local:3000" }).calledNext).toBe(true);
    expect(runGuard(customGuard, { host: "evil.example" })).toMatchObject({ statusCode: 403, calledNext: false });
    expect(
      runGuard(customGuard, {
        host: "custom-host.local:3000",
        method: "POST",
        origin: "https://evil.example",
        contentType: "application/json",
      }),
    ).toMatchObject({ statusCode: 403, calledNext: false });
    expect(
      runGuard(customGuard, {
        host: "custom-host.local:3000",
        method: "POST",
        origin: "http://custom-host.local:3000",
        secFetchSite: "same-origin",
        contentType: "application/json",
      }).calledNext,
    ).toBe(true);
  });

  it("uses a generic runtime note by default and honors AMUSE_RUNTIME_NOTE overrides", () => {
    expect(resolveRuntimeNote(undefined)).toBe(DEFAULT_RUNTIME_NOTE);
    expect(resolveRuntimeNote("   ")).toBe(DEFAULT_RUNTIME_NOTE);
    expect(DEFAULT_RUNTIME_NOTE).not.toMatch(/Mac Studio|your-mac|your-server\.local/i);
    expect(resolveRuntimeNote("  Runtime: custom staging host  ")).toBe("Runtime: custom staging host");
  });
});
