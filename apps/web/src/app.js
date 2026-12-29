import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ping } from '@tleehealth/db';
import { COLUMNS as PROFILE_COLUMNS, PROFILE_ENHANCE_SCRIPT, renderProfileFields } from '@profullstack/profile';
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { x402Gateway } from '@profullstack/x402-gateway/hono';
import { createCrawlGate } from './crawl-gate.js';
import { api, coinpayWebhook, saveSignup } from './api.js';
import { withUniversalFooter } from './universal-footer.js';
import * as auth from './auth.js';
import { config } from './config.js';
import * as credits from './credits.js';
import * as calls from './calls.js';
import * as records from './records.js';
import * as ask from './ask.js';
import * as telnyx from './telnyx.js';

const here = dirname(fileURLToPath(import.meta.url));
const pub = (name) => readFileSync(join(here, '..', 'public', name));
const root = join(here, '..', '..', '..');
const VERSION = JSON.parse(readFileSync(join(root, 'packages/cli/package.json'), 'utf8')).version;
const INSTALL_SH = readFileSync(join(root, 'bin/install.sh'), 'utf8');
const RECORD_VAULT_CRYPTO_JS = readFileSync(join(root, 'packages/cli/src/vault-crypto.js'));
const SHARE_FORMAT_JS = readFileSync(join(root, 'packages/cli/src/share-format.js'));

export const app = new Hono();

app.use('*', async (c, next) => {
  await next();
  c.header('x-content-type-options', 'nosniff');
  if (!c.res.headers.has('referrer-policy')) c.header('referrer-policy', 'strict-origin-when-cross-origin');
  if (c.req.path.startsWith('/api/')) c.header('cache-control', 'no-store');
});

// Training crawlers buy a day pass before anything else is done for them.
export const crawlGate = createCrawlGate();
if (crawlGate) app.use('*', x402Gateway(crawlGate));

// The landing page is built from the design canvas (design/Main.dc.html). Every
// HTML page gets the shared Profullstack footer as the last thing in <body>.
const page = async (c, name) =>
  c.html(await withUniversalFooter(pub(name).toString().replace('<!--year-->', String(new Date().getFullYear()))));
app.get('/', (c) => page(c, 'index.html'));
// /pricing is the address people type and tools probe. The prices are in the
// landing page's pricing section, next to the buttons that start a practice.
app.get('/pricing', (c) => c.redirect('/#pricing', 302));
app.get('/healthz', (c) => c.text('ok'));

// Tracker readings stay encrypted in this browser, but opening the app requires
// an active account session. Keep every route under /health behind that session.
const healthUser = (c) => auth.userFromSession(getCookie(c, config.session.cookie));
const healthSignIn = (c) => {
  c.header('cache-control', 'no-store');
  return c.redirect('/signin?next=%2Fhealth%2F', 302);
};
const healthAsset = (name, type, headers = {}) => async (c) => {
  if (!(await healthUser(c))) return c.body(null, 401, { 'cache-control': 'no-store' });
  return c.body(pub(`health/${name}`), 200, { 'content-type': type, 'cache-control': 'private, no-store', ...headers });
};
app.get('/health', async (c) => {
  if (!(await healthUser(c))) return healthSignIn(c);
  return c.redirect('/health/', 301);
});
app.get('/health/', async (c) => {
  if (!(await healthUser(c))) return healthSignIn(c);
  return c.body(pub('health/index.html'), 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store' });
});
app.get('/health/health.css', healthAsset('health.css', 'text/css; charset=utf-8'));
app.get('/health/health.js', healthAsset('health.js', 'text/javascript; charset=utf-8'));
app.get('/health/manifest.webmanifest', healthAsset('manifest.webmanifest', 'application/manifest+json'));
// Keep the update script public so a logged-out installed copy can replace an
// older cache-first worker and clear its cached tracker shell.
app.get('/health/sw.js', (c) =>
  c.body(pub('health/sw.js'), 200, {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': 'no-cache',
    'service-worker-allowed': '/health/',
  }),
);

// The app: one shell for the team, patients and sign-in. It talks only to /api/v1.
// The shared profile fields (@profullstack/profile) ride in the shell as a
// <template>: the signup form and Settings clone them, so the markup is the
// package's own. Email is each form's own box, so the package renders the other five.
const PROFILE_TEMPLATE = `<template id="profile-fields">${renderProfileFields({
  fields: PROFILE_COLUMNS.filter((f) => f !== 'email'),
})}</template>`;
const CONTACT_PROFILE_TEMPLATE = `<template id="contact-profile-fields">${renderProfileFields({
  fields: PROFILE_COLUMNS.filter((f) => f !== 'email'),
  importOpenProfile: true,
})}</template>`;
const shell = async (c) =>
  c.html(
    await withUniversalFooter(
      pub('app/index.html')
        .toString()
        .replace('<!--year-->', String(new Date().getFullYear()))
        .replace('<!--profile-fields-->', PROFILE_TEMPLATE)
        .replace('<!--contact-profile-fields-->', CONTACT_PROFILE_TEMPLATE),
    ),
  );
for (const p of ['/app', '/app/*', '/signin', '/signup', '/portal', '/portal/*']) app.get(p, shell);
app.get('/app/account', shell);
app.get('/patient', (c) => c.redirect('/portal', 301));
const asset = (name, type) => (c) =>
  c.body(pub(`app/${name}`), 200, { 'content-type': type, 'cache-control': 'no-cache' });
app.get('/assets/app.js', asset('app.js', 'text/javascript; charset=utf-8'));
app.get('/assets/app.css', asset('app.css', 'text/css; charset=utf-8'));
app.get('/assets/units.js', asset('units.js', 'text/javascript; charset=utf-8'));
app.get('/assets/vault-crypto.js', (c) =>
  c.body(RECORD_VAULT_CRYPTO_JS, 200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' }),
);
// Sharing: the module that seals and opens a share (also the CLI's), the
// public page a link holder opens, and the stylesheet both pages share with
// the tracker. The share page carries no footer, tracker or third-party code:
// it is where someone's readings get decrypted.
const js = (bytes) => (c) =>
  c.body(bytes, 200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
app.get('/assets/share-format.js', js(SHARE_FORMAT_JS));
app.get('/assets/share.js', (c) => js(pub('share/share.js'))(c));
app.get('/assets/providers.js', (c) => js(pub('providers/providers.js'))(c));
app.get('/assets/tracker.css', (c) =>
  c.body(pub('health/health.css'), 200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' }),
);
app.get('/share/:id', (c) =>
  c.body(pub('share/index.html'), 200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'private, no-store',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex, nofollow',
    'content-security-policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  }),
);

// The provider directory: public and indexable. One page renders search and
// each provider's record from /api/v1/providers.
app.get('/providers', (c) => page(c, 'providers/index.html'));
app.get('/providers/:npi{[0-9]{10}}', (c) => page(c, 'providers/index.html'));

// The signup form's company-from-work-email helper, from @profullstack/profile.
app.get('/assets/profile.js', (c) =>
  c.body(PROFILE_ENHANCE_SCRIPT, 200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' }),
);
// The WebAuthn browser helper, served from our own origin rather than a CDN.
const WEBAUTHN_JS = [join(here, '..', 'node_modules'), join(root, 'node_modules')]
  .map((d) => join(d, '@simplewebauthn/browser/dist/bundle/index.umd.min.js'))
  .map((p) => {
    try {
      return readFileSync(p);
    } catch {
      return null;
    }
  })
  .find(Boolean);
app.get('/assets/webauthn.js', (c) =>
  WEBAUTHN_JS
    ? c.body(WEBAUTHN_JS, 200, { 'content-type': 'text/javascript', 'cache-control': 'public, max-age=86400' })
    : c.text('missing', 404),
);

// CoinPay OAuth is a sign-in method only after its immutable provider subject
// has been linked from an already-authenticated tleehealth account.
app.get('/auth/coinpay', async (c) => {
  if (!config.coinpayOAuth.enabled) return c.redirect('/signin?error=coinpay-unavailable', 302);
  let userId = null;
  if (c.req.query('mode') === 'link') {
    const user = await auth.userFromSession(getCookie(c, config.session.cookie));
    if (!user) return c.redirect('/signin?error=coinpay-link-session', 302);
    userId = user.id;
  }
  const next = c.req.query('next') === '/health/' ? '/health/' : null;
  const { state, challenge } = await auth.createCoinPayOAuthState(userId, next);
  const authorize = new URL(config.coinpayOAuth.authorizeUrl);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: config.coinpayOAuth.clientId,
    redirect_uri: config.coinpayOAuth.redirectUri,
    scope: 'openid',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return c.redirect(authorize.toString(), 302);
});

/** Profullstack Pass: practices this user owns are paid until it expires. Never blocks sign-in. */
async function grantPass(userId, pass) {
  if (!pass?.active) return;
  try {
    await credits.applyPass(userId, pass);
  } catch (err) {
    console.error(`[coinpay] pass apply failed: ${err?.message ?? err}`);
  }
}

app.get('/auth/coinpay/callback', async (c) => {
  const query = c.req.query();
  const pending = await auth.takeCoinPayOAuthState(query.state);
  if (!pending) return c.redirect('/signin?error=coinpay-expired', 302);
  const signInError = (error) => `/signin?error=${error}${pending.next ? '&next=%2Fhealth%2F' : ''}`;
  if (query.error) return c.redirect(pending.userId ? '/app/account?coinpay=denied' : signInError('coinpay-denied'), 302);
  if (!query.code) return c.redirect(pending.userId ? '/app/account?coinpay=failed' : signInError('coinpay-failed'), 302);

  if (pending.userId) {
    const sessionUser = await auth.userFromSession(getCookie(c, config.session.cookie));
    if (!sessionUser || sessionUser.id !== pending.userId)
      return c.redirect('/signin?error=coinpay-link-session', 302);
  }

  let subject;
  let pass;
  try {
    ({ subject, pass } = await auth.coinPayIdentityFromCode(query.code, pending.codeVerifier));
  } catch (err) {
    console.error(`[coinpay] code exchange failed: ${err?.message ?? err}`);
    return c.redirect(pending.userId ? '/app/account?coinpay=failed' : signInError('coinpay-failed'), 302);
  }

  if (pending.userId) {
    const linked = await auth.linkCoinPayIdentity(pending.userId, subject);
    if (linked === 'linked') await grantPass(pending.userId, pass);
    const result = linked === 'linked' ? 'linked' : linked === 'already_used' ? 'already-used' : 'already-connected';
    return c.redirect(`/app/account?coinpay=${result}`, 302);
  }

  const session = await auth.signInWithCoinPay(subject, c.req.header('user-agent'));
  if (!session) return c.redirect(signInError('coinpay-not-linked'), 302);
  await grantPass(session.user.id, pass);
  c.header('set-cookie', auth.sessionCookie(session.sessionId));
  return c.redirect(pending.next ?? '/app', 302);
});

// The emailed sign-in link lands here, sets the session and goes to the app.
app.get('/auth/magic', async (c) => {
  const token = c.req.query('t');
  const s = token ? await auth.consumeLoginLink(token, { userAgent: c.req.header('user-agent') }) : null;
  if (!s) return c.redirect('/signin?error=expired', 302);
  await saveSignup(s.user, s.profile);
  // The link proved the mailbox; a link that just created the account takes its invite.
  const requestedNext = c.req.query('next') === '/health/' ? '/health/' : null;
  let to = requestedNext ?? '/app';
  if (!requestedNext && s.created && s.invite) {
    try {
      const r = await credits.acceptInvite(s.user.id, s.invite);
      console.log(`[invite] ${s.user.id} ${r.ok ? 'accepted' : r.reason}`);
      if (r.ok) to = '/app/invites?joined=1';
    } catch (err) {
      console.error(`[invite] accept failed: ${err?.message ?? err}`);
    }
  }
  c.header('set-cookie', auth.sessionCookie(s.sessionId));
  if (s.invite) c.header('set-cookie', `${credits.INVITE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`, { append: true });
  return c.redirect(to, 302);
});

// An invite link: keep the code (cookie + the signup link) and send them to sign up.
app.get('/i/:code', async (c) => {
  const code = credits.cleanInvite(c.req.param('code'));
  if (!code) return c.redirect('/signup', 302);
  c.header(
    'set-cookie',
    `${credits.INVITE_COOKIE}=${code}; Path=/; Max-Age=${30 * 86400}; HttpOnly; SameSite=Lax${config.isProd ? '; Secure' : ''}`,
  );
  const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  return c.html(
    await withUniversalFooter(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>You're invited to tleehealth</title><meta name="robots" content="noindex"><link rel="stylesheet" href="/assets/app.css"><link rel="icon" href="/icon.svg"></head>
<body><div class="center"><div class="auth"><h1>You're invited to tleehealth</h1>
<p class="muted">Scheduling, prescriptions, labs and AI follow-up calls for your practice. Join with this invite and you both get ${credits.INVITE_BONUS_DAYS} days of the paid plan, on top of the 14-day trial.</p>
<p class="mono small">${esc(code)}</p>
<p><a class="btn primary" href="/signup?invite=${encodeURIComponent(code)}">Create your account</a></p>
<p class="dim small">Already have an account? <a href="/app/invites?code=${encodeURIComponent(code)}">Sign in</a>; invites count for accounts in their first ${credits.INVITEE_MAX_AGE_DAYS} days.</p>
</div></div></body></html>`),
  );
});
app.get('/invites', (c) => c.redirect('/app/invites', 302));

// The provider (MyChart or any SMART on FHIR portal) sends the patient back here
// after they sign in there and allow access. The import starts right away.
app.get('/connect/callback', async (c) => {
  const q = c.req.query();
  const r = await records.finish(q).catch((err) => ({ error: err.message, return_to: 'portal' }));
  if (!r.error && r.connection) records.syncInBackground(r.connection.id);
  if (r.return_to === 'cli') {
    const name = String(r.connection?.provider_name ?? 'your provider').replace(/[<>&"]/g, '');
    const msg = r.error
      ? `Could not connect: ${String(r.error).replace(/[<>&"]/g, '')}`
      : `Connected to ${name}. Your records are importing now; you can close this tab and go back to the terminal.`;
    return c.html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>tleehealth</title>
<body style="font:16px system-ui;background:#0b0f0d;color:#e6efe9;display:grid;place-items:center;min-height:90vh"><p style="max-width:32em">${msg}</p></body>`, r.error ? 400 : 200);
  }
  const to = new URL('/portal/records', 'http://x');
  if (r.error) to.searchParams.set('error', String(r.error).slice(0, 200));
  else to.searchParams.set('connected', r.connection.id);
  return c.redirect(`${to.pathname}${to.search}`, 302);
});

// c0mpute.com sends the person back here after they allow "Ask AI" to bill
// their compute balance. The state is single use and bound to this session.
app.get('/connect/c0mpute/callback', async (c) => {
  const user = await auth.userFromSession(getCookie(c, config.session.cookie));
  if (!user) return c.redirect(`/signin?next=${encodeURIComponent('/portal/records')}`, 302);
  const r = await ask.finishConnect(user, c.req.query()).catch((err) => ({ error: err.message, return_to: err.extra?.return_to }));
  const to = new URL(r.return_to || '/portal/records', 'http://x');
  if (r.error) to.searchParams.set('c0mpute_error', String(r.error).slice(0, 200));
  else to.searchParams.set('c0mpute', 'connected');
  return c.redirect(`${to.pathname}${to.search}`, 302);
});

app.post('/webhooks/coinpay', coinpayWebhook);

// Telnyx call events for the AI calls. Signed with ed25519 over the raw body.
app.post('/webhooks/telnyx', async (c) => {
  const raw = await c.req.text();
  const ok = telnyx.verifyWebhook({
    rawBody: raw,
    signature: c.req.header('telnyx-signature-ed25519'),
    timestamp: c.req.header('telnyx-timestamp'),
  });
  if (!ok) return c.json({ error: 'bad signature' }, 401);
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return c.json({ error: 'bad json' }, 400);
  }
  // Always 200 once verified: a thrown error here would make Telnyx retry an
  // event we already half-applied. Failures are logged and visible on the call row.
  const result = await calls.handleTelnyxEvent(event).catch((err) => {
    console.error('[telnyx]', event?.data?.event_type, err.message);
    return { error: err.message };
  });
  // Event type and what we did with it; no patient details.
  console.log(`[telnyx] ${event?.data?.event_type} -> ${Object.entries(result ?? {}).map(([k, v]) => `${k}:${typeof v === 'string' ? v.slice(0, 40) : v}`).join(' ')}`);
  return c.json({ ok: true, result });
});

/* --------------------------------------------------------------------- API -- */

app.get('/api/v1', (c) => c.json({ name: 'tleehealth', version: VERSION, docs: 'https://tleehealth.pwa.pit.world/llms.txt' }));

// Up means the app AND its database answer; 503 otherwise.
app.get('/api/v1/health', async (c) => {
  const database = await ping();
  const ok = database === 'ok';
  return c.json({ ok, service: 'tleehealth', version: VERSION, database }, ok ? 200 : 503);
});

app.route('/api/v1', api);

app.notFound((c) =>
  c.req.path.startsWith('/api/') ? c.json({ error: 'not found' }, 404) : c.text('Not found', 404),
);

/* ------------------------------------------------------------- PWA + misc -- */

app.get('/manifest.webmanifest', (c) =>
  c.body(pub('manifest.webmanifest'), 200, { 'content-type': 'application/manifest+json' }),
);
app.get('/sw.js', (c) => c.body(pub('sw.js'), 200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' }));
app.get('/icon-192.png', (c) => c.body(pub('icon-192.png'), 200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }));
app.get('/icon-512.png', (c) => c.body(pub('icon-512.png'), 200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }));
app.get('/pwa-register.js', (c) => c.body(pub('pwa-register.js'), 200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=86400' }));
app.get('/icon.svg', (c) =>
  c.body(pub('icon.svg'), 200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' }),
);
app.get('/favicon.ico', (c) => c.redirect('/icon.svg', 301));
app.get('/install.sh', (c) => c.body(INSTALL_SH, 200, { 'content-type': 'text/x-shellscript' }));
// Our public signing key for JWT client authentication (Epic fetches this).
// Epic wants distinct non-production and production URLs, so the sandbox
// registration points at the second path; both serve the same public key.
const jwksRoute = (c) => {
  const set = records.jwks();
  return set ? c.json(set, 200, { 'cache-control': 'public, max-age=3600' }) : c.json({ keys: [] }, 404);
};
app.get('/.well-known/jwks.json', jwksRoute);
app.get('/.well-known/jwks-sandbox.json', jwksRoute);
app.get('/.well-known/openwebring.json', (c) =>
  c.json({
    openwebring: '0.1',
    site: { url: 'https://tleehealth.pwa.pit.world/', name: 'tleehealth' },
    made_by: 'both',
    rings: [{ ring: 'https://rssamplifier.com/ring/profullstack', slug: 'tleehealth-com' }],
  }),
);
app.get('/terms', (c) => page(c, 'terms.html'));
app.get('/privacy', (c) => page(c, 'privacy.html'));
app.get('/robots.txt', (c) =>
  c.text(`User-agent: *\nAllow: /\nDisallow: /app\nDisallow: /portal\n\nSitemap: ${config.siteUrl}/sitemap.xml\n`),
);
// The public pages on SITE_URL (https://tleehealth.pwa.pit.world). The app, the
// portal and /health need a session, so they are left out.
const SITEMAP_PAGES = ['/', '/providers', '/signup', '/signin', '/terms', '/privacy'];
app.get('/sitemap.xml', (c) =>
  c.body(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${SITEMAP_PAGES.map(
      (p) => `  <url><loc>${config.siteUrl.replace(/&/g, '&amp;')}${p}</loc></url>`,
    ).join('\n')}\n</urlset>\n`,
    200,
    { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  ),
);
app.get('/llms.txt', (c) =>
  c.text(`# tleehealth

> Telehealth and practice management: scheduling across offices, prescriptions and
> refills, labs, after-visit summaries and a patient portal. One account can own many
> practices; each has locations, a team and its own bill. Patient advocates run care
> plans and log navigation time, and the superbill turns it into Medicare's
> care-management codes (PIN, CHI, CCM).

Pricing: $10 per team seat per month, or $199/month for up to 1,000 seats. Patients and leads are free.

## API (https://tleehealth.pwa.pit.world/api/v1)
Authenticate with a session cookie or \`Authorization: Bearer th_live_...\` (create a key in the app under Settings).
- GET /health
- GET /me                                   your practices and user type in each
- GET|PUT|PATCH /me/profile                 your contact details: first_name, last_name, company_domain, job_title, linkedin_url
- GET /schedule?date=YYYY-MM-DD&org=<id>    the day's appointments
- GET /orgs/:org/today                      appointments + refills, labs and summaries waiting on a human
- GET|POST /orgs/:org/people?type=team|patient|lead
- GET|POST /orgs/:org/appointments, PATCH /orgs/:org/appointments/:id
- GET /orgs/:org/patients/:id               the chart (audit-logged)
- POST /orgs/:org/patients/:id/medications | labs | refills
- POST /orgs/:org/refills/:id/approve|deny, /orgs/:org/labs/:id/release
- PUT /orgs/:org/appointments/:id/summary, POST /orgs/:org/summaries/:id/sign
- GET /portal                               a patient's own visits, meds, results and summaries
- GET /records/providers?q=mychart name      search provider names; automatic connections are paused
- POST /records/import                      multipart form with one or more files uploads a patient's downloaded records
- GET /records                              connections, personal information, counts per category
- GET /records/items?category=&q=&connection=  imported records: visits, after-visit summaries, notes, labs, imaging, meds, conditions, allergies, immunizations, procedures
- GET /records/files/:id                    an attached file (PDF summary, note, image)
- POST /records/connections/:id/sync is paused for new imports; DELETE /records/connections/:id deletes everything imported through it
- PUT /records/connections/:id/share        {"org_id","shared"}: show a connection to a practice you are a patient of
- GET /records/export?format=zip|bundle     download everything: readable files + raw FHIR, or one FHIR Bundle
- GET /orgs/:org/patients/:id/records       what that patient shared with the practice (audit-logged)
- POST /records/ask {"question","patient_id"?}  Ask AI about imported records: answer + [R#] citations, paid from the caller's own c0mpute.com balance; runs only on c0mpute's house lane (Profullstack-operated node), no transcript stored. Errors carry "reason": c0mpute_not_connected | c0mpute_locked | c0mpute_reconnect | balance_required (+top_up) | house_lane_unavailable. Not medical advice.
- GET /c0mpute, DELETE /c0mpute             the caller's c0mpute connection (status, balance) / revoke it; connecting is in the web app at /portal/records
- GET /providers?q=&specialty=&city=&state=&zip=&type=&page=   the provider directory: every US clinician and organization with an NPI (no key needed)
- GET /providers/:npi, GET /providers/specialties              one provider; the specialty ids and states the search takes
- GET|POST /health/shares, DELETE /health/shares/:id            health tracker shares: ciphertext sealed in the browser under a one-time passkey
- GET /shared/:id                                              the encrypted share behind a link (no key needed; the passkey opens it locally)
- GET|PUT /orgs/:org/call-settings          AI calls: on/off, hours before/after, calling window, attempts
- POST /orgs/:org/appointments/:id/call     call the patient now ({"kind":"reminder"|"followup"})
- GET /credits, POST /credits/redeem {code, org_id?}, POST /orgs/:org/billing/apply-credits {days}   credit codes: days of a practice's paid plan
- GET|POST /invites, POST /invites/accept {code}   invites: 3 per account, both sides get 7 days; landing page /i/<code>
- GET /orgs/:org/calls/:id                  outcome, summary and transcript; POST .../resolve when handled
- GET|PUT /orgs/:org/patients/:id/care-plan, POST .../care-plan/items, PATCH /orgs/:org/care-plan-items/:id
                                            goals and tasks with owners and due dates; shared plans show in the portal
- POST /orgs/:org/patients/:id/programs     enroll in PIN, PIN peer support, CHI or CCM (consent, initiating visit, billing practitioner)
- PATCH /orgs/:org/programs/:id             consent (renews it), billing practitioner, end
- POST /orgs/:org/programs/:id/time         log navigation minutes ({"minutes", "activity", "note", "performed_on"})
- GET /orgs/:org/caseload?month=YYYY-MM     enrollments, minutes toward G0023/G0024, G0019/G0022, 99490/99439, open tasks
- GET /orgs/:org/superbill?month=YYYY-MM&format=csv
                                            the month's billable codes per patient, ready or on hold with the reason

## Tools
- CLI + TUI: npm i -g @profullstack/tleehealth  (or: curl -fsSL https://tleehealth.pwa.pit.world/install.sh | sh)
- MCP: npx -y @profullstack/tleehealth-mcp
`),
);
