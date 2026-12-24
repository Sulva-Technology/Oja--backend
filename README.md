# Oja API

The server behind the Oja marketplace, worker portal, admin portal and website. NestJS, Postgres (Prisma) and Stripe Connect.

## How a job is paid

1. The buyer books a service, or accepts an offer on a job they posted, and pays on Stripe's page.
2. Oja holds the money. The worker accepts, does the work and marks it done.
3. The buyer approves, or `AUTO_RELEASE_HOURS` (72) pass without a complaint. The worker gets the price minus commission (10% unless the category says otherwise). Buyers pay no fee.
4. Declined, cancelled and unanswered bookings are refunded in full. In a dispute the money stays put until an admin refunds, releases or splits it.

`src/payments/escrow.service.ts` is the only file that moves money. Each decision and what it owes are saved in one database transaction; refunds and payouts are then sent and retried until they succeed.

## Run it locally

You need Node 20 or newer and Postgres.

```bash
createuser oja --createdb --pwprompt   # password: oja
createdb -O oja oja_dev && createdb -O oja oja_test
cp .env.example .env                   # then set JWT_SECRET
npm install
npm run db:migrate && npm run build && npm run db:seed
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='at least 12 characters' npm run admin:create
npm run dev
```

The API listens on http://localhost:3001/api/v1, with interactive docs at http://localhost:3001/api/docs (development only). With `PAYMENTS_PROVIDER=sandbox`, payment pages are simulated. Without `SMTP_URL`, emails, including sign-up codes, are printed in the console.

The other apps expect: marketplace on port 3000, worker portal 3002, admin portal 3003, website 3004.

```bash
npm test          # uses the oja_test database, which it empties
npm run lint
```

## Go live

The API keeps websocket connections open and runs a job every minute, so it needs a host with a long-running process (Render, Railway, Fly, a VM). Serverless hosts such as Vercel will not work for this part. A `Dockerfile` is included; it applies database migrations on start.

1. **Database**: create a Postgres database with automatic backups and set `DATABASE_URL`.
2. **Variables**: set everything in `.env.example`, with `NODE_ENV=production`, `PAYMENTS_PROVIDER=stripe`, and the real `https://` addresses. The server refuses to start if something is missing.
3. **Stripe**: enable Connect with Express accounts. Under Webhooks, add `https://<api>/api/v1/payments/webhooks/stripe` twice:
   - events on *your account*: `checkout.session.completed`, `checkout.session.expired`, `charge.dispute.created`
   - events on *connected accounts*: `account.updated`

   Put both signing secrets in `STRIPE_WEBHOOK_SECRET`, separated by a comma. Try the whole flow with Stripe test keys first.
4. **Email**: set `SMTP_URL` (for example `smtps://user:password@host:465`) and a `MAIL_FROM` on a domain you have verified with the mail provider. Sign-up depends on it.
5. **First run**: `npm run db:seed` for the service categories and `npm run admin:create` for the first admin, then turn on two-factor sign-in.
6. **Monitoring**: point the host's health check at `/api/v1/health/ready`.

Run one copy of the API. The money code is safe with several, but live chat events reach only people connected to the same copy; add the Socket.IO Redis adapter before scaling out.
