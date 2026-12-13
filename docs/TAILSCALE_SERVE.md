# Tailscale Serve runbook

Amuse has no login, so it must never be published on `0.0.0.0`, the LAN, or the public internet
(including Tailscale Funnel). Tailscale Serve exposes it to your private tailnet only, which is
what the phone browser needs for Voice Mode microphone access.

## Canonical routes

Every route below is tailnet-only and points at a service bound to `127.0.0.1` only.

| Tailnet port | Type  | Target                  | Purpose                         |
| ------------ | ----- | ----------------------- | ------------------------------- |
| `8443`       | HTTPS | `http://127.0.0.1:8917` | Voice PWA                       |
| `8448`       | HTTPS | `http://127.0.0.1:3001` | Amuse web UI over tailnet HTTPS |
| `8450`       | HTTPS | `http://127.0.0.1:8794` | Mobile bridge                   |
| `8008`       | HTTPS | `http://127.0.0.1:8008` | Local model server (oMLX)       |
| `3001`       | TCP   | `tcp://127.0.0.1:3001`  | Amuse direct tailnet-IP access  |

Port `3001` is the live Amuse host port (`AMUSE_HOST_PORT`). The HTTPS route gives mobile browsers a
secure context for the microphone; the TCP route keeps `http://<tailscale-ip>:3001` reachable while
Docker stays bound to `127.0.0.1` only.

## Restore after a config loss

Tailscale Serve config lives in tailscaled state, not in this repository, so keep this table
current. Re-apply the routes with these commands; each one adds to the existing config and leaves
other routes untouched:

```sh
tailscale serve --bg --yes --https=8443 http://127.0.0.1:8917
tailscale serve --bg --yes --https=8448 http://127.0.0.1:3001
tailscale serve --bg --yes --https=8450 http://127.0.0.1:8794
tailscale serve --bg --yes --https=8008 http://127.0.0.1:8008
tailscale serve --bg --yes --tcp=3001 tcp://127.0.0.1:3001
```

To remove one route without touching the rest, run `tailscale serve --https=<port> off` (or
`--tcp=<port> off`). `tailscale serve reset` clears every route on the host, including routes owned
by other services, so avoid it unless you intend to rebuild the whole config.

## Why the config can disappear

The serve config lives in tailscaled state, not here, so it is not versioned in this repository. On
one outage it disappeared between 05:10 and 06:41 local time, and the exact trigger is unconfirmed.
The items below are hypotheses to check, not established causes; the local evidence is in the macOS
unified log (`log show` filtered to the Tailscale processes), the shell and session history (no
`tailscale serve reset` or `tailscale set --serve`), and the app version timestamp (no update at
that time):

- a Tailscale re-auth or node key rotation;
- an admin-console or coordination-server change;
- an external `tailscale serve reset` outside the shell history.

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
- **Tailnet connection refused**: confirm the target service is up on `127.0.0.1` only
  (`curl http://127.0.0.1:<port>/api/healthz` returns `{"status":"ok"}` for Amuse) and that it is
  not bound to `0.0.0.0`.
