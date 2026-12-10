# Deploying Oja (staging first, then a small live pilot)

One small VPS (2 vCPU / 4 GB is plenty for a pilot) runs everything with Docker Compose; Caddy gets and renews HTTPS
certificates automatically. This is deliberately boring: one box, one `docker compose up`, one backup script.

## 0. Prerequisites
- A domain and a Linux host with Docker + the compose plugin. Open ports 80, 443 (tcp) and 443 (udp). Nothing else.
- DNS **A/AAAA records** pointing at the host for: `example.com`, `www`, `app`, `partners`, `admin`, `api`.
- A Resend account with the sending domain verified (**SPF, DKIM and DMARC** records: without them verification and
  reset e-mails land in spam and nobody can pay). Check with a free mail-tester score before anything else.
- A Paystack account. Use `sk_test_...` for staging.

## 1. Bring it up
```bash
git clone <each of the 5 repos> side by side   # Oja--backend, Oja-Marketplace, Oja-worker-s-portal, Oja-Admin-portal, Oja-landing-page
cd Oja--backend/deploy
cp .env.example .env && chmod 600 .env          # fill every value; generate secrets with the commands in the file
docker compose --env-file .env up -d --build
docker compose ps                               # api must become "healthy" (it runs migrations + seeds on start)
DOMAIN=example.com ./smoke.sh                   # must end with SMOKE PASSED
```
`docker compose logs -f api` shows structured JSON logs. A bad config fails the API at boot with a readable list of problems.

## 2. One-time setup after first boot
1. **Paystack dashboard → Settings → API & Webhooks:** webhook URL `https://api.<domain>/api/v1/payments/webhook`.
   Caddy exposes only this path and the health probes of the API to the internet.
2. **Sign in to `https://admin.<domain>`** with `ADMIN_EMAIL`/`ADMIN_PASSWORD`, enable 2FA immediately, then rotate the password.
   Optionally restrict the admin host to your office/VPN IP (see the commented lines in `Caddyfile`).
3. **Back up `DATA_ENCRYPTION_KEY` and `JWT_SECRET` in a password manager**, separately from the server. Losing the encryption key disables every user's 2FA.
4. Uptime monitoring: point UptimeRobot/Better Stack (free tiers) at `https://api.<domain>/api/v1/health/ready` and
   `https://app.<domain>`; alert to your phone. Add a heartbeat for the backup job below.

## 3. Backups (do this before anyone pays)
```bash
cd /path/to/Oja--backend/deploy
./backup.sh                                       # writes backups/oja-<UTC>.dump, keeps 14 days
./restore-check.sh backups/oja-<file>.dump        # restores into a scratch DB and checks it. Run weekly.
# crontab -e:
#   15 2 * * *  cd /path/to/Oja--backend/deploy && OFFSITE_CMD='rclone copy "$FILE" r2:oja-backups/' ./backup.sh >> backup.log 2>&1
```
Keep at least one copy **off the server** (`OFFSITE_CMD`: rclone to R2/S3/Backblaze). A backup on the same disk dies with the disk.
Provider disk snapshots are a useful second layer, not a replacement.

### Restoring (disaster)
```bash
docker compose stop api
docker compose exec -T db psql -U oja -d postgres -c 'DROP DATABASE oja' -c 'CREATE DATABASE oja'
docker compose exec -T db pg_restore -U oja --no-owner -d oja < backups/oja-<file>.dump
docker compose start api && DOMAIN=example.com ./smoke.sh
```
Payments made after the backup exist only at Paystack: reconcile them against the admin console's transaction list.

## 4. Updating and rolling back
```bash
git pull   # in each repo (or check out the tag you intend to run)
docker compose --env-file .env up -d --build     # migrations run automatically, advisory-locked
DOMAIN=example.com ./smoke.sh
```
Rollback = check out the previous tag and run the same command. Migrations are additive; take `./backup.sh` first for any release that changes the schema.

## 5. The launch ladder (do not skip rungs)
| Rung | Keys | Who | Exit criteria |
|---|---|---|---|
| **A. Staging** | Paystack **test**, Resend real | You + 2-3 friends on real phones | Full cycle works on real devices: sign up → verify e-mail → book → pay (test card) → deliver → release → payout; a refund; a dispute; a worker cancel. Webhooks arrive (see Paystack dashboard → Logs). E-mails reach Gmail/Outlook inboxes, not spam |
| **B. Closed pilot** | Paystack **live**, `MAX_BOOKING_AMOUNT=50000` | ~10 workers and ~30 buyers you personally know, one area | 2 weeks, zero unexplained money differences between Paystack and the admin console, every dispute answered within 24h |
| **C. Open in one area** | same cap, raise it in steps | Public in one Lagos district | Support load manageable; fraud flags reviewed daily |
| **D. Grow** | raise cap, add areas | | Only after a lawyer signs Terms/Privacy (`LEGAL_FINAL=1`) and a KYC provider replaces manual ID review |

Daily during B and C (10 minutes): admin console → transactions vs the Paystack dashboard; open disputes; new worker IDs awaiting review; failed payouts.

## What has and has not been verified
Verified here: the Compose file validates; all three portals' standalone builds boot and fail closed when the API is down; backup → restore-check works
(and rejects a truncated dump); `smoke.sh` passes against the full local stack and flags an exposed API; the whole browser suite passes.
**Not verified here (no Docker daemon in the build sandbox, no real domain/keys):** the Docker images themselves (CI now builds and boots each one on every push, so check it is green),
Caddy certificate issuance, real Paystack webhooks, real Resend delivery. Rung A exists to find exactly those problems cheaply.
