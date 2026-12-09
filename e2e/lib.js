// Shared helpers for the browser end-to-end suite.
const { chromium } = require('playwright');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const env = (k, d) => process.env[k] || d;

const URLS = {
  api: env('E2E_API_URL', 'http://localhost:3001/api/v1'),
  buyer: env('E2E_BUYER_URL', 'http://localhost:3000'),
  worker: env('E2E_WORKER_URL', 'http://localhost:3002'),
  admin: env('E2E_ADMIN_URL', 'http://localhost:3003'),
  landing: env('E2E_LANDING_URL', 'http://localhost:3004'),
};
const ADMIN = { email: env('E2E_ADMIN_EMAIL', 'admin@oja.test'), password: env('E2E_ADMIN_PASSWORD', 'Admin12345pass') };
const PASSWORD = 'Passw0rdTest1';
const API_LOG = env('E2E_API_LOG', '');
const ARTIFACTS = path.join(__dirname, 'artifacts');

const pageErrors = [];

async function launch() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const browser = await chromium.launch(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH, args: ['--no-sandbox'] } : {});
  /** A fresh browser profile (own localStorage), phone-sized by default because that is how the product is used. */
  const newPage = async (viewport = { width: 420, height: 900 }) => {
    const ctx = await browser.newContext({ viewport });
    await ctx.addInitScript(() => {
      localStorage.setItem('oja_buyer_tour_completed', 'true');
      localStorage.setItem('oja_worker_tour_completed', 'true');
    });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(`${e.message} @ ${page.url()}`));
    return page;
  };
  return { browser, newPage };
}

// ─── Mailbox: the API runs with MAIL_PROVIDER=console, which writes each message to its log ───

function readMails() {
  if (!API_LOG) throw new Error('Set E2E_API_LOG to the file the API writes its log to (needed to read verification and reset links)');
  const log = fs.readFileSync(API_LOG, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');
  const mails = [];
  const re = /\[mail:console\] to=(\S+) subject="([^"]*)"\n([\s\S]*?)(?=\n[^\n]*\[Nest\]|\n*$)/g;
  let m;
  while ((m = re.exec(log))) mails.push({ to: m[1], subject: m[2], text: m[3] });
  return mails;
}

/** Latest link of the form <anything>/<pathFragment>?token=… sent to `email`. Polls, since mail is sent asynchronously. */
async function mailLink(email, pathFragment, timeoutMs = 15000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const hit = readMails().filter((x) => x.to === email).map((x) => new RegExp(`https?://\\S*${pathFragment}\\?token=\\S+`).exec(x.text)).filter(Boolean).pop();
    if (hit) return hit[0];
    if (Date.now() > until) throw new Error(`No "${pathFragment}" mail arrived for ${email}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

// ─── TOTP (RFC 6238), so the suite can act as the user's authenticator app ───

function totp(base32Secret, at = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of base32Secret.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
  const h = crypto.createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

const ID_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

module.exports = { URLS, ADMIN, PASSWORD, ARTIFACTS, launch, mailLink, totp, ID_PNG, pageErrors };
