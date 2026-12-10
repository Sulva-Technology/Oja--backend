# Oja Marketplace — API

NestJS + Prisma + PostgreSQL backend for the Oja two-sided services marketplace
(buyers, workers, admins). Escrow payments and payouts run through **Paystack**.

## What it does

| Area | Highlights |
|---|---|
| **Auth** | bcrypt(12), 15-min JWT + rotating refresh tokens (stored hashed, theft detection), single-use e-mailed password reset, TOTP 2FA (secrets AES-256-GCM encrypted, enforced at login), per-account+IP rate limits (shared across replicas via Postgres), instant lock-out of suspended users |
| **Bookings** | server-enforced state machine (`pending → accepted → delivered → completed`, plus `cancelled` / `disputed`); every transition is a guarded atomic update |
| **Escrow** | buyer pays into escrow → funds `held` → buyer confirms (or auto-release after 72 h of silence) → commission deducted → worker paid to their verified bank account. Refunds on cancellation / dispute |
| **Disputes** | open on any paid booking, freezes the escrow; finance/super admins rule *release* or *refund* |
| **Jobs board** | buyers post jobs, verified workers apply, accepting an application creates the booking **atomically** |
| **E-mail verification** | signup sends a 24 h single-use link (`POST /auth/verify-email`, `POST /auth/resend-verification`); paying, setting a bank account and uploading an ID require a verified address (error `code: EMAIL_NOT_VERIFIED`). A completed password reset also verifies |
| **Workers** | public search (verified only), KYC document upload (stored in Postgres, admin-only access), ratings/reviews |
| **Chat** | REST + Socket.IO; messages go only to the two participants; block-aware; policy against cold-DMs |
| **Admin** | tiered permissions (`super_admin`, `finance`, `moderator`, `support_agent`), verification queue, categories & commission rates, disputes, reports, analytics, **audit log of every privileged action** |
| **Ops** | validated config (refuses to boot unsafe), health/readiness probes, structured JSON logs with request ids, graceful shutdown, background reconciliation |

## Money safety (read this before changing payment code)

* Amounts are `Decimal(14,2)` Naira end-to-end; gateway amounts are integer **kobo**. No floats.
* Every money transition is `updateMany({ where: { …currentState } })` and checks `count === 1`, so double-clicks,
  retries and replayed webhooks cannot pay or refund twice. `Idempotency-Key` adds exact response replay.
* A charge is only credited to escrow if **amount and currency match** what we expected. Mismatches are logged and not credited.
* Gateway calls happen **after** the DB state change. A rejected call marks the transaction `failed` (visible to finance admins, retryable with a fresh reference).
  An *inconclusive* call (timeout/5xx) is left `pending`; the reconciler first asks the gateway whether the transfer exists before it ever sends again — so a timeout can't double-pay.
* Webhooks are authenticated by HMAC-SHA512 over the raw body (constant-time compare). The buyer's return-redirect and a 5-minute reconciler also apply payments, so a lost webhook never strands money.

## Local development

```bash
cp .env.example .env          # set DATABASE_URL (Postgres 14+)
npm ci
npx prisma migrate dev        # creates the schema
npm run seed                  # categories (+ admin if ADMIN_EMAIL/ADMIN_PASSWORD are set)
npm run dev                   # http://localhost:3001/api/v1   (Swagger: /api/docs)
```

`PAYMENT_PROVIDER=mock` (the dev default) fakes the gateway so the whole buyer → worker → payout flow works without Paystack.
It is **refused in production**.

```bash
npm test                      # unit tests (no database)
npm run test:e2e              # full-stack tests against Postgres (TEST_DATABASE_URL, default localhost:5433/oja_test)
docker compose up --build     # API + Postgres in containers
```

## Deploying to production

1. **Postgres** — any managed Postgres (Neon, Supabase, Render, RDS). Turn on automated backups + point-in-time recovery.
2. **Set the environment** (see `.env.example`). With `NODE_ENV=production` the API *will not start* unless all of these are valid:
   `DATABASE_URL`, `JWT_SECRET` (≥32 chars), `DATA_ENCRYPTION_KEY` (`openssl rand -hex 32`), `CORS_ORIGINS` (exact origins, no `*`),
   `PAYSTACK_SECRET_KEY`, `RESEND_API_KEY`, and `https://` `*_PORTAL_URL`s. Back up `DATA_ENCRYPTION_KEY` — losing it disables everyone's 2FA.
   Single-host staging/production bundle (Compose + Caddy auto-HTTPS + backups + smoke test): see [`deploy/DEPLOY.md`](deploy/DEPLOY.md).
3. **Run the container** (`Dockerfile`). On start it runs `prisma migrate deploy` (safe with several replicas), seeds categories and the first admin
   (`ADMIN_EMAIL` / `ADMIN_PASSWORD`, only if absent), then serves. Health: `GET /api/v1/health` (liveness), `/api/v1/health/ready` (DB).
   Behind a proxy set `TRUST_PROXY=1` so rate limiting sees real client IPs.
4. **Paystack dashboard**
   * Webhook URL → `https://<api-host>/api/v1/payments/webhook`
   * Settings → Transfers → **disable OTP for transfers** (otherwise payouts return `otp` and are marked failed) and fund the balance used for payouts.
   * Start with `sk_test_…` keys; switch to `sk_live_…` after a full test-mode run (see checklist).
5. **First sign-in**: open the admin portal, sign in with the seeded admin, **enable 2FA**, then create staff accounts via `POST /admin/admins`.

### Go-live checklist
- [ ] Test-mode run: book → pay (Paystack test card) → deliver → confirm → payout, and a dispute → refund
- [ ] Webhook delivers (Paystack dashboard → Logs) and `/payments/webhook` returns 200
- [ ] Sign up with a real address: the "Confirm your email" message arrives and the link verifies the account
- [ ] Password-reset e-mail arrives from your verified Resend domain
- [ ] DB backups restore (try a restore)
- [ ] Alerts on 5xx rate, `/health/ready`, and `failedMoneyMovements > 0` in `GET /admin/overview`
- [ ] Super-admin has 2FA enabled

See **[docs/OPERATOR-ACTIONS.md](docs/OPERATOR-ACTIONS.md)** for the steps only you can do (live keys, legal sign-off, purging old history, KYC provider) with exact instructions.

Browser end-to-end suite: [e2e/README.md](e2e/README.md).

## Operations runbook

| Situation | What to do |
|---|---|
| Admin overview shows **failed money movements** | Admin → Transactions → filter `failed`; fix the cause (e.g. top up Paystack balance), then **Retry** (`POST /admin/transactions/:id/retry`) |
| Worker says "I wasn't paid" | Earnings page shows status: `awaiting_bank` (no bank set), `processing` (Paystack pending), `failed` (see reason). Reconciler retries every 5 min |
| Buyer paid but booking still unpaid | Wait ≤5 min (reconciler), or buyer reopens the app (verify-on-return). Check Paystack logs for the reference |
| Suspected account takeover | Suspend user (blocks instantly), `POST /auth/logout-all` equivalent happens on suspend; review `GET /admin/audit-log` |
| Rotate `JWT_SECRET` | All sessions end (users sign in again). Safe. **Do not** rotate `DATA_ENCRYPTION_KEY` without re-encrypting 2FA secrets |

## API

Interactive docs at `/api/docs` when `SWAGGER_ENABLED=true` (off by default in production). Base path `/api/v1`.
Errors are `{ statusCode, message, requestId }`; quote the `requestId` to find the log line.

## Known limits / next steps

* Money is NGN only. Commission is per category (`ServiceCategory.commissionRate`).
* KYC is manual review of an uploaded document (no third-party ID verification yet — plug a provider into `AdminService.reviewVerification`).
* E-mail only (Resend). SMS/push channels exist in preferences but are not wired.
* Chat is text-only; no attachments.
* Rate-limit counters live in Postgres (`RateLimit` table, one atomic upsert per request), so every replica shares one budget and restarts don't reset it. If you ever outgrow this (thousands of req/s), swap `PrismaThrottlerStorage` for a Redis store: same `ThrottlerStorage` interface.
