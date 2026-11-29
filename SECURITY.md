# Security Policy

## Reporting a vulnerability

Please do not open a public issue for security problems. Use GitHub's
"Report a vulnerability" (private security advisory) on this repository,
with steps to reproduce and the affected version/commit.

## Threat model

pickup-box is meant to run behind the bundled Caddy reverse proxy (HTTPS).

- **Senders** authenticate with a password (`Authorization: Bearer`). Only
  `sha256(password)` is kept in memory; uploads, shares and quota usage are
  attributed to that hash. Failed logins are limited per IP (10 per 15 min).
- **Recipients** are anonymous. A share is reachable by its 10-character
  random link or its numeric pickup code. Code guesses are limited per IP
  (10 per hour) and globally (300 per hour); with 6 digits and few live shares
  guessing is impractical, but pickup codes are meant for short-lived,
  non-sensitive transfers. Use a visit limit and a short expiry for sensitive
  files.
- **Visit limits** are enforced when the pickup page is opened; opening it
  yields a signed token (HMAC-SHA256, server secret generated on first start)
  that allows reloading and downloading for a few hours. Link-preview bots do
  not consume visits. A recipient can forward the tokenised URL; the limit is a
  convenience, not DRM.
- **Uploaded content** is classified by magic bytes, never by file name. Only
  images, video and audio may be shown inline, always with `X-Content-Type-
  Options: nosniff` and a sandboxing CSP; everything else (HTML, SVG, PDF, …)
  is served as an attachment. Pages use a strict CSP without inline scripts.
- **Live transfers** go browser-to-browser over a WebRTC data channel, which
  is always encrypted (DTLS). The server only relays signalling (SDP, ICE
  candidates, keys). A malicious server could in principle substitute the
  DTLS fingerprints in the relayed SDP (man in the middle); end-to-end
  encryption here therefore assumes the server software is not tampered with.
- **End-to-end encrypted shares** (the option on the send page, and every
  live-transfer fallback) are encrypted in the browser with AES-256-GCM before
  upload; file names and sizes are inside an encrypted manifest. The key is in
  the URL fragment, which browsers do not send to servers, or (live fallback)
  wrapped with an ECDH P-256 key agreed with the recipient's page. The server
  stores and serves ciphertext only. Trade-offs: no previews or zip, and the
  6-digit pickup code alone cannot decrypt — recipients need the full link.
  As with any web app, the JavaScript doing the encryption is served by the
  same server, so a compromised server could ship altered code.
- **Transport**: every request must arrive over HTTPS (directly or via the
  reverse proxy's `X-Forwarded-Proto`); plain HTTP is refused except on
  localhost, or when `PICKUP_ALLOW_HTTP=true` is set for testing.
- **Every share is end-to-end encrypted** by default: the server refuses to
  create unencrypted shares and the send page has no plaintext option.
  Operators who want code-only pickup, server previews and zip can opt in with
  `PICKUP_ALLOW_PLAINTEXT=true` (such shares are HTTPS in transit but stored
  unencrypted). Live transfers still pair by pickup code (DTLS end to end).
- **Storage** is content-addressed by SHA-256. Expired or revoked shares stop
  working immediately; their files are deleted by the garbage collector once
  no live share references them.
- `/metrics` is never forwarded by Caddy and only answers inside the container
  unless `PICKUP_METRICS_TOKEN` is set.

## Hardening checklist

1. Use a long random `PICKUP_PASSWORD` (the installer generates one).
2. Keep the server and the image updated (`docker compose pull && docker compose up -d`).
3. Give family members their own `PICKUP_USERS` accounts with a quota instead of sharing the admin password.
4. Keep `PICKUP_MIN_FREE_PERCENT` so uploads cannot fill the disk.
