# Remote Access for Nia's Tag Dashboard on a Home Ubuntu PC

**Research ticket:** [#5](https://github.com/maheshagodekere/nia/issues/5)  
**Question:** What is the safest, lowest-maintenance way to expose Nia's single-user **Tag Dashboard** from a dedicated home Ubuntu PC so the user can access it securely from anywhere (phone and laptop away from home) without exposing an unauthenticated service to the public internet?

---

## Executive Summary

For a single-user **Tag Dashboard** running on a home Ubuntu PC alongside Nia's Telegram bot, two zero-open-port options clearly outperform traditional port forwarding:

1. **Tailscale (Tailnet + `tailscale serve` + MagicDNS)** is the **safest, lowest-maintenance, and most private default**. It requires zero open inbound ports, zero custom domain purchase, works behind residential CGNAT, encrypts end-to-end with WireGuard, provisions automatic Let's Encrypt HTTPS certificates on `*.ts.net`, and removes the need for a separate application login flow on a single-user tailnet (provided Nia binds strictly to `127.0.0.1`). The main trade-off is requiring the Tailscale client on the user's phone and laptop.
2. **Cloudflare Tunnel (`cloudflared`) + Cloudflare Access (Zero Trust)** is the **best clientless alternative** when opening **Tag Dashboard** URLs directly from Telegram on mobile or from any browser without running a VPN client is a priority. It also requires zero open inbound ports and works behind CGNAT, with built-in email One-Time PIN (OTP), Passkeys (WebAuthn), or Google OAuth on the $0 Zero Trust Free plan. Trade-offs: requires a custom domain on Cloudflare DNS, Cloudflare terminates TLS at its edge (inspectable plaintext in transit), and Google OAuth fails inside Telegram's embedded WebView (`disallowed_useragent`) unless using OTP/Passkeys or opening in the system browser.
3. **Self-hosted reverse proxy (Caddy/Nginx) + port forwarding or raw WireGuard** adds unnecessary operational overhead (router port forwarding, Dynamic DNS, CGNAT incompatibility, exposed public attack surface, and manual auth/hardening) without meaningful advantages for a single-user home deployment.
4. **Telegram connectivity is decoupled if Nia uses long polling (`getUpdates`):** long polling makes strictly outbound HTTPS calls to `api.telegram.org`, requiring zero inbound ports and working identically with Tailscale or Cloudflare Tunnel. Webhooks (`setWebhook`) require a public HTTPS endpoint on port `443`, `80`, `88`, or `8443` and introduce extra exposure/routing complexity that Nia does not need.

---

## Comparison Matrix

| Criterion | Tailscale (`tailscale serve` + MagicDNS) | Cloudflare Tunnel + Cloudflare Access | Caddy / Nginx + Port Forwarding | Self-Hosted WireGuard VPN |
| :--- | :--- | :--- | :--- | :--- |
| **Inbound router ports** | **0** (outbound NAT traversal / DERP) | **0** (outbound `cloudflared` TCP/UDP `7844`) | **2** (`80` + `443`, or `443` w/ DNS-01) | **1** (UDP `51820`) |
| **Works behind residential CGNAT** | **Yes** | **Yes** | **No** (needs routable public IP) | **No** (needs public IP or external relay) |
| **Custom domain required** | **No** (`<host>.<tailnet>.ts.net`) | **Yes** (domain on Cloudflare DNS) | **Yes** (plus Dynamic DNS) | Optional (Dynamic DNS for changing IP) |
| **TLS / HTTPS automation** | Automatic Let's Encrypt via MagicDNS | Automatic Universal SSL at Cloudflare edge | Automatic in Caddy; Certbot/cron in Nginx | None built-in (needs separate proxy + DNS-01) |
| **Client software on phone/laptop** | **Yes** (Tailscale app / VPN) | **No** (any standard web browser) | **No** (any standard web browser) | **Yes** (WireGuard app + manual keys) |
| **Authentication model** | WireGuard tailnet membership + optional `Tailscale-User-Login` header | Cloudflare Access (Email OTP, Passkeys, Google OAuth) + JWT | `basic_auth` or self-hosted SSO (`forward_auth` / `auth_request`) | WireGuard static peer keys |
| **Public attack surface** | **None** (not reachable from public internet) | Cloudflare edge + Access login page (origin hidden) | Public proxy + auth endpoint on home IP | Single silent UDP port on home IP |
| **End-to-end encryption (privacy)** | **Yes** (WireGuard peer-to-peer; control plane sees no payload) | **No** (Cloudflare terminates TLS at edge, re-encrypts over tunnel) | **Yes** (browser to home PC) | **Yes** (peer-to-peer WireGuard) |
| **Monetary cost** | **$0** (Personal plan) | **$0** Zero Trust Free + domain (~$10/yr) | Domain (~$10/yr) + free/paid DDNS | Free/paid DDNS |
| **Telegram `getUpdates` (long polling)** | Fully compatible (outbound only) | Fully compatible (outbound only) | Fully compatible (outbound only) | Fully compatible (outbound only) |
| **Telegram `setWebhook` (push)** | Not via `serve` (needs `tailscale funnel`) | Compatible (with Access bypass + secret token) | Compatible (port `443`) | Not reachable by Telegram servers |

---

## Option 1: Tailscale (Tailnet + Tailscale Serve + MagicDNS)

### Architecture & Zero Open Ports
Tailscale builds a WireGuard-encrypted mesh network (a **tailnet**) where peers initiate outbound connections and establish direct peer-to-peer tunnels using STUN discovery and UDP hole punching, requiring **zero open inbound firewall or router ports** ([Tailscale: Connection types](https://tailscale.com/kb/1257/connection-types)). When restrictive NATs or residential Carrier-Grade NAT (CGNAT) prevent direct hole punching, traffic automatically falls back through Tailscale's **DERP** (Designated Encrypted Relay for Packets) relays while remaining end-to-end WireGuard-encrypted ([Tailscale: Connection types](https://tailscale.com/kb/1257/connection-types)).

### MagicDNS, Automatic HTTPS, and Tailscale Serve
- **MagicDNS** assigns stable human-readable hostnames (`<machine>.<tailnet>.ts.net`) to every node on the tailnet ([Tailscale: MagicDNS](https://tailscale.com/kb/1081/magicdns)).
- **Automatic HTTPS** integrates with Let's Encrypt to provision and renew trusted TLS certificates for `.ts.net` machine hostnames once MagicDNS and HTTPS certificates are enabled in the Tailscale Admin Console ([Tailscale: Enabling HTTPS](https://tailscale.com/kb/1153/enabling-https)).
  - *Privacy note:* Let's Encrypt publishes issued certificate hostnames to public Certificate Transparency (CT) logs. Tailscale mitigates identity disclosure by using randomly generated/obfuscated tailnet domain names (e.g., `yak-bebop.ts.net`), though individual machine hostnames appear in CT logs ([Tailscale: Enabling HTTPS](https://tailscale.com/kb/1153/enabling-https)).
- **Tailscale Serve (`tailscale serve`)** acts as a tailnet-only reverse proxy that terminates HTTPS on `https://<machine>.<tailnet>.ts.net` and forwards requests to a local port (e.g., `http://127.0.0.1:8080`) strictly for authenticated devices inside the tailnet—never exposing the port to the public internet ([Tailscale: Tailscale Serve](https://tailscale.com/kb/1312/serve)).

### Free Plan (Personal) Limits
Tailscale's **Personal** plan is **$0/month** and includes ([Tailscale Pricing](https://tailscale.com/pricing), [Tailscale: Free plans and discounts](https://tailscale.com/kb/1154)):
- Up to **6 users** in a single tailnet
- **Unlimited user devices** (laptops, phones, home PCs registered to those users)
- Up to **50 tagged resources** and **3 ACL groups**
- Full access to **MagicDNS**, **automatic HTTPS certificates**, **Tailscale Serve**, and **Tailscale Funnel** at no extra charge ([Tailscale: Enabling HTTPS](https://tailscale.com/kb/1153/enabling-https), [Tailscale: Tailscale Serve](https://tailscale.com/kb/1312/serve)).

### Mobile & Laptop Ergonomics
- **Laptops (macOS/Windows/Linux):** Native background client; once signed in, navigating to `https://nia.<tailnet>.ts.net` feels identical to any HTTPS site with negligible overhead.
- **Mobile (iOS/Android) always-on UX & battery:**
  - **iOS** supports native **VPN On Demand** inside the Tailscale app, letting the OS automatically connect/disconnect the tunnel based on Wi-Fi SSID or cellular state ([Tailscale: VPN On Demand for iOS and macOS](https://tailscale.com/kb/1291/ios-vpn-on-demand)).
  - **Android** uses native OS **Always-on VPN** settings or a Quick Settings toggle.
  - **Battery trade-off:** Keeping the mesh tunnel active continuously maintains idle sockets to the control plane and DERP relays, and frequent Wi-Fi/cellular radio handoffs can cause noticeable standby battery drain if left always-on over poor cellular connections. Avoiding **Exit Nodes** (so only `.ts.net` traffic traverses the tunnel, not general internet traffic) minimizes drain, and users can alternatively toggle Tailscale on demand via iOS Shortcuts or Android Quick Settings when checking the **Tag Dashboard**.

### Is App-Level Authentication Needed on a Single-User Tailnet?
For a **strictly single-user tailnet**, separate app-level login/password authentication is **not required** if three deployment invariants are enforced:

1. **Bind Nia's Tag Dashboard exclusively to loopback (`127.0.0.1:<port>`).** Never bind to `0.0.0.0` or the LAN/tailnet IP; otherwise devices on the home LAN (or other tailnet nodes) could bypass `tailscale serve` directly ([Tailscale: Tailscale Serve](https://tailscale.com/kb/1312/serve)).
2. **Leverage Tailscale Serve identity headers (optional defense-in-depth).** `tailscale serve` automatically injects `Tailscale-User-Login`, `Tailscale-User-Name`, and `Tailscale-User-Profile-Pic` into proxied requests from authenticated user devices, and **automatically strips any pre-existing copies of those headers** from incoming client requests to prevent spoofing ([Tailscale: Tailscale Serve](https://tailscale.com/kb/1312/serve)). Checking that `Tailscale-User-Login` matches the owner's identity takes ~5 lines of middleware and guards against accidental multi-user sharing later.
3. **Harden tailnet lifecycle controls:**
   - **Key Expiry:** Node keys expire automatically (default 180 days, configurable 3–180 days), requiring periodic IdP re-authentication; expiry can be selectively disabled on the headless home Ubuntu PC ([Tailscale: Key expiry](https://tailscale.com/kb/1028/key-expiry)).
   - **Device Approval** (manual admin approval before any newly authenticated device can join) or **Tailnet Lock** (cryptographic node signing so even a compromised coordination server cannot inject a rogue node; mutually exclusive with Device Approval) ([Tailscale: Device approval](https://tailscale.com/kb/1098/machine-approval), [Tailscale: Tailnet Lock](https://tailscale.com/kb/1226/tailnet-lock)).
   - **Grants (ACLs):** Deny-by-default tailnet policy file restricting access to the Ubuntu PC's HTTPS port exclusively to the owner's user identity ([Tailscale: Grants](https://tailscale.com/kb/1324/acl-grants)).

*Limitation:* If the user wants to open the **Tag Dashboard** from a work laptop where VPN clients cannot be installed, or from a borrowed device, Tailscale cannot connect without client installation.

---

## Option 2: Cloudflare Tunnel (`cloudflared`) + Cloudflare Access (Zero Trust)

### Architecture & Zero Open Ports
Cloudflare Tunnel runs the lightweight `cloudflared` daemon on the home Ubuntu PC, which establishes **outbound-only encrypted connections** to Cloudflare's global edge network over **port `7844`** (UDP/QUIC or TCP/HTTP2) ([Cloudflare One: Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)). Like Tailscale, it requires **zero open inbound router ports** and works seamlessly behind residential CGNAT and dynamic home IPs.

### Custom Domain Requirement
- **Production (Named Tunnels + Access):** Requires a **custom domain** whose DNS is managed by Cloudflare (e.g., `nia.example.com`). Cloudflare automatically provisions and renews edge HTTPS certificates via Universal SSL.
- **Quick Tunnels (`*.trycloudflare.com`):** Accountless ephemeral URLs (`cloudflared tunnel --url http://localhost:8080`) that change on every restart, have low concurrent request limits, do not support custom domains or Server-Sent Events (SSE), and are unsuitable for a permanent **Tag Dashboard** ([Cloudflare One: Quick Tunnels](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/)).

### Zero Trust Free Plan Limits
Cloudflare One / Zero Trust offers a **$0/month Free plan** with generous limits for a single user ([Cloudflare One: Account limits](https://developers.cloudflare.com/cloudflare-one/reference/account-limits/)):
- Up to **50 users (seats)**
- Up to **1,000 `cloudflared` tunnels** and **50,000 routes** per account
- Up to **50 custom Access applications** per account
- Includes Cloudflare Tunnel and Cloudflare Access policies at $0/month (only cost is annual registration of the custom domain).

### Authentication Without a VPN Client
Cloudflare Access sits in front of the custom domain at Cloudflare's edge, authenticating requests before any traffic enters the tunnel to the home PC:
- **Email One-Time PIN (OTP):** Built-in with zero external IdP configuration; sends a 6-digit code valid for **10 minutes** to an allowlisted email address ([Cloudflare One: One-time PIN](https://developers.cloudflare.com/cloudflare-one/identity/idp/one-time-pin/)).
- **Passkeys (WebAuthn):** Native login using Touch ID, Face ID, Windows Hello, hardware keys, or password managers supporting discoverable credentials ([Cloudflare One: Passkeys](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/passkeys/)).
- **Google OAuth (and GitHub/OIDC):** Configurable external IdP via Google Cloud Console credentials.
- **Session Persistence:** Application and global session durations are configurable up to **30 days (`720h` / 1 month)**, avoiding frequent re-logins on trusted personal devices ([Cloudflare One: Session management](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/)).

### Opening Tag Dashboard URLs Directly from Telegram Mobile
- **Major UX advantage:** Any phone, tablet, or laptop can tap a **Tag Dashboard** URL and log in through a standard web browser with **zero VPN app installed or toggled**.
- **Critical Google OAuth / WebView caveat:** Google's OAuth 2.0 Secure Browser Policy explicitly blocks OAuth sign-ins inside embedded WebViews with **`Error 403: disallowed_useragent`** ([Google OAuth 2.0 Policies](https://developers.google.com/identity/protocols/oauth2/policies)). If the user taps a Cloudflare-Access-protected URL inside Telegram's built-in in-app browser and attempts **Google OAuth**, login will fail until the user taps "Open in Safari/Chrome."
  - **Mitigation:** Configure **Email OTP** and/or **Passkeys** in Cloudflare Access (avoiding Google OAuth redirect blocks), and/or set Telegram mobile to open external URLs in the system default browser so the 30-day `CF_Authorization` cookie persists reliably across visits.

### Origin Validation & Privacy Trade-Off
- **JWT Verification:** Cloudflare Access attaches a signed RS256 JWT in the `Cf-Access-Jwt-Assertion` header (and `CF_Authorization` cookie), verifiable against `https://<team-name>.cloudflareaccess.com/cdn-cgi/access/certs` (keys rotate every 6 weeks) ([Cloudflare One: Validate JWTs](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)).
- **Zero-code origin enforcement:** `cloudflared` natively supports validating the Access JWT before forwarding requests to `127.0.0.1` via its `access` (`Protect with Access`) origin configuration (`required: true`, `team_domain`, `aud`) ([Cloudflare One: Origin parameters](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configuration/origin-parameters/)). As with Tailscale, Nia's HTTP server should bind only to `127.0.0.1`.
- **Privacy / Trust Boundary:** Unlike Tailscale's end-to-end WireGuard encryption, **Cloudflare terminates TLS at its edge** to apply Access policies and re-encrypts over the tunnel to `cloudflared`. Cloudflare's edge infrastructure technically has plaintext visibility into **Tag Dashboard** traffic (saved **Bookmarks**, **Tags**, and summaries).

---

## Option 3: Self-Hosted Reverse Proxy (Caddy/Nginx) + Port Forwarding / WireGuard

### A. Reverse Proxy (Caddy or Nginx) + Router Port Forwarding
- **Caddy** dramatically reduces TLS toil via built-in **Automatic HTTPS** (ACME provisioning via Let's Encrypt / ZeroSSL, automatic HTTP→HTTPS redirects, and zero-downtime background renewal) paired with `reverse_proxy`, `basic_auth`, or `forward_auth` (delegating to Authelia/Authentik) ([Caddy: Automatic HTTPS](https://caddyserver.com/docs/automatic-https), [Caddy: `forward_auth`](https://caddyserver.com/docs/caddyfile/directives/forward_auth)).
- **Nginx** requires separate ACME tooling (such as Certbot renewing 90-day Let's Encrypt certificates ~30 days before expiry) and uses `ngx_http_auth_basic_module` or `ngx_http_auth_request_module` (which delegates to an external auth daemon) ([Let's Encrypt: Challenge Types](https://letsencrypt.org/docs/challenge-types/), [NGINX: `ngx_http_auth_basic_module`](https://nginx.org/en/docs/http/ngx_http_auth_basic_module.html), [NGINX: `ngx_http_auth_request_module`](https://nginx.org/en/docs/http/ngx_http_auth_request_module.html)).

**Why this is higher-risk and higher-maintenance on a home PC:**
- **Port forwarding & CGNAT blocker:** Standard ACME **HTTP-01** validation requires inbound **port `80`** plus **port `443`** forwarded on the home router ([Let's Encrypt: Challenge Types](https://letsencrypt.org/docs/challenge-types/)). While **DNS-01** avoids opening port `80` (requiring DNS provider API credentials), serving traffic still requires forwarding port `443` to a publicly routable IP—which **fails completely behind residential CGNAT** or ISP port blocking.
- **Dynamic DNS (DDNS):** Residential IP addresses change periodically, requiring a DDNS updater daemon to keep DNS A/AAAA records synchronized.
- **Public attack surface & auth maintenance:** Exposing port `443` directly on a home IP attracts automated vulnerability scanners and credential-stuffing traffic. HTTP `basic_auth` has poor mobile UX and no MFA/session revocation; proper SSO + MFA (`forward_auth` + Authelia/Authentik) means self-hosting, patching, and backing up an entire identity stack for one user.

### B. Self-Hosted WireGuard VPN
Raw **WireGuard** avoids exposing an HTTP server to the public internet and stays cryptographically silent to unauthenticated packets, encrypting all traffic end-to-end ([WireGuard Quick Start](https://www.wireguard.com/quickstart/)).

**Why Tailscale beats raw WireGuard for Nia:**
- Still requires forwarding an inbound UDP port (`ListenPort`, default `51820`) on the home router and configuring `Endpoint` / `PersistentKeepalive` for NAT traversal ([WireGuard Quick Start](https://www.wireguard.com/quickstart/)).
- **Fails behind residential CGNAT** unless the user rents and maintains a separate cloud VPS as a relay.
- Requires DDNS for dynamic home IPs, manual public/private key generation and distribution per device, and separate TLS setup (e.g., Caddy + DNS-01) if trusted browser HTTPS is desired.

---

## Interaction with Telegram Connectivity

The Telegram Bot API provides two **mutually exclusive** ways to receive updates ([Telegram Bot API](https://core.telegram.org/bots/api)):

1. **Long Polling (`getUpdates`):**
   - Nia's Ubuntu PC initiates **outbound-only HTTPS requests** to `api.telegram.org`.
   - Requires **zero inbound ports**, **zero public IP**, and **zero public TLS certificates**.
   - **Zero coupling with remote access:** Whether the **Tag Dashboard** uses Tailscale Serve, Cloudflare Tunnel, or localhost-only access has **no effect** on Telegram bot connectivity.
2. **Webhooks (`setWebhook`):**
   - Telegram pushes updates via HTTPS `POST` to a **publicly reachable** URL on ports **`443`, `80`, `88`, or `8443`** with a valid TLS certificate (or uploaded self-signed cert) ([Telegram Bot API](https://core.telegram.org/bots/api), [Marvin's Marvellous Guide to All Things Webhook](https://core.telegram.org/bots/webhooks)).
   - Endpoints must verify the `X-Telegram-Bot-Api-Secret-Token` header configured via `setWebhook`'s `secret_token` parameter ([Telegram Bot API](https://core.telegram.org/bots/api)).
   - **Impact by remote-access option:**
     - **Tailscale Serve** is private to the tailnet and **cannot** receive Telegram webhooks. Supporting webhooks would require exposing a public endpoint via **Tailscale Funnel** ([Tailscale: Tailscale Funnel](https://tailscale.com/kb/1223/tailscale-funnel)) on a dedicated path, introducing a public surface otherwise avoided.
     - **Cloudflare Tunnel** can support webhooks by creating a Cloudflare Access **Bypass** policy strictly for the webhook path (e.g., `/telegram/webhook`) while keeping Access enforced on all **Tag Dashboard** routes, and validating `X-Telegram-Bot-Api-Secret-Token` in Nia.
     - **Caddy/Nginx + Port Forwarding** can accept webhooks on port `443`, inheriting all CGNAT/DDNS/exposure drawbacks.

**Practical takeaway for Nia:** Use **Telegram `getUpdates` (long polling)** for Nia's single-user home deployment. It keeps the bot 100% outbound-only and completely decoupled from whichever remote-access layer serves the **Tag Dashboard**.

---

## Recommendation for Nia

1. **Primary recommendation — Tailscale (`tailscale serve` + MagicDNS) + Telegram `getUpdates`:**
   - **Why:** Zero public attack surface, zero open router ports, zero cost, no custom domain or DDNS to maintain, CGNAT-proof, automatic Let's Encrypt HTTPS, end-to-end WireGuard encryption, and zero app login UI to build or maintain.
   - **Required implementation guardrails:**
     - Bind Nia's **Tag Dashboard** HTTP server strictly to `127.0.0.1:<port>` (never `0.0.0.0`).
     - Expose only via `tailscale serve --bg http://127.0.0.1:<port>`.
     - Optionally enforce `Tailscale-User-Login` allowlist in Nia's HTTP middleware for defense-in-depth.
     - Enable Device Approval (or Tailnet Lock) and disable key expiry only on the dedicated home Ubuntu PC.
     - On mobile, avoid Exit Nodes; use iOS VPN On Demand or Quick Settings toggling to prevent standby battery drain.

2. **Alternative recommendation — Cloudflare Tunnel (`cloudflared`) + Cloudflare Access (Email OTP + Passkeys) + Telegram `getUpdates`:**
   - **Choose this instead if** the user frequently opens **Tag Dashboard** URLs straight from Telegram on mobile without wanting a VPN client running, or needs access from restricted work/borrowed devices where Tailscale cannot be installed—and is comfortable paying ~$10/yr for a custom domain and trusting Cloudflare with edge TLS termination.
   - **Required implementation guardrails:**
     - Bind Nia's **Tag Dashboard** strictly to `127.0.0.1:<port>`.
     - Enable **Email OTP** and **Passkeys** (set 30-day session duration) rather than relying solely on Google OAuth, avoiding Telegram in-app WebView `disallowed_useragent` failures.
     - Enable `cloudflared`'s built-in `Protect with Access` JWT verification (`access.required: true`, `team_domain`, `aud`) so unauthenticated requests cannot traverse the connector.

---

## Primary Sources

- **Tailscale**
  - [Tailscale Serve (KB 1312)](https://tailscale.com/kb/1312/serve)
  - [Tailscale Funnel (KB 1223)](https://tailscale.com/kb/1223/tailscale-funnel)
  - [Enabling HTTPS (KB 1153)](https://tailscale.com/kb/1153/enabling-https)
  - [MagicDNS (KB 1081)](https://tailscale.com/kb/1081/magicdns)
  - [Connection types & NAT traversal (KB 1257)](https://tailscale.com/kb/1257/connection-types)
  - [Using VPN On Demand for iOS and macOS (KB 1291)](https://tailscale.com/kb/1291/ios-vpn-on-demand)
  - [Key expiry (KB 1028)](https://tailscale.com/kb/1028/key-expiry)
  - [Device approval (KB 1098)](https://tailscale.com/kb/1098/machine-approval)
  - [Tailnet Lock (KB 1226)](https://tailscale.com/kb/1226/tailnet-lock)
  - [Grants (KB 1324)](https://tailscale.com/kb/1324/acl-grants)
  - [Tailscale Pricing](https://tailscale.com/pricing) & [Free plans and discounts (KB 1154)](https://tailscale.com/kb/1154)
- **Cloudflare**
  - [Cloudflare One: Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
  - [Cloudflare One: Quick Tunnels (`trycloudflare.com`)](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/)
  - [Cloudflare One: Tunnel Origin Parameters (`Protect with Access`)](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configuration/origin-parameters/)
  - [Cloudflare One: Account Limits](https://developers.cloudflare.com/cloudflare-one/reference/account-limits/)
  - [Cloudflare One: One-Time PIN](https://developers.cloudflare.com/cloudflare-one/identity/idp/one-time-pin/)
  - [Cloudflare One: Passkeys](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/passkeys/)
  - [Cloudflare One: Session Management](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/)
  - [Cloudflare One: Validate JWTs (`Cf-Access-Jwt-Assertion`)](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
- **Google OAuth**
  - [Google Identity: OAuth 2.0 Policies (Secure Browsers / Embedded WebViews)](https://developers.google.com/identity/protocols/oauth2/policies)
- **Caddy, NGINX, Let's Encrypt, and WireGuard**
  - [Caddy Docs: Automatic HTTPS](https://caddyserver.com/docs/automatic-https)
  - [Caddy Docs: `forward_auth`](https://caddyserver.com/docs/caddyfile/directives/forward_auth)
  - [NGINX Docs: `ngx_http_auth_basic_module`](https://nginx.org/en/docs/http/ngx_http_auth_basic_module.html)
  - [NGINX Docs: `ngx_http_auth_request_module`](https://nginx.org/en/docs/http/ngx_http_auth_request_module.html)
  - [Let's Encrypt Docs: Challenge Types (HTTP-01 / DNS-01)](https://letsencrypt.org/docs/challenge-types/)
  - [WireGuard Quick Start](https://www.wireguard.com/quickstart/)
- **Telegram**
  - [Telegram Bot API (`getUpdates`, `setWebhook`, `secret_token`)](https://core.telegram.org/bots/api)
  - [Telegram: Marvin's Marvellous Guide to All Things Webhook](https://core.telegram.org/bots/webhooks)
