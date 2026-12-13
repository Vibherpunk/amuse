# Tailscale Serve runbook

Amuse has no login, so it must never be published on `0.0.0.0`, the LAN, or the public internet
(including Tailscale Funnel). Tailscale Serve exposes it to your private tailnet only, which is
what the phone browser needs for Voice Mode microphone access.

## Canonical routes

| Tailnet port   | Type  | Target                          | Purpose                         |
| -------------- | ----- | ------------------------------- | ------------------------------- |
| `8448`         | HTTPS | `http://127.0.0.1:<amuse-port>` | Amuse web UI over tailnet HTTPS |
| `<amuse-port>` | TCP   | `tcp://127.0.0.1:<amuse-port>`  | Direct tailnet-IP access        |

`<amuse-port>` is `AMUSE_HOST_PORT` (default `3000`; the live deployment uses `3001`). The HTTPS
route gives mobile browsers a secure context for the microphone; the TCP route keeps
`http://<tailscale-ip>:<port>` reachable while Docker stays bound to `127.0.0.1` only.

## Restore after a config loss

Tailscale Serve config lives in tailscaled state, not in this repository, and it can be cleared by
an external reset (a re-auth, an admin-console change, or a `tailscale serve reset`). Re-apply it
with these commands; each one adds to the existing config and leaves other routes untouched:

```sh
tailscale serve --bg --yes --https=8448 http://127.0.0.1:${AMUSE_HOST_PORT:-3000}
tailscale serve --bg --yes --tcp=${AMUSE_HOST_PORT:-3000} tcp://127.0.0.1:${AMUSE_HOST_PORT:-3000}
```

To remove one route without touching the rest, run `tailscale serve --https=<port> off` (or
`--tcp=<port> off`). `tailscale serve reset` clears every route on the host, including routes
owned by other services, so avoid it unless you intend to rebuild the whole config.

## Verify tailnet-only (never Funnel)

After applying or restoring routes, confirm none of them is exposed publicly:

1. `tailscale serve status` — every route must read `(tailnet only)`.
2. `tailscale serve status --json` — no handler may contain an `AllowFunnel` key.
3. `tailscale funnel status` — must report no Funnel routes.

Never run `tailscale funnel` for Amuse: it would put a no-login agent on the public internet.
As defense in depth, Amuse also refuses `Tailscale-Funnel-Request` and requests from public
internet client IPs even when `AMUSE_ALLOW_TAILNET=1` (see `docker-compose.tailnet.yml` and the
local-only guard in `apps/server`).

## Troubleshooting

- **`tailscale serve status` reports `No serve config`**: the config was cleared; re-apply the
  routes above, then run the tailnet-only checks.
- **Tailnet connection refused**: confirm Amuse is up on `127.0.0.1` only
  (`curl http://127.0.0.1:<amuse-port>/api/healthz` returns `{"status":"ok"}`) and that Docker is
  not bound to `0.0.0.0`.
