# OmniLink AI — Unraid Server Deployment & Update Guide

This guide details how to deploy **OmniLink AI** on your **Unraid Server** with persistent storage and configure it so that applying future updates is effortless (either with **1-click in the Unraid GUI** or **fully automated via Watchtower/CA Auto Update**).

---

## Architecture Overview on Unraid

```
┌────────────────────────────────────────────────────────────────────────┐
│                              UNRAID SERVER                             │
│                                                                        │
│   ┌────────────────────────┐         ┌──────────────────────────────┐  │
│   │   Unraid WebUI / CA    │         │  Nginx Proxy Manager /       │  │
│   │   (Docker Dashboard)   │         │  Cloudflare Tunnel (HTTPS)   │  │
│   └───────────┬────────────┘         └──────────────┬───────────────┘  │
│               │                                     │                  │
│               ▼                                     ▼                  │
│   ┌────────────────────────────────────────────────────────────────┐   │
│   │             OmniLink AI Container (Port 3000)                  │   │
│   │    - Express & SQLite WAL Engine                               │   │
│   │    - Your choice of AI provider                                │   │
│   │    - Offline Reader                                            │   │
│   └───────────────────────────────┬────────────────────────────────┘   │
│                                   │ Persistent Mount                   │
│                                   ▼                                    │
│        /mnt/user/appdata/omnilink/data (Cache Pool / Array)            │
│        ├── omnilink.db         (SQLite Database & Vector BLOBs)        │
│        └── omnilink.db-wal     (WAL Journal)                           │
└────────────────────────────────────────────────────────────────────────┘
```

---

## Before you start: decide who can reach it

A container that keeps the default settings starts, but the Unraid address will not open it. OmniLink listens only inside its container until you choose one of these:

| Use | Settings |
| --- | --- |
| **With sign-in and HTTPS** (recommended, and required for access from outside your home) | The values under [built-in password login](PHASE_1B_AUTHENTICATION.md#built-in-password-login), and a reverse proxy or tunnel for the `https://` address |
| **Home network only, without sign-in** | `OMNILINK_HOST=0.0.0.0` and `OMNILINK_UNSAFE_ALLOW_REMOTE_NO_AUTH=true`. Everyone on your network can read, change and delete your library. Never forward this port or put it behind a public proxy. |

---

## Method 1: Unraid Docker Template (Recommended — 1-Click GUI Updates)

Using a custom Unraid template connected to a pre-built container registry (such as **GitHub Container Registry `ghcr.io`**) gives you native integration with Unraid's Docker page. When an update is published, Unraid will automatically show **"update ready"** next to OmniLink AI.

### Step 1: Automated Image Publishing via GitHub

This repository includes a pre-configured GitHub Actions workflow ([`.github/workflows/docker-publish.yml`](../.github/workflows/docker-publish.yml)).

1. Push this repository to your GitHub account (public or private).
2. GitHub Actions will automatically compile the multi-arch container image and push it to:
   ```text
   ghcr.io/<your-github-username>/omnilink-ai:latest
   ```
3. In GitHub, go to your repository **Packages** $\rightarrow$ **omnilink-ai** $\rightarrow$ **Package settings** and set the visibility to **Public** (or create a Personal Access Token with `read:packages` if keeping it private).

### Step 2: Add the Template in Unraid

1. Open your **Unraid WebGUI** and navigate to the **Docker** tab.
2. Scroll to the bottom and click **Add Container**.
3. Fill in the template fields (or import the XML from [`unraid/omnilink-ai.xml`](../unraid/omnilink-ai.xml)):

| Field | Value | Notes |
| :--- | :--- | :--- |
| **Name** | `omnilink-ai` | Container name in Unraid |
| **Repository** | `ghcr.io/vivekmaru/omnilink-ai:latest` | Or your own fork's image |
| **Network Type** | `bridge` | Standard Unraid bridge |
| **WebUI** | `http://[IP]:[PORT:3000]/` | Enables clicking WebUI in Unraid |
| **Port Mapping** | Host: `3000` $\rightarrow$ Container: `3000` | Change host port if 3000 is occupied |
| **Path: /app/data** | `/mnt/user/appdata/omnilink/data` | Stores SQLite DB and indices on cache pool |
| **Access settings** | See [Before you start](#before-you-start-decide-who-can-reach-it) | Required to open the app |
| **AI provider key** | Optional | See [Choosing an AI provider](AI_PROVIDERS.md) |
| **Extra Parameters** | `--restart unless-stopped` | Auto-restarts on server reboot |

4. Click **Apply**. Unraid will pull the image and launch the container.

---

## How to Apply Updates in the Future

### 1-Click Update from Unraid WebUI (Manual)
Whenever you commit code to your GitHub repo:
1. GitHub Actions builds and pushes the updated image to `ghcr.io` within 1-2 minutes.
2. In Unraid, go to the **Docker** tab.
3. Unraid will display **`apply update`** next to `omnilink-ai`.
4. Click **Apply Update**. Unraid will pull the new image and restart the container seamlessly. All bookmarks, vectors, and configurations remain untouched in `/mnt/user/appdata/omnilink/data`.

---

### Choosing a version

| Image tag | What you get |
| --- | --- |
| `latest` | The newest build of `main`. It can include changes that are not in a release yet. |
| `1.4.0` | That release, and nothing newer. There are no tags for 1.1.0 to 1.3.1. |

To stay on one release or go back to it, change the end of **Repository** from `:latest` to `:1.4.0`. Back up `/mnt/user/appdata/omnilink` first. All versions are on the [releases page](https://github.com/vivekmaru/omnilink-ai/releases).

---

### Automated Updates (Hands-Off)

#### Option A: Unraid CA Auto Update Applications Plugin (Recommended)
1. In Unraid, go to **Apps** and search for **CA Auto Update Applications**.
2. Install the plugin and go to **Settings** $\rightarrow$ **Auto Update Applications**.
3. Toggle `omnilink-ai` to **Auto Update: Yes**.
4. Set your preferred update schedule (e.g. daily at 04:00 AM).

#### Option B: Watchtower Docker Container
If you already run Watchtower on Unraid, simply add the label to enable automatic updates:
```bash
docker run -d \
  --name watchtower \
  -v /var/run/docker.sock:/var/run/docker.sock \
  containrrr/watchtower --interval 86400
```

---

## Method 2: Unraid Docker Compose (Docker Compose Manager Plugin)

If you prefer managing stacks with Docker Compose:

1. Install the **Docker Compose Manager** plugin from the Unraid **Apps** tab.
2. Go to **Docker** $\rightarrow$ **Compose Stacks** $\rightarrow$ **Add New Stack**.
3. Name it `omnilink`.
4. Edit the `docker-compose.yml` and paste the contents of [`unraid/docker-compose.yml`](../unraid/docker-compose.yml):

```yaml
services:
  omnilink-ai:
    image: ghcr.io/vivekmaru/omnilink-ai:latest
    container_name: omnilink-ai
    restart: unless-stopped
    ports:
      - "3000:3000"
    environment:
      - NODE_ENV=production
      - PORT=3000
      # Home network only, without sign-in. For sign-in, see "Before you start".
      - OMNILINK_HOST=0.0.0.0
      - OMNILINK_UNSAFE_ALLOW_REMOTE_NO_AUTH=true
      # Optional: a key from AI_PROVIDERS.md
      - GEMINI_API_KEY=YOUR_KEY
    volumes:
      - /mnt/user/appdata/omnilink/data:/app/data
    healthcheck:
      test: ["CMD-SHELL", "curl -f http://localhost:3000/health || exit 1"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s
```

5. Click **Compose Up**.
6. **To update**: Click **Pull & Update** in the Compose Manager UI or run:
   ```bash
   cd /boot/config/plugins/dockerMan/compose/omnilink && docker compose pull && docker compose up -d
   ```

---

## Method 3: Local Git Clone on Unraid (Build Directly on Server)

If you do not want to use GitHub Container Registry and want to build directly on your Unraid server:

1. SSH into your Unraid server:
   ```bash
   ssh root@<unraid-ip>
   ```
2. Clone the repository into your appdata or custom directory:
   ```bash
   mkdir -p /mnt/user/appdata/omnilink-src
   git clone https://github.com/<your-username>/omnilink-ai.git /mnt/user/appdata/omnilink-src
   cd /mnt/user/appdata/omnilink-src
   ```
3. Create your `.env` file:
   ```bash
   cp .env.example .env
   # Edit .env: add the access settings from "Before you start", and an AI key if you want one
   ```
4. Build the image and start it:
   ```bash
   docker build -t ghcr.io/vivekmaru/omnilink-ai:latest .
   docker compose --env-file .env -f unraid/docker-compose.yml up -d
   ```
5. **To update in the future**:
   ```bash
   cd /mnt/user/appdata/omnilink-src
   git pull
   docker build -t ghcr.io/vivekmaru/omnilink-ai:latest .
   docker compose --env-file .env -f unraid/docker-compose.yml up -d
   ```
   *(You can also automate this via Unraid's **User Scripts** plugin to run on a weekly cron schedule!)*

---

## Remote Access & Reverse Proxy (HTTPS)

> [!CAUTION]
> **Turn on sign-in before you make OmniLink reachable from the internet.** The default local mode has no login, so anyone with the address could read, change and delete your library and use your AI credit. Set up [built-in password login](PHASE_1B_AUTHENTICATION.md#built-in-password-login) first, with `OMNILINK_APP_ORIGIN` set to your public `https://` address, and [create the owner account](PHASE_1B_AUTHENTICATION.md#create-the-owner-account-before-going-public). The first person to sign up owns the server.

To use the **Chrome Extension** and **mobile sharing**, and access OmniLink from outside your home network:

### Nginx Proxy Manager (NPM) on Unraid
1. Create a Proxy Host in NPM:
   - **Domain Names**: `links.yourdomain.com`
   - **Scheme**: `http`
   - **Forward Hostname / IP**: `<unraid-server-ip>`
   - **Forward Port**: `3000`
   - **Websockets Support**: `Enabled` (for real-time sync)
   - **SSL**: Request a Let's Encrypt Certificate (Force SSL `ON`, HTTP/2 `ON`).
2. Set the address and the number of proxies in your Unraid container settings:
   ```text
   OMNILINK_APP_ORIGIN=https://links.yourdomain.com
   OMNILINK_TRUST_PROXY=1
   ```

### Cloudflare Tunnel (Zero Trust)
1. Add a Public Hostname in your Cloudflare Zero Trust Dashboard:
   - **Subdomain**: `links`
   - **Domain**: `yourdomain.com`
   - **Service**: `HTTP` $\rightarrow$ `<unraid-server-ip>:3000`
2. Set `OMNILINK_APP_ORIGIN=https://links.yourdomain.com` and `OMNILINK_TRUST_PROXY=1`.

---

## Backup & Data Safety on Unraid

All SQLite databases, WAL files, and vector indices reside in `/mnt/user/appdata/omnilink/data`. OmniLink does not back itself up on a schedule. Earlier versions of this guide mentioned `AUTO_BACKUP_DAYS`; it has no effect.

1. **Unraid CA Appdata Backup Plugin**:
   - Install **Appdata Backup** from Unraid Community Applications.
   - Include `/mnt/user/appdata/omnilink` in your scheduled backup routine.
2. **In-App Encrypted Backups**:
   - Use OmniLink's built-in **Encrypted Vault Export** (`⌘B`) anytime to download an AES-GCM encrypted `.omnilink` snapshot.

---

## Troubleshooting & Verification

| Issue | Resolution |
| :--- | :--- |
| **Container shows unhealthy** | Check container logs in Unraid: `docker logs omnilink-ai`. Verify `/mnt/user/appdata/omnilink/data` has write permissions. |
| **Port 3000 is already in use** | Change the **Host Port** in Unraid template settings to `3080` or `4000` (leave container port as `3000`). |
| **The page does not open** | Check [Before you start](#before-you-start-decide-who-can-reach-it). If the log says "Refusing remote bind", the access settings are incomplete. |
| **AI is not working** | See [AI troubleshooting](AI_PROVIDERS.md#troubleshooting). In Unraid's template, enter keys without quotes. |
| **Database locked error** | SQLite WAL mode is enabled by default. Ensure your appdata share is on an XFS or BTRFS Cache pool (avoid NFS/SMB remote mounts). |
