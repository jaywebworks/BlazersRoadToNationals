# Passage — a private web proxy

Passage is a self-hosted web proxy with a clean, browser-like interface: tabs, an
address bar, back/forward/reload/home, loading indicators and clear error pages.
You type an address, your Passage server fetches the page, rewrites its links so
everything keeps flowing through the proxy, and shows it to you in a sandboxed viewer.

- **No dependencies.** Only Node.js (20.6 or newer). No `npm install` needed.
- **Strict SSRF protection.** It cannot be used to reach localhost, your LAN, cloud
  metadata endpoints or any other internal address.
- **Private by design.** No browsing history, cookies or credentials are stored
  anywhere: not on the server, not in your browser.


---

## Quick start (run locally)

```bash
cd web-proxy
npm start
```

Open **http://localhost:8080**. Type an address (`wikipedia.org`) or a search
(`best hiking trails`). Searches go to DuckDuckGo's HTML version.

Run the automated tests (unit + end-to-end against a local fake website):

```bash
npm test
```

Optional: copy `.env.example` to `.env`, edit it, then use `npm run start:env`.

| Variable | Default | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Interface to listen on. `0.0.0.0` = reachable from your network |
| `PORT` | `8080` | Port to listen on |
| `BASIC_AUTH_USER` / `BASIC_AUTH_PASS` | unset | Password-protect the whole app (**set these whenever `HOST` isn't 127.0.0.1**) |
| `ALLOWED_PORTS` | `80,443` | Destination ports the proxy may connect to |
| `HOST_ALLOWLIST` | empty | If set, only these domains (and subdomains) can be visited |
| `HOST_DENYLIST` | empty | Domains that are always refused |
| `REQUEST_TIMEOUT_MS` | `15000` | Time allowed for a site to respond |
| `MAX_REDIRECTS` | `5` | Redirect hops followed (each re-validated) |
| `MAX_RESPONSE_BYTES` | `52428800` | Cap for streamed files (50 MB) |
| `MAX_REWRITE_BYTES` | `8388608` | Cap for HTML/CSS that gets rewritten (8 MB, after decompression) |
| `RATE_LIMIT_PER_MINUTE` | `600` | Requests per client IP per minute (pages load many resources) |
| `MAX_CONCURRENT_UPSTREAM` | `64` | Simultaneous outbound requests |
| `TRUST_PROXY` | `0` | Set to `1` only behind your own reverse proxy (uses `X-Forwarded-For`) |

---

## Testing it on a network you own

1. **Find the server computer's LAN address.** macOS: `ipconfig getifaddr en0` ·
   Linux: `hostname -I` · Windows: `ipconfig` (look for "IPv4 Address"), e.g. `192.168.1.50`.

2. **Start Passage listening on the network, with a password:**

   ```bash
   HOST=0.0.0.0 BASIC_AUTH_USER=me BASIC_AUTH_PASS='a-long-password' npm start
   ```

   (Windows PowerShell: `$env:HOST="0.0.0.0"; $env:BASIC_AUTH_USER="me"; $env:BASIC_AUTH_PASS="a-long-password"; npm start`.)

3. **Allow the port through the server's firewall** if prompted (macOS/Windows show a
   dialog; on Linux with ufw: `sudo ufw allow from 192.168.1.0/24 to any port 8080`).

4. **From another device on the same Wi-Fi/LAN**, open `http://192.168.1.50:8080`
   and log in with the username/password.

5. **Things worth checking:**
   - Normal browsing: open a few sites, follow links, use back/forward, reload, home,
     open a link in a new tab with Ctrl/⌘-click, run a search.
   - **SSRF protection:** enter your router's address (`192.168.1.1`), the server's own
     address (`192.168.1.50:8080`), `localhost`, `169.254.169.254`, `http://2130706433/`
     (127.0.0.1 in decimal), `http://[::1]/` and a single-word host like `http://nas/`.
     Every one must show **"Destination blocked"**. This is deliberate. Passage will
     never proxy your own LAN devices, even for you.
   - Errors: a typo'd domain → "Couldn't find that site"; stop the server mid-session →
     "Can't reach Passage".
   - Privacy: there is no history page or saved data; close the tab and it's gone.
     Server logs contain no URLs.

6. Stop the server with Ctrl+C when finished. Don't port-forward it to the internet
   from your router unless you follow the deployment notes below.

---

## Deploying

Passage must be served from the **root of its own origin** (e.g. `https://proxy.example.net/`),
not a sub-path, because pages are rewritten to `/proxy?url=...`.

### Docker

```bash
docker build -t passage .
docker run -d --name passage -p 8080:8080 \
  -e BASIC_AUTH_USER=me -e BASIC_AUTH_PASS='a-long-password' \
  --restart unless-stopped passage
```

### systemd (bare Node.js)

```ini
# /etc/systemd/system/passage.service
[Service]
WorkingDirectory=/opt/passage/web-proxy
ExecStart=/usr/bin/node server/index.js
Environment=HOST=127.0.0.1 PORT=8080 TRUST_PROXY=1
Environment=BASIC_AUTH_USER=me BASIC_AUTH_PASS=a-long-password
User=passage
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
[Install]
WantedBy=multi-user.target
```

### HTTPS with a reverse proxy (recommended for anything internet-facing)

Caddy gets a certificate automatically:

```
proxy.example.net {
    reverse_proxy 127.0.0.1:8080
}
```

Set `TRUST_PROXY=1` so rate limiting sees real client IPs, keep Basic auth on (or put an
SSO layer in front), and consider `HOST_ALLOWLIST` if it's for a specific set of sites.
For defense in depth, run it on a host or container whose firewall also blocks egress
to private ranges.

---

## How it works

```
 Browser                                       Passage server                     Website
┌──────────────────────────────┐   GET /proxy?url=…   ┌───────────────────────┐   GET   ┌──────┐
│ UI (public/)                 │ ───────────────────► │ validate URL          │ ──────► │      │
│ tabs · address bar · history │                      │ safe DNS + connect    │ ◄────── │      │
│  ┌────────────────────────┐  │ ◄─────────────────── │ follow redirects      │         └──────┘
│  │ sandboxed <iframe>     │  │  rewritten HTML/CSS  │ rewrite HTML/CSS      │
│  │ proxied page + helper  │──┼── postMessage ──►    │ stream everything else│
│  └────────────────────────┘  │  (address, title)    └───────────────────────┘
└──────────────────────────────┘
```

```
web-proxy/
├── server/                 Backend (Node.js, no dependencies)
│   ├── index.js            HTTP server, routing, response headers, auth, limits
│   ├── security.js         SSRF protection: URL validation, IP classification, safe DNS lookup
│   ├── upstream.js         Fetching: redirects, timeouts, decompression, size caps
│   ├── rewrite.js          HTML/CSS rewriting and helper injection
│   ├── client/inject.js    Helper script that runs inside proxied pages
│   ├── pages.js            Error page
│   ├── static.js           Serves the UI with a strict CSP
│   ├── rateLimit.js        Per-IP request limiter
│   └── config.js           Environment configuration
├── public/                 Frontend (HTML, CSS, vanilla JS)
│   ├── index.html · styles.css · app.js · favicon.svg
└── test/                   node:test suites (security, rewriting, end-to-end)
```

### Security model

| Threat | Protection |
|---|---|
| SSRF to localhost / LAN / cloud metadata | Scheme allowlist (http/https), port allowlist, blocked internal hostnames (`localhost`, `*.local`, `*.internal`, single-label names, …) and a full list of private/reserved IPv4 + IPv6 ranges, including IPv4-mapped, NAT64 and 6to4 forms. Odd encodings (`2130706433`, `0x7f.1`, `[::ffff:127.0.0.1]`) are normalised first. |
| DNS rebinding | A custom `lookup` resolves the hostname, rejects it if *any* address is private, and the socket connects to exactly that checked address. |
| Redirect to an internal address | Redirects are followed manually; each hop is fully re-validated. |
| Proxied page attacking the UI | Pages run in an `<iframe sandbox>` **without** `allow-same-origin`, and every proxied response also carries `Content-Security-Policy: sandbox`, so even a /proxy URL opened directly runs in an opaque origin. Messages from frames are checked by sender window and field types. |
| Credential / data leakage | Only GET is forwarded; POST forms are refused. URLs containing `user:pass@` are refused. Cookies, `Authorization`, `Referer` and `X-Forwarded-For` are never sent upstream; `Set-Cookie` is never returned. WebSockets and beacons are disabled (they would bypass the proxy). |
| History retention | History lives only in page memory; responses are `Cache-Control: no-store`; logs never include URLs; the only thing saved is your theme choice. |
| Abuse / resource exhaustion | Optional Basic auth, per-IP rate limit, concurrency cap, timeouts, size caps measured *after* decompression (blocks gzip bombs). |
| UI hardening | Strict CSP (`script-src 'self'`, no inline script), `frame-ancestors 'none'`, `nosniff`, `no-referrer`, restrictive `Permissions-Policy`. |

### Known limitations

URL-rewriting proxies can't perfectly run every modern web app. Expect most
article/news/docs/search sites to work well. Things that won't work by design: logging in
or any POST form, WebSockets (live chat, some dashboards), sites that require cookies to
persist across tabs, and pages that need a real browser origin (service workers,
IndexedDB, some video players and CAPTCHAs). A proxied page's own scripts can also send
fake "title/address" messages to the UI. That can only change what the address bar
shows; any navigation still goes through the full SSRF checks.
