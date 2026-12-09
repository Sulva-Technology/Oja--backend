# Browser end-to-end suite

Drives the **real** buyer, worker and admin portals in Chromium against the **real** API and Postgres (mock payment
gateway, console mail). It covers: worker sign-up and email confirmation, ID review by an admin, a buyer who must confirm
their email before paying, escrow pay → deliver → release → review, dispute → admin refund, worker cancellation refund,
two-factor enrolment and sign-in, token refresh/replay/role checks, the admin money screens, an axe-core WCAG 2.1 AA scan of every screen in all three portals, and the public landing/legal pages (renders, no third-party requests, accessible).

```bash
# from a checkout where the repos sit side by side (backend, the three portals and, optionally, Oja-landing-page built with its two NEXT_PUBLIC_*_URL variables), portals built with OJA_API_URL=http://localhost:3001/api/v1 (also needed at `next start`; stack.sh sets it)
export DATABASE_URL=postgresql://postgres:postgres@localhost:5432/oja_e2e   # an empty database
cd Oja--backend/e2e && npm install && npx playwright install chromium
./stack.sh start                       # migrates, seeds an admin, starts the API and the three portals
E2E_API_LOG=$PWD/.run/api.log npm test # runs every scenario in order; screenshots of failures land in artifacts/
./stack.sh stop
```

Scenarios share state and run in order. Verification links are read from the API log (the console mail provider).
CI: `.github/workflows/e2e.yml` (manual + nightly; needs the `E2E_REPO_TOKEN` secret to read the portal repos).
