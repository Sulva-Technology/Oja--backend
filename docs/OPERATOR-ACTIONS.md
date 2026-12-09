# What only the operator can do (and exactly how)

Everything below needs an account, a key, a legal signature or a decision that cannot live in code. None of it is
blocked: each item says how to finish it.

## 1. Purge the old database file from git history  *(do this before the repo is shared more widely)*

Early commits (up to `9131ad5`) contain `prisma/dev.db`, a SQLite development database. We could not open it (it is
corrupt), so assume it **may hold real emails or password hashes**. The current tree no longer has it, but history does.

```bash
pip install git-filter-repo
git clone --mirror git@github.com:Sulva-Technology/Oja--backend.git && cd Oja--backend.git
git filter-repo --path prisma/dev.db --invert-paths
git push --force --mirror          # needs force-push rights on every branch; tell collaborators to re-clone
```

Then ask GitHub Support to drop cached views and old PR refs. Whatever the answer, **rotate every secret that ever
existed in this repo or any `.env` that was shared** (JWT secret, any API key, DB password). Rotating `JWT_SECRET`
simply signs everyone out. CI's gitleaks job (`.github/workflows/secrets.yml`) scans history on every push, so a
future leak fails the build.

## 2. Run a full Paystack test-mode cycle (needs your keys)

1. Create a Paystack account, copy the **test** secret key into `PAYSTACK_SECRET_KEY`, set `PAYMENT_PROVIDER=paystack`.
2. Dashboard → Settings → API: webhook URL `https://<api-host>/api/v1/payments/webhook`.
3. Dashboard → Transfers: **turn off OTP**, add test balance.
4. Run the "Go-live checklist" in the README with a Paystack test card. Check `failedMoneyMovements` in `GET /admin/overview` stays 0.
5. Only then switch to live keys.

What this proves that our tests cannot: the real gateway's signatures, amounts, transfer and refund behaviour.

## 3. Real email delivery (needs a domain)

Create a Resend account, verify your sending domain (SPF/DKIM records), set `RESEND_API_KEY` and `MAIL_FROM`. Sign up
with a real inbox: the confirmation link must arrive and open the right portal (`*_PORTAL_URL` must be exact).

## 4. Legal sign-off

`/terms` and `/privacy` on the landing page describe what the product really does, but are drafts. A Nigerian lawyer
must approve them (also: NDPC registration obligations for a data controller of your size, and cancellation /
liability wording). Then set `NEXT_PUBLIC_LEGAL_FINAL=1` on the landing build and `NEXT_PUBLIC_LANDING_URL` on both portals.

## 5. Worker identity checks at scale

Today an admin reviews an uploaded document by eye. That is honest ("ID-checked" in the copy means exactly that) but
does not scale and is not a government-database check. To upgrade: pick a Nigerian KYC provider (NIN/BVN lookup,
e.g. Smile ID, Dojah, Youverify), call it from `AdminService.reviewVerification` (or an automatic step in
`WorkersService.submitVerification`) and store its result on `WorkerProfile`. Keep the manual queue for exceptions.
Note BVN/NIN are sensitive: get a lawyer's view and add them to the Privacy Policy first.

## 6. Hardening roadmap (chosen trade-offs, with the upgrade path)

| Today | Why | Upgrade |
|---|---|---|
| Access/refresh tokens in `localStorage`, strict CSP, 15-min access token, rotating refresh with reuse detection | Works across three independent portal origins with zero extra infrastructure | Move to `httpOnly` cookies via a thin Next.js route-handler proxy (BFF) per portal: login/refresh handlers set `Set-Cookie` (`Secure; HttpOnly; SameSite=Lax`), the browser never sees a token, and `lib/api.ts` calls `/api/*` on its own origin. Needs a CSRF token on mutating routes |
| Chat is REST + polling | Simple, reliable, cheap | The API already ships a Socket.IO gateway; connect it in `messages/[id]` and keep polling as fallback |
| Rate-limit counters in Postgres | Shared across replicas, no Redis to run | Swap `PrismaThrottlerStorage` for a Redis store beyond thousands of req/s |
| Single payment provider | Paystack covers NG cards/transfers | Implement another `PaymentProvider` (interface in `src/payments/providers`) |

## 7. Run the browser suite in CI

Add a repository secret `E2E_REPO_TOKEN` (fine-grained PAT, read-only *Contents* on the four front-end repos) to
`Oja--backend`; `.github/workflows/e2e.yml` then runs nightly and on demand. Until then run it locally (`e2e/README.md`).

## 8. Production basics that are yours to switch on

Managed Postgres with point-in-time recovery and a tested restore; alerts on 5xx, `/health/ready` and failed money
movements; Terms/Privacy/support email set; HTTPS everywhere with the exact portal origins in `CORS_ORIGINS`.
