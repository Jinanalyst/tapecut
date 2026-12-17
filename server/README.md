# Tapecut API

Small Express server behind Tapecut's **AI stock footage** search and its **credits**. Footage comes from **Pixabay** (or Pexels if only a Pexels key is set).
The editor itself stays a static site; only stock search and payments use this server.

- A browser gets a **credit key** (`tc_…`) and keeps it in local storage. The server stores only its SHA-256 hash.
- New keys get a small free trial (once per IP per day, with a daily cap).
- **Login by emailed 6-digit code** (no passwords, no Google). Logging in attaches the browser's guest credits to the email, merges credits bought as a guest on other devices, and issues a login token that works on any device.
- **One credit = one search**: Claude Opus turns the request into 3 stock video searches, then picks the best 6 clips. A failed search refunds the credit.
- Credits are sold as **one-time packs through Polar**. The checkout carries the key's hash in its metadata; credits are added by the `order.paid` webhook or when the buyer returns, whichever comes first, and never twice. `order.refunded` takes them back.
- Stock files are streamed through `/api/stock/file` (Pixabay and Pexels hosts only) so the editor can load them. Search results are cached for 24 hours, as Pixabay requires.

## Endpoints

| Method | Path | |
|---|---|---|
| GET | `/api/health` | Status and pack size |
| POST | `/api/key/new` | New credit key (+ trial credits) |
| GET | `/api/credits`, `/api/me` | Balance and email (`Authorization: Bearer tc_…`) |
| POST | `/api/auth/start` | `{email}` → emails a 6-digit code (one per 45 s, six an hour) |
| POST | `/api/auth/verify` | `{email, code}` → login token; merges the caller's guest credits |
| POST | `/api/auth/logout` | Revokes the login token |
| GET | `/api/admin/stats` | Admins: accounts, purchases, revenue estimate, AI cost, recent grants |
| POST | `/api/admin/grant` | Admins: `{email, credits}` gives credits (creates the account if needed) |
| POST | `/api/stock/search` | `{prompt, orientation}` → picked clips, spends 1 credit |
| GET | `/api/stock/file?u=` | Streams a stock video file |
| POST | `/api/checkout` | Creates a Polar checkout for the key |
| GET | `/api/checkout/confirm?checkout_id=` | Credits a paid checkout on return |
| POST | `/api/polar/webhook` | Polar webhooks (Standard Webhooks signature) |

## Environment variables

| Name | Required | |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes | Claude API key |
| `PIXABAY_API_KEY` | yes* | Free key from pixabay.com/api/docs (shown when logged in) |
| `PEXELS_API_KEY` | | Used only when no Pixabay key is set (Pexels has paused new keys) |
| `POLAR_ACCESS_TOKEN` | yes | Organization access token with `checkouts:read` and `checkouts:write` |
| `POLAR_PRODUCT_ID` | yes | The one-time credit pack product |
| `POLAR_WEBHOOK_SECRET` | yes | From the webhook endpoint in Polar |
| `DATABASE_URL` or `DB_HOST`/`DB_PORT`/`DB_NAME`/`DB_USER`/`DB_PASSWORD` | yes | MySQL. Tables are created on start |
| `SMTP_USER`, `SMTP_PASS` | yes | Mailbox that sends login codes, e.g. `support@reframepost.net` |
| `SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM` | | Default `smtp.hostinger.com`, `465`, `Tapecut <SMTP_USER>` |
| `ADMIN_EMAILS` | | Comma-separated admin emails: unlimited searches, dashboard, can give credits |
| `NODE_ENV` | | `production` refuses to run without a database |
| `ALLOWED_ORIGINS` | | Comma-separated editor origins (default `https://tapecut.reframepost.net`) |
| `SITE_URL` | | Where checkout returns (default `https://tapecut.reframepost.net`) |
| `PACK_CREDITS`, `PACK_PRICE_LABEL` | | Default `400`, `$29`. Must match the Polar product |
| `CLAUDE_MODEL` | | Default `claude-opus-5-5` |
| `TRIAL_CREDITS`, `TRIAL_DAILY_CAP` | | Default `3` per new visitor, `300` trials a day |
| `POLAR_API` | | `https://sandbox-api.polar.sh` to test with Polar's sandbox |
| `IP_SALT` | | Random string used when hashing IPs for the trial limit |

## Polar setup

1. Products → New product: **one-time** price, e.g. "Tapecut 400 AI credits", $29. Copy its ID into `POLAR_PRODUCT_ID`.
2. Settings → Developers → New token with `checkouts:read` and `checkouts:write` → `POLAR_ACCESS_TOKEN`.
3. Settings → Webhooks → Add endpoint `https://<api-domain>/api/polar/webhook`, format Raw, events `order.paid` and `order.refunded` → copy the secret into `POLAR_WEBHOOK_SECRET`.

## Run locally

```bash
cd server && npm install
ANTHROPIC_API_KEY=… PEXELS_API_KEY=… node server.js   # in-memory store when no database is set
```

In the editor, point to it with `localStorage.setItem('tapecut.api','http://localhost:3000')`.
