// Each scenario drives real UIs against the real API. They run in order and share state `S`
// (the worker onboarded in scenario 1 is the one every later booking uses).
const { URLS, ADMIN, PASSWORD, ID_PNG, mailLink, totp } = require('./lib');
const AxeBuilder = require('@axe-core/playwright').default;
const fs = require('fs');
const os = require('os');
const path = require('path');

const stamp = Date.now();
const S = {
  worker: { name: 'Tunde Plumber', email: `worker${stamp}@example.com` },
  buyer: { name: 'Amaka Buyer', email: `buyer${stamp}@example.com` },
  pages: {},
};

const note = (m) => console.log(`    · ${m}`);
const expectText = async (page, text, timeout = 15000) => page.waitForSelector(`text=${text}`, { timeout });
const expectGone = async (page, text, timeout = 8000) => page.waitForSelector(`text=${text}`, { state: 'detached', timeout });
const assert = (cond, msg) => { if (!cond) throw new Error(`Assertion failed: ${msg}`); };

async function workerSignIn(page) {
  await page.goto(URLS.worker + '/');
  await page.fill('#email', S.worker.email);
  await page.fill('#password', PASSWORD);
  await page.click('button:has-text("Sign in")');
  await expectText(page, 'Booking requests');
}

async function adminSignIn(page) {
  await page.goto(URLS.admin + '/');
  await page.fill('input[type=email]', ADMIN.email);
  await page.fill('input[type=password]', ADMIN.password);
  await page.click('button:has-text("Sign in")');
  await expectText(page, 'Overview');
}

async function buyerRequestsBooking(b, { price = '15000', notes = 'Kitchen sink leaking' } = {}) {
  await b.goto(URLS.buyer + '/search');
  await expectText(b, S.worker.name);
  await b.click('button:has-text("Request booking")');
  await b.waitForSelector('#bk-when');
  await b.fill('#bk-when', new Date(Date.now() + 2 * 86400e3).toISOString().slice(0, 16));
  await b.fill('#bk-price', price);
  await b.fill('#bk-address', '12 Admiralty Way, Lekki');
  await b.fill('#bk-notes', notes);
  await b.click('button:has-text("Send booking request")');
  await b.waitForTimeout(1200);
}

async function workerAccepts(w) {
  await w.goto(URLS.worker + '/jobs');
  await w.getByRole('button', { name: 'Accept', exact: true }).first().click();
  await expectText(w, 'Accepted. The client can now pay');
}

async function buyerPays(b) {
  await b.goto(URLS.buyer + '/bookings');
  await b.click('button:has-text("into escrow")');
  await expectText(b, 'held safely in escrow');
}

async function workerMarksDone(w) {
  await w.goto(URLS.worker + '/jobs');
  await w.click('[role=tab]:has-text("Active")');
  await expectText(w, 'is secured in escrow');
  await w.getByRole('button', { name: 'Mark as done' }).click();
  await expectText(w, 'Marked as done');
}

// ─────────────────────────────────────────────────────────────────────────────

exports.scenarios = [
  ['worker signs up, must confirm email, then completes onboarding', async ({ newPage }) => {
    const w = (S.pages.worker = await newPage());
    await w.goto(URLS.worker + '/signup');
    await expectText(w, 'Join as a service provider');
    await w.fill('#name', S.worker.name);
    await w.fill('#email', S.worker.email);
    await w.fill('#phone', '+234 801 234 5678');
    await w.fill('#new-password', PASSWORD);
    await w.click('button:has-text("Create provider account")');
    await w.waitForURL('**/onboarding', { timeout: 15000 });
    await expectText(w, 'Confirm your email');
    note('unverified banner shown');

    // Open the emailed link in a second tab of the same browser profile (this is what clicking it does).
    const tab = await w.context().newPage();
    await tab.goto(await mailLink(S.worker.email, 'verify-email'));
    await expectText(tab, 'Your email is confirmed');
    await tab.close();
    note('verification link worked and did not bounce the new worker to onboarding');

    await w.reload();
    await w.waitForSelector('#ob-loc');
    await expectGone(w, 'Confirm your email');
    await w.fill('#ob-loc', 'Lekki, Lagos');
    await w.fill('#ob-price', '15000');
    await w.fill('#ob-bio', 'Ten years fixing leaks.');
    await w.click('button:has-text("Continue")');
    await w.click('button:has-text("Plumbing")');
    await w.click('button:has-text("Save & continue")');
    await expectText(w, 'government-issued ID');
    const idFile = path.join(os.tmpdir(), `oja-id-${stamp}.png`);
    fs.writeFileSync(idFile, ID_PNG);
    await w.setInputFiles('input[type=file]', idFile);
    await w.click('button:has-text("Upload & continue")');
    await w.waitForSelector('#ob-bank');
    await w.waitForFunction(() => document.querySelectorAll('#ob-bank option').length > 2);
    await w.selectOption('#ob-bank', '058');
    await w.fill('#ob-acct', '0123456789');
    await w.click('button:has-text("Save & finish")');
    await w.waitForURL(URLS.worker + '/', { timeout: 15000 });
    await expectText(w, 'Welcome back, Tunde');
  }],

  ['admin approves the worker\'s ID', async ({ newPage }) => {
    const a = (S.pages.admin = await newPage({ width: 1280, height: 900 }));
    await adminSignIn(a);
    await a.goto(URLS.admin + '/verification');
    await expectText(a, S.worker.name);
    await a.getByRole('button', { name: 'Approve', exact: true }).click();
    await a.waitForSelector(`text=${S.worker.name}`, { state: 'detached', timeout: 10000 });
  }],

  ['buyer must confirm email before paying; then books, pays, confirms and reviews', async ({ newPage }) => {
    const b = (S.pages.buyer = await newPage());
    const w = S.pages.worker;
    await b.goto(URLS.buyer + '/');
    await b.click('button:has-text("Create a buyer account")');
    await b.fill('#su-name', S.buyer.name);
    await b.fill('#su-email', S.buyer.email);
    await b.fill('#su-phone', '+234 802 111 2222');
    await b.fill('#su-password', PASSWORD);
    await b.click('form button[type=submit]');
    await expectText(b, 'Browse by category', 20000);
    await expectText(b, 'Confirm your email');

    await buyerRequestsBooking(b);
    await workerAccepts(w);

    // Paying is refused until the address is confirmed.
    await b.goto(URLS.buyer + '/bookings');
    await b.click('button:has-text("into escrow")');
    await expectText(b, 'verify your email');
    note('payment blocked while email unverified');

    const tab = await b.context().newPage();
    await tab.goto(await mailLink(S.buyer.email, 'verify-email'));
    await expectText(tab, 'Your email is confirmed');
    await tab.close();

    await buyerPays(b);
    await workerMarksDone(w);

    await b.goto(URLS.buyer + '/bookings');
    await b.click('button:has-text("Confirm & release payment")');
    await b.locator('[role=dialog] button.bg-emerald-600').click();
    await expectText(b, 'Payment released');
    await b.click('[role=tab]:has-text("Past")');
    await b.click('button:has-text("Leave a review")');
    await b.click('[role=radio][aria-label="5 stars"]');
    await b.fill('[role=dialog] textarea', 'Fixed it fast, very tidy.');
    await b.locator('[role=dialog] button.bg-emerald-600').click();
    await expectText(b, 'Thanks for your review');

    await w.goto(URLS.worker + '/earnings');
    await expectText(w, 'Payout history');
    await w.waitForFunction(() => document.body.innerText.includes('Paid'), null, { timeout: 10000 });
  }],

  ['dispute: buyer reports a problem, admin refunds, money goes back', async () => {
    const { buyer: b, worker: w, admin: a } = S.pages;
    await buyerRequestsBooking(b, { notes: 'Second visit' });
    await workerAccepts(w);
    await buyerPays(b);
    await workerMarksDone(w);

    await b.goto(URLS.buyer + '/bookings');
    await b.click('button:has-text("Report a problem")');
    await b.fill('[role=dialog] textarea', 'The leak is still there and the work was left unfinished.');
    await b.click('[role=dialog] button:has-text("Open dispute")');
    await expectText(b, 'Dispute opened');

    await a.goto(URLS.admin + '/disputes');
    await expectText(a, 'The leak is still there');
    await a.getByRole('button', { name: 'Review and rule' }).first().click();
    await a.fill('[role=dialog] textarea', 'Photos show unfinished work. Refunding the buyer.');
    await a.getByRole('button', { name: 'Refund buyer' }).click();
    await a.waitForSelector('text=The leak is still there', { state: 'detached', timeout: 10000 });
    await a.click('[role=tab]:has-text("Resolved")');
    await expectText(a, 'Resolved: refunded buyer');
    note('admin ruling recorded');

    await b.goto(URLS.buyer + '/bookings');
    await b.click('[role=tab]:has-text("Past")');
    await expectText(b, 'refunded');
    await w.goto(URLS.worker + '/jobs');
    await w.click('[role=tab]:has-text("History")');
    await expectText(w, 'Refunded to the client');
  }],

  ['worker cancels a paid booking and the buyer is refunded in full', async () => {
    const { buyer: b, worker: w } = S.pages;
    await buyerRequestsBooking(b, { notes: 'Third visit' });
    await workerAccepts(w);
    await buyerPays(b);

    await w.goto(URLS.worker + '/jobs');
    await w.click('[role=tab]:has-text("Active")');
    await expectText(w, 'is secured in escrow');
    await w.getByRole('button', { name: 'Cancel', exact: true }).click();
    await w.fill('textarea[aria-label="Reason"]', 'Cannot make it that day');
    await w.getByRole('button', { name: 'Cancel & refund client' }).click();
    await expectText(w, 'Booking cancelled');

    await b.goto(URLS.buyer + '/bookings');
    await b.click('[role=tab]:has-text("Past")');
    await expectText(b, 'Cancelled — refunded');
  }],

  ['two-factor: enrol, sign out, sign in needs the code', async ({ newPage }) => {
    const b = await newPage();
    await b.goto(URLS.buyer + '/');
    await b.fill('#si-email', S.buyer.email);
    await b.fill('#si-password', PASSWORD);
    await b.click('button:has-text("Sign in")');
    await expectText(b, 'Browse by category', 20000);

    await b.goto(URLS.buyer + '/profile');
    await b.click('button:has-text("Set up authenticator app")');
    await b.waitForSelector('img[alt="Scan with your authenticator app"]');
    const secret = (await b.locator('code').first().innerText()).trim();
    await b.fill('input[aria-label="6-digit code"]', totp(secret));
    await b.click('button:has-text("Confirm")');
    await expectText(b, 'Two-factor authentication is on');

    await b.click('button[aria-label="Sign out"]');
    await b.waitForSelector('#si-email');
    await b.fill('#si-email', S.buyer.email);
    await b.fill('#si-password', PASSWORD);
    await b.click('button:has-text("Sign in")');
    await b.waitForSelector('#si-code');
    note('code prompt appears after the correct password');
    await b.fill('#si-code', '000000');
    await b.click('button:has-text("Verify and sign in")');
    await expectText(b, 'not valid');
    await b.fill('#si-code', totp(secret));
    await b.click('button:has-text("Verify and sign in")');
    await expectText(b, 'Personal info', 20000); // the sign-in gateway rendered in place of /profile, so we land back on it
  }],

  ['security: wrong portal, wrong password, token refresh, replay, sign-out, role checks', async ({ newPage }) => {
    const b = await newPage();
    await b.goto(URLS.buyer + '/');
    await b.fill('#si-email', S.worker.email);
    await b.fill('#si-password', PASSWORD);
    await b.click('button:has-text("Sign in")');
    await expectText(b, 'worker account');
    const buyerCookies = (await b.context().cookies()).filter((c) => c.name.startsWith('oja_buyer'));
    assert(buyerCookies.length === 0, `buyer app left a session behind: ${buyerCookies.map((c) => c.name)}`);

    const w = await newPage();
    await w.goto(URLS.worker + '/');
    await w.fill('#email', S.worker.email);
    await w.fill('#password', 'WrongPass123');
    await w.click('button:has-text("Sign in")');
    await w.waitForSelector('[role=alert]');
    await w.fill('#password', PASSWORD);
    await w.click('button:has-text("Sign in")');
    await expectText(w, 'Booking requests');

    // The session lives in httpOnly cookies: scripts (and so any injected script) can neither read nor steal it.
    const ctx = w.context();
    const cookies = await ctx.cookies();
    const at = cookies.find((c) => c.name === 'oja_worker_at');
    const rtc = cookies.find((c) => c.name === 'oja_worker_rt');
    assert(at && at.httpOnly && at.sameSite === 'Lax', 'access cookie must be httpOnly + SameSite=Lax');
    assert(rtc && rtc.httpOnly && rtc.path === '/api/oja/auth', 'refresh cookie must be httpOnly and scoped to /api/oja/auth');
    const exposed = await w.evaluate(() => ({ cookie: document.cookie, ls: Object.keys(localStorage).concat(Object.keys(sessionStorage)) }));
    assert(!/oja_/.test(exposed.cookie), `script can read session cookie: ${exposed.cookie}`);
    assert(!exposed.ls.some((k) => /oja_.*(access|refresh|token)/i.test(k)), `tokens in web storage: ${exposed.ls}`);

    await ctx.addCookies([{ name: 'oja_worker_at', value: 'garbage', url: URLS.worker, httpOnly: true, sameSite: 'Lax' }]);
    await w.goto(URLS.worker + '/earnings');
    await expectText(w, 'Payout history', 10000);
    note('garbage access cookie recovered via refresh');

    const oldRefresh = rtc.value;
    await ctx.addCookies([{ name: 'oja_worker_at', value: 'garbage', url: URLS.worker, httpOnly: true, sameSite: 'Lax' }]);
    await w.goto(URLS.worker + '/jobs');
    await expectText(w, 'Requests');
    const replay = (await ctx.request.post(`${URLS.api}/auth/refresh`, { data: { refreshToken: oldRefresh }, failOnStatusCode: false })).status();
    // (the page itself can no longer reach the API origin at all: connect-src is 'self')
    assert(replay === 401, `replayed refresh token should be 401, got ${replay}`);
    await w.goto(URLS.worker + '/jobs'); // reuse detection revoked the family; the session must still be handled cleanly
    await w.waitForTimeout(500);

    // CSRF: unsafe requests without the client header or from a foreign origin never reach the API.
    const csrf = await w.evaluate(async () => {
      const noHeader = (await fetch('/api/oja/auth/logout', { method: 'POST' })).status;
      return { noHeader };
    });
    assert(csrf.noHeader === 403, `proxy POST without X-Oja-Client should be 403, got ${csrf.noHeader}`);
    const foreign = await ctx.request.post(URLS.worker + '/api/oja/auth/logout', { headers: { 'X-Oja-Client': 'web', Origin: 'https://evil.example' }, failOnStatusCode: false });
    assert(foreign.status() === 403, `proxy POST from foreign Origin should be 403, got ${foreign.status()}`);
    await w.goto(URLS.worker + '/profile');
    await w.click('button:has-text("Sign out")');
    await expectText(w, 'Welcome back, partner');
    await w.goto(URLS.worker + '/earnings');
    await expectText(w, 'Welcome back, partner');
  }],

  ['admin screens show the money trail and the audit of what just happened', async () => {
    const a = S.pages.admin;
    await a.goto(URLS.admin + '/transactions');
    await expectText(a, 'Transactions');
    await a.waitForSelector('tbody tr');
    const all = await a.locator('tbody').innerText();
    assert(/charge/i.test(all) && /payout/i.test(all) && /refund/i.test(all), 'transactions should include a charge, a payout and a refund');
    await a.click('[role=tab]:has-text("Refunds")');
    await a.waitForFunction(() => [...document.querySelectorAll('tbody tr')].every((r) => /refund/i.test(r.textContent || '')));

    for (const [route, title] of [['/users', 'Users'], ['/analytics', 'Analytics'], ['/reports', 'Reports'], ['/categories', 'Categories']]) {
      await a.goto(URLS.admin + route);
      await expectText(a, title);
      const alerts = await a.locator('[role=alert]:not(#__next-route-announcer__)').count(); // Next's own route announcer is also role=alert
      assert(alerts === 0, `${route} shows an error`);
    }
    await a.goto(URLS.admin + '/users');
    await expectText(a, S.worker.email);
    await a.click('[role=tab]:has-text("Buyers")');
    await expectText(a, S.buyer.email);
  }],

  ['accessibility: no serious or critical WCAG 2.1 AA violations on any screen', async ({ newPage }) => {
    const problems = [];
    const scan = async (page, label) => {
      await page.waitForTimeout(1000); // let data-driven content settle
      const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      for (const v of r.violations.filter((x) => ['serious', 'critical'].includes(x.impact))) {
        const n = v.nodes[0];
        const d = (n.any && n.any[0] && n.any[0].data) || {};
        problems.push(`${label}: ${v.id} x${v.nodes.length}${d.contrastRatio ? ` (${d.fgColor} on ${d.bgColor} = ${d.contrastRatio}:1)` : ''} e.g. ${(n.html || '').slice(0, 90).replace(/\n/g, ' ')}`);
      }
    };

    // Sign-in screens, as a stranger sees them.
    for (const [label, url] of [['buyer sign-in', URLS.buyer + '/'], ['worker sign-in', URLS.worker + '/'], ['admin sign-in', URLS.admin + '/']]) {
      const p = await newPage(label.startsWith('admin') ? { width: 1280, height: 900 } : undefined);
      await p.goto(url);
      await scan(p, label);
      await p.close();
    }

    const { buyer: b, worker: w, admin: a } = S.pages;
    for (const r of ['/', '/search', '/bookings', '/messages', '/profile', '/posted-jobs']) { await b.goto(URLS.buyer + r); await scan(b, 'buyer ' + r); }
    for (const r of ['/', '/jobs', '/earnings', '/payouts', '/messages', '/calendar', '/profile', '/settings', '/help']) { await w.goto(URLS.worker + r); await scan(w, 'worker ' + r); }
    for (const r of ['/', '/users', '/verification', '/transactions', '/disputes', '/reports', '/categories', '/analytics', '/settings']) { await a.goto(URLS.admin + r); await scan(a, 'admin ' + r); }
    assert(problems.length === 0, 'accessibility violations:\n      ' + problems.join('\n      '));
  }],

  ['public site: landing and legal pages render, make no third-party requests, and pass accessibility', async ({ newPage }) => {
    const p = await newPage({ width: 1280, height: 900 });
    const foreign = [];
    const consoleErrors = [];
    p.on('request', (r) => { const u = new URL(r.url()); if (!['localhost', '127.0.0.1'].includes(u.hostname) && u.protocol.startsWith('http')) foreign.push(r.url()); });
    p.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 160)); });
    p.on('response', (r) => { if (r.status() >= 400) consoleErrors.push(`${r.status()} ${r.url()}`); });
    const problems = [];
    for (const [route, mustShow] of [['/', 'Find trusted help'], ['/terms', 'Terms of Service'], ['/privacy', 'Privacy Policy']]) {
      await p.goto(URLS.landing + route);
      await expectText(p, mustShow); // would catch a crashed client render ("This page couldn't load")
      await p.waitForTimeout(1500);
      const r = await new AxeBuilder({ page: p }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      for (const v of r.violations.filter((x) => ['serious', 'critical'].includes(x.impact))) problems.push(`landing ${route}: ${v.id} x${v.nodes.length} e.g. ${(v.nodes[0].html || '').slice(0, 90)}`);
    }
    assert(foreign.length === 0, `landing page contacted third parties (blocked by CSP and a privacy/availability risk): ${foreign.join(', ')}`);
    assert(consoleErrors.length === 0, `landing page logged console errors: ${consoleErrors.join(' | ')}`);
    assert(problems.length === 0, 'landing accessibility violations:\n      ' + problems.join('\n      '));
  }],
];
