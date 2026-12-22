# OmniLink AI - Production Deployment Guide

This guide covers production deployment strategies for OmniLink AI across **Unraid Server**, **Docker & Docker Compose**, **Fly.io**, **Railway / Render**, and **Cloudflare Tunnels**.

### Runtime safety and authentication

The server defaults to login-free `OMNILINK_MODE=local` on `127.0.0.1`. A remote bind is allowed in `multi-user` mode only after the complete OIDC, persistent-session, application-origin, and AI-quota configuration passes startup validation and OIDC discovery succeeds. The temporary `OMNILINK_UNSAFE_ALLOW_REMOTE_NO_AUTH=true` override is only for loopback-published container development and must never be used for public hosting.

For the complete environment contract, staging checklist, and rollback procedure, see [Phase 1B authentication deployment](./PHASE_1B_AUTHENTICATION.md).

> [!TIP]
> **Running Unraid Server?**
> See our dedicated [**Unraid Server Deployment & 1-Click Update Guide**](UNRAID_DEPLOYMENT_GUIDE.md) featuring native XML templates and automated GHCR workflows.

---

## 🎯 Architecture Requirement: Persistent Disk
OmniLink AI uses native **SQLite WAL** (`data/omnilink.db`) for high-speed lexical (FTS5) and dense vector search. Therefore, any deployment target must provide a **persistent directory/volume** mounted at `/app/data`.

---

## 🐳 Strategy 1: Docker & Docker Compose (VPS / HomeLab / Server) *(Recommended)*

### 1. Prerequisites
- Docker Engine & Docker Compose installed on your host (Ubuntu, Debian, macOS, Raspberry Pi, etc.).

### 2. Deployment Steps

```bash
# 1. Clone your repository
git clone https://github.com/vivekmaru/omnilink-ai.git
cd omnilink-ai

# 2. Configure environment
cp .env.example .env
# Edit .env:
# - Without sign-in, for use on this computer only, set
#   OMNILINK_UNSAFE_ALLOW_REMOTE_NO_AUTH=true. The container will not start
#   without it. Compose publishes the port on 127.0.0.1 only; keep it that way.
# - With sign-in, set the values in PHASE_1B_AUTHENTICATION.md instead.
# - To use AI, add a provider's key. See AI_PROVIDERS.md.

# 3. Build and launch container in background
docker compose up -d --build

# 4. Check container status & logs
docker compose ps
docker compose logs -f
```

The default Compose profile is published only at `http://127.0.0.1:3000`; SQLite is persisted in `./data/`. Before changing the published address or placing a reverse proxy in front of it, configure and validate multi-user mode as described in the Phase 1B guide.

### 5. Reverse Proxy with Caddy (Automatic HTTPS)

> [!CAUTION]
> **Turn on sign-in before you make OmniLink reachable from the internet.** The default local mode has no login, so anyone with the address could read, change and delete your library and use your AI credit. Set up [built-in password login](PHASE_1B_AUTHENTICATION.md#built-in-password-login) first, with `OMNILINK_APP_ORIGIN` set to your public `https://` address, and [create the owner account](PHASE_1B_AUTHENTICATION.md#create-the-owner-account-before-going-public). The first person to sign up owns the server.

If deploying on a VPS with a custom domain (`omnilink.yourdomain.com`), use Caddy for automatic SSL:

```caddy
# /etc/caddy/Caddyfile
omnilink.yourdomain.com {
    reverse_proxy localhost:3000
}
```

---

## ☁️ Strategy 2: Fly.io Deployment

Fly.io provides global container hosting with low-latency NVMe persistent volumes. A Fly app is public, so sign-in is required.

### 1. Install Flyctl & Login
```bash
brew install flyctl
fly auth login
```

### 2. Initialize Fly App
```bash
fly launch --no-deploy
```

### 3. Create a Persistent Disk Volume
```bash
# Create a 3GB persistent disk named 'omnilink_data'
fly volumes create omnilink_data --size 3
```

### 4. Configure `fly.toml`
Update your `fly.toml` to attach the volume to `/app/data`. Remove any `[http_service]` section for now:

```toml
app = "omnilink-ai"
primary_region = "ord"

[build]
  dockerfile = "Dockerfile"

[env]
  NODE_ENV = "production"
  PORT = "3000"
  OMNILINK_MODE = "multi-user"
  OMNILINK_AUTH_PROVIDER = "password"
  OMNILINK_HOST = "0.0.0.0"
  OMNILINK_APP_ORIGIN = "https://omnilink-ai.fly.dev" # your app's address
  OMNILINK_AI_QUOTA_MONTHLY_UNITS = "1000000"
  OMNILINK_TRUST_PROXY = "1"

[mounts]
  source = "omnilink_data"
  destination = "/app/data"
```

### 5. Set Secrets & Deploy
```bash
fly secrets set OMNILINK_SESSION_SECRET="$(openssl rand -hex 32)"
# Optional: a key from AI_PROVIDERS.md, for example
fly secrets set GEMINI_API_KEY="your-key"
fly deploy
```

The app is not public yet, because `fly.toml` has no `[http_service]` section.

### 6. Create Your Account, Then Go Public
The first person to sign up owns the server, so create your account before anyone else can reach it:

1. Open a shell in the running app:

   ```bash
   fly ssh console -C bash
   ```

2. Follow steps 3 and 4 of [Create the owner account](PHASE_1B_AUTHENTICATION.md#create-the-owner-account-before-going-public), with your `fly.dev` address after `Origin:`.
3. Add this to the end of `fly.toml` and run `fly deploy` again:

   ```toml
   [http_service]
     internal_port = 3000
     force_https = true
     auto_stop_machines = false
     auto_start_machines = true
     min_machines_running = 1

   [[http_service.checks]]
     grace_period = "10s"
     interval = "30s"
     method = "GET"
     timeout = "5s"
     path = "/health"
   ```

4. Run `fly ips list`. If it shows no addresses, add them with `fly ips allocate-v6` and `fly ips allocate-v4 --shared`.

---

## 🔒 Strategy 3: Local Server + Cloudflare Tunnel (Free HTTPS for Mobile)

Run OmniLink on your Mac, HomeLab or mini-PC and reach it from your phone through a Cloudflare Tunnel, without opening firewall ports.

> [!CAUTION]
> **Turn on sign-in before you make OmniLink reachable from the internet.** The default local mode has no login, so anyone with the address could read, change and delete your library and use your AI credit. Set up [built-in password login](PHASE_1B_AUTHENTICATION.md#built-in-password-login) first, with `OMNILINK_APP_ORIGIN` set to your public `https://` address, and [create the owner account](PHASE_1B_AUTHENTICATION.md#create-the-owner-account-before-going-public). The first person to sign up owns the server.

### 1. Install Cloudflared
```bash
brew install cloudflared
```

### 2. Login to Cloudflare
```bash
cloudflared tunnel login
```

### 3. Create a Tunnel
```bash
cloudflared tunnel create omnilink-tunnel
```

### 4. Route DNS
```bash
cloudflared tunnel route dns omnilink-tunnel omnilink.yourdomain.com
```

### 5. Run the Tunnel
```bash
cloudflared tunnel run --url http://localhost:3000 omnilink-tunnel
```

Now open `https://omnilink.yourdomain.com` on your phone and sign in. To save links from the share sheet, see the [mobile guide](MOBILE_QUICK_SHARE_GUIDE.md).

---

## 🛡️ Backup & Disaster Recovery

### 1. Database Backups
OmniLink does not back itself up on a schedule, so run this from cron or another scheduler. All bookmarks and vector embeddings are stored in `data/omnilink.db`. To take an instant atomic backup while the server is running:

```bash
# Using SQLite backup API
sqlite3 data/omnilink.db ".backup 'data/omnilink-backup-$(date +%Y%m%d).db'"
```

### 2. Client-Side Zero-Knowledge Vault Export
In the web UI, press `⌘B` &rarr; Enter a passphrase &rarr; Click **Download Encrypted Vault (`.omnilink.enc`)**. This creates a 256-bit AES-GCM encrypted portable backup file.
