# Kotha21 — real server version

**Kotha21 — From Sylhet to the whole country, talk with ease.**

A WhatsApp-style chat website with real accounts: sign up with first name,
last name, email and phone number, verify with a 6-digit code sent to your
email, then message, post status, and make audio/video calls (HD 720p /
Full HD 1080p) with other users. It works in a **mobile phone browser** and
a **desktop browser**, and a phone user and a desktop user can talk to each
other — they only need to open the same website address.

- Blue theme, all text in English
- Desktop: two panes (chat list + open chat). Mobile: one pane, the chat
  slides over the list with a back button
- Online green dot + last seen, typing indicator, read ticks, emoji picker,
  profile pictures, status (24 hours), call history
- Admin panel behind a small shield icon (no "Admin" label). The admin can
  view all chats and disable users for moderation and safety. This is
  **disclosed in the Privacy Policy** inside the site — it is not secret.

## Technology

Node.js (≥ 22.5) + WebSocket (`ws`). Database: **external Postgres** when
`DATABASE_URL` is set (required on Render's free tier — see below), or a
local SQLite file for development. Email: **Resend HTTPS API** (works on
Render free, where SMTP ports are blocked) or SMTP on hosts that allow it.
Calls use WebRTC; the server only passes the call signals between
browsers, the audio/video goes browser-to-browser (or through your TURN
server when a direct connection is blocked). Profile pictures are stored
as small data-URL text **in the database**, so no feature needs local disk.

## Run it on your own computer (test first)

```bash
cd kotha21-server
npm install
cp .env.example .env     # then edit .env: set SESSION_SECRET and ADMIN_EMAIL;
                         # leave DATABASE_URL empty locally to use SQLite
npm start
```

Open <http://localhost:3000>. Sign up with the `ADMIN_EMAIL` address to get
the admin shield icon. Sign up a second account in another browser (or a
private window) and message/call between them.

**Dev mode email:** if `SMTP_HOST` is empty, no real email is sent. The
6-digit code is printed in the server console and shown on the sign-up
screen, clearly marked "Local dev mode". This is only for testing on your
own computer. **Never run a public site like this** — set real SMTP first
(see below), because in dev mode anyone could verify any email address.

**Test on your phone on the same Wi-Fi:** run the server, find your
computer's local IP address (for example `192.168.1.20`), and open
`http://192.168.1.20:3000` on the phone. Messaging works like this.
Camera/microphone usually do **not** work over plain `http://` on a phone
(see "Camera and microphone" below) — for calls, use the deployed HTTPS
site.

Run the automated end-to-end test (two users sign up, message each other,
presence, call signaling, admin access, non-admin blocked):

```bash
npm test
```

## Camera and microphone (mobile + desktop)

- Browsers only allow camera/mic on **secure pages**: `https://…` or
  `http://localhost`. A public site must have HTTPS (the hosts below give
  free HTTPS automatically, also for your own domain).
- The first time a user starts or accepts a call, the browser asks
  "Allow camera and microphone?" — the user must tap **Allow**. If they
  tapped Block by mistake, they must re-allow it in the browser's site
  settings, then reload.
- Audio calls need only the microphone; video calls need camera + mic.
- Keep the browser tab in front during a call. On phones, locking the
  screen or switching apps can pause the camera.
- HD 720p is a good default. Full HD 1080p needs a good camera and a fast
  connection on both sides; on slow mobile data the browser lowers quality
  by itself so the call can continue.
- Many mobile networks block direct browser-to-browser connections. If
  calls connect on Wi-Fi but fail on mobile data, you need a **TURN
  server** (see below). This is normal for every WebRTC app.

## Publish on Render's free tier (check with real people)

Yes — after opening a free Render account you can publish Kotha21 and get
a free public address like **`https://kotha21.onrender.com`**. Three
free-tier limits shape the setup, and this project is already built for
them:

1. **No persistent disk.** Anything written to local files (a SQLite
   database, uploads) is **lost on every restart, redeploy, and
   spin-down**. → Accounts, messages, sessions, statuses, call history
   **and profile pictures** all live in an **external Postgres database**
   (`DATABASE_URL`). Nothing is stored on Render's disk.
2. **SMTP ports are blocked** (25/465/587), so classic SMTP email cannot
   send OTP codes from Render free. → OTP email goes through the
   **Resend HTTPS API** (`EMAIL_PROVIDER=resend`), which uses normal
   HTTPS and works.
3. **Sleep after ~15 minutes idle.** The first visit after a quiet period
   takes roughly a minute to wake up; after that it is normal speed.
   Presence/"online" also resets when it sleeps. This is fine for
   checking with real people; a paid Render instance removes the sleep.

### Free accounts you need first (all free tiers)

1. **Render** — render.com (the website host; gives the free
   `*.onrender.com` address and free HTTPS).
2. **Neon** — neon.tech **or Supabase** — supabase.com (free Postgres
   database; this is where accounts/messages/profile pictures survive).
3. **Brevo** — brevo.com (free HTTPS email API for OTP codes; verify
   one sender email and OTP mail can reach real people before you own
   a domain). Resend (resend.com) also works — see Email section.
4. A **GitHub** account to hold this code folder (Render deploys from a
   Git repository).

### Exact steps

1. **Database:** In Neon (or Supabase), create a free project/database
   and copy the **connection string**. It looks like
   `postgresql://user:password@ep-xxxx.aws.neon.tech/kotha21?sslmode=require`.
   Keep it secret — it is a password.
2. **Email:** In **Brevo**, verify one **sender email address** (for
   example your Gmail — Brevo emails you a confirmation link) and create
   an **API key**. OTP mail from that verified sender can reach real
   people on the free tier, no domain needed yet. (Resend alternative:
   create an API key and send from `onboarding@resend.dev` for testing,
   but that test sender may only deliver to **your own** account email
   until you verify a domain you own.)
3. **Code:** Put this folder in a GitHub repository.
4. **Render:** New + → **Blueprint** → connect the repository. Render
   reads `render.yaml` in this folder, creates the free web service
   named `kotha21`, and asks you for the secret values:
   - `DATABASE_URL` = the Neon/Supabase connection string from step 1
   - `BREVO_API_KEY` = the key from step 2, and `MAIL_FROM` = your
     Brevo-verified sender email
   - `ADMIN_EMAIL` = your email (this account becomes the admin)
   - TURN values: leave empty for the first check.
   Everything else (production mode, secure cookies, Brevo provider,
   generated `SESSION_SECRET`) is preset in `render.yaml`.
   *(No Blueprint? Create a Web Service manually: runtime Node, plan
   Free, build `npm install`, start `npm start`, health check
   `/api/health`, and copy every variable from `.env.example`.)*
5. **Deploy** and open **`https://kotha21.onrender.com`** (your exact
   name may differ if `kotha21` is taken — Render shows the address).
   The first load after idle can take ~a minute (sleep/wake).
6. **Check with real people:** sign up with your `ADMIN_EMAIL` (you get
   the shield icon), then sign up a second account on your phone, and
   test message + call phone↔desktop. The OTP email should arrive from
   **"Kotha21"**. If sign-up says the email could not be sent, check
   `BREVO_API_KEY`/`MAIL_FROM` in Render's Environment settings and the
   Brevo dashboard logs.
7. **Data safety check:** restart the service in Render (Manual Deploy →
   Deploy latest commit, or wait for a spin-down), then log in again —
   your account and messages must still be there, because they live in
   Postgres, not on Render's disk.

### Free address first, paid domain later

- **Free first:** the `*.onrender.com` address already has HTTPS, so
  camera/mic and calls work. Use it to check everything with real people.
- **Paid domain later:** buy a domain (for example `kotha21.com`) from
  any registrar, then in Render open the service → Settings → Custom
  Domains → add it. Render shows the DNS record to create at the
  registrar (usually a `CNAME` for `www` and an `A`/`ALIAS` record for
  the root domain). Add exactly what Render shows and wait for DNS + the
  free HTTPS certificate. Also verify that domain in Resend and set
  `MAIL_FROM=no-reply@yourdomain.com` so OTP emails come from your domain
  and reach everyone.

### Other hosts

Any host that runs a **Node.js server with WebSockets** works the same
way (Railway, Fly.io, a small VPS): build `npm install`, start
`npm start`, Node ≥ 22, and set the variables from `.env.example`.
With `DATABASE_URL` set you do not need a persistent disk anywhere;
without it the server falls back to a local SQLite file, which is only
safe on a host with a real persistent disk (point `DATABASE_PATH` at it).

## Email (OTP codes) — Brevo/Resend HTTPS API (Render) or SMTP

Sign-up sends a 6-digit code from **"Kotha21"** with subject
**"Kotha21 — Verify your email"**. Codes expire in 10 minutes and lock
after 5 wrong attempts.

**On Render free, use an HTTPS email API** (SMTP ports 25/465/587 are
blocked there). Recommended before you own a domain — **Brevo**: verify
one sender email address in Brevo, then OTP mail reaches anyone:

```
EMAIL_PROVIDER=brevo
BREVO_API_KEY=xkeysib-your_api_key
MAIL_FROM=your-verified-sender@example.com
```

**Resend alternative:**

```
EMAIL_PROVIDER=resend
RESEND_API_KEY=re_your_api_key
MAIL_FROM=onboarding@resend.dev
```

`onboarding@resend.dev` is Resend's test sender — good for checking, but
it may only deliver to your own Resend account email. For real users
with Resend, verify a domain you own (add its SPF/DKIM DNS records at
your registrar) and set `MAIL_FROM=no-reply@yourdomain.com`.

**SMTP alternative** (hosts that allow SMTP ports — not Render free):

```
EMAIL_PROVIDER=smtp
SMTP_HOST=smtp.your-provider.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-smtp-username
SMTP_PASS=your-smtp-password-or-api-key
MAIL_FROM=no-reply@yourdomain.com
```

With neither configured, local dev mode shows the code on screen and in
the server console. That is only for testing on your own computer —
never enable `ALLOW_DEV_OTP` on a public site.

## Calls — TURN server setup

STUN (default: Google's public STUN) is enough when both browsers can reach
each other directly. For reliable calls on mobile data you need TURN.
Two ways:

1. **Hosted TURN** (easiest): sign up with a TURN provider, then set
   `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` from their dashboard.
2. **Your own coturn** on a small VPS: install coturn, open UDP/TCP 3478
   (and 5349 for TLS) plus the relay port range, create a user, then set
   the same three variables, for example
   `TURN_URLS=turn:turn.yourdomain.com:3478,turns:turn.yourdomain.com:5349`.

Test calls in this order: desktop↔desktop on Wi-Fi, phone↔desktop on
Wi-Fi, then phone on mobile data ↔ desktop. If only the last one fails,
it is almost always TURN.

## Admin

- The account whose email equals `ADMIN_EMAIL` is the admin. After logging
  in, a small **shield icon** appears at the bottom of the sidebar (no
  "Admin" label is shown to normal users, and normal users never see the
  shield).
- The panel shows user/message/call counts, all users (disable/enable),
  and all conversations; open one to read it or delete a message.
- Admin access is checked on the server for every admin request — hiding
  the icon is only cosmetic.
- The Privacy Policy in the site tells users, in plain words, that an
  admin can view chats for moderation and safety. Keep that disclosure.

## Settings reference

See `.env.example` — every variable is explained there.

## Security notes

- Passwords are hashed with scrypt; OTP codes are stored hashed, expire in
  10 minutes, and lock after 5 wrong tries; sessions are random tokens in
  HttpOnly cookies; auth endpoints are rate-limited.
- Always run public sites over HTTPS with a strong `SESSION_SECRET`, a
  real email provider (Resend/SMTP), and `ALLOW_DEV_OTP=false`.
- On Render free, never rely on local files: keep `DATABASE_URL` set so
  accounts, messages and profile pictures survive restarts. Use your
  Postgres provider's backups/exports.
- This is a small, single-server design: one Node process + Postgres
  (SQLite locally). It is right for starting and checking with real
  users. If Kotha21 grows a lot, the next steps are object storage for
  larger media, a proper TURN cluster, and push notifications (not
  included here).

## What you still need your own accounts for

Nothing here signs you up for anything. To publish on Render free you
personally need four free accounts: **Render** (hosting + free
`*.onrender.com` address), **Neon or Supabase** (free Postgres database),
**Brevo** (free HTTPS email API for OTP codes), and **GitHub** (holds
the code Render deploys). Later, for reliable calls on mobile data, a
TURN provider or VPS, and — when you are ready — a paid domain from a
registrar. The free Render address is enough to check everything first.
