# Deploying AgentFlow with HTTPS

```
internet ──80/443──> caddy ──┬── /api/* ──> api (gateway) ──> auth, workflow, agent, ...
                             └── /*     ──> web (Next.js)          │
                                                        postgres, redis (private)
```

Caddy is the only container with published ports. It shares a network with `web` and `api` only.

## 1. Server

- A Linux host with a public IP, Docker Engine and Docker Compose 2.24.4 or newer.
- Firewall (ideally your cloud provider's): allow inbound TCP 80, TCP 443, UDP 443 (HTTP/3) and
  SSH from your own address. Deny everything else. Docker publishes ports around `ufw`, so do not
  rely on `ufw` alone.

## 2. DNS

At your DNS provider, point the name at the server, for example `app.example.com`:

| Type | Name  | Value               |
|------|-------|---------------------|
| A    | `app` | the server's IPv4   |

- Add an `AAAA` record only if Docker on the server has IPv6 enabled. Otherwise IPv6 visitors all
  appear to come from one internal address, and share one rate limit.
- If the domain has `CAA` records, allow `letsencrypt.org`.
- On Cloudflare, use "DNS only" (grey cloud). To proxy through a CDN, first set `trusted_proxies`
  in `docker/caddy/Caddyfile`.

Check it before starting, so certificate requests do not fail: `dig +short app.example.com`.

## 3. Configuration

Copy `.env.example` to `.env`, replace every `change-me` and empty required secret, and set:

```
COMPOSE_FILE=docker-compose.yml:docker-compose.prod.yml
DOMAIN=app.example.com
ACME_EMAIL=you@example.com
```

`COMPOSE_FILE` makes plain `docker compose` commands include the production settings. `DOMAIN` is
a bare host name: no `https://`, no path. `APP_URL`, `WEB_ORIGINS`, the Stripe return URLs and
`COOKIE_SECURE` are set from it automatically.

## 4. Start and check

```
docker compose up -d --build
docker compose logs -f caddy          # wait for "certificate obtained successfully"
curl -I http://app.example.com        # 308 redirect to https://
curl https://app.example.com/api/health
docker compose ps                     # only caddy lists ports on 0.0.0.0
```

From another machine, ports 3000, 4000, 5432, 6379 and 9464 must all refuse or time out.

Point payment webhooks at `https://app.example.com/api/v1/subscriptions/webhooks/<provider>`.

## Cookies

- Session cookie: `HttpOnly`, `Secure`, `SameSite=Lax`.
- Workspace cookie: `Secure`, `SameSite=Lax`. Not `HttpOnly`, because the browser sets it; it holds
  only a workspace id, and the server checks membership on every request.

## Trying it on your own machine

Set `DOMAIN=localhost`. Caddy issues a certificate from its own local authority, so the browser
warns once. Ports 80 and 443 must be free.

## Operations

- Database backups and restores: [BACKUPS.md](BACKUPS.md). Set its two secrets before starting.
- Certificates renew automatically. Keep the `caddy-data` volume.
- To reach the database, use `docker compose exec postgres psql -U agentflow`; no port is open.
- Gateway metrics stay on the internal `monitoring` network.
