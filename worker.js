// Cloudflare Worker in front of the static site in ./public.
//
//   /auth/login      redirect to Discord OAuth (state cookie)
//   /auth/callback   exchange the code, check server membership (and role), set the session cookie
//   /auth/logout     clear the session cookie
//   /demo, /demo/*   the same site in demo mode: sample data, no login, no Apps Script calls
//   /api/data        [login] GET Apps Script ?action=data&key=GAS_SECRET (shared copy, APP.dataCacheSeconds; see apiData)
//   /api/post        [login] POST to Apps Script, adding the key, the Discord id, roles and username (only when APP.allowPost)
//   /api/me          [login] who the person may post for (Apps Script action 'who'; only when APP.identity)
//   /api/access      [login] {tm: true} when the member has a role in TM_ROLE_IDS (only when APP.tmRoles); admin: true for the Admin role (APP.adminSheets)
//   /api/sheets      [Admin only] GET: which sheets the site reads. POST {contracts, tierMaker, save}: check, or check and save new ones (only when APP.adminSheets)
//   /privacy         what the app collects, where it goes and how long it is kept; no login
//   everything else  [login] static assets (index.html etc.)
//
// Vars (wrangler.jsonc): DISCORD_CLIENT_ID, GUILD_ID, GAS_URL (MGMT_ROLE_IDS only when APP.requireRole)
// KV (optional, wrangler.jsonc kv_namespaces): DATA_KV, the copy of the sheet data every visitor shares (see warmData)
// Secrets (wrangler secret put): DISCORD_CLIENT_SECRET, SESSION_SECRET, GAS_SECRET, DEV_IDS (optional: developer Discord ids)
//
// The session is an HMAC-signed cookie (Discord id, username, expiry, and role ids when APP.identity). Nothing is stored
// server-side. Membership and roles are checked at login only, so removing someone's role
// takes effect when their session expires (APP.sessionDays).
//
// Cron (only with APP.cronWarm and a "triggers" entry in wrangler.jsonc): every minute, while someone is online,
// asks Apps Script to re-read the sheet (?action=warm), so changes in the sheet reach the site within about a minute.

// ---- Per-app settings for Lineups & Tryouts. ----
// This file is independent of the DBA's worker.js. The two started from the same code and have since diverged
// (KV cache, cron warm-up and the Sheets API live only here). A fix made here is NOT copied to the DBA
// automatically: port it by hand, and test it there first.
const APP = {
  title: 'Lineups & Tryouts',
  requireRole: false,               // any member of the RSC server
  allowPost: false,                 // this app only reads
  identity: false,                  // no /api/me
  tmRoles: true,                    // keep role ids in the session; members with a TM_ROLE_IDS role open the Tier Maker
  tmRoleOnly: true,                 // no passcode: src=tm answers 403 unless the member holds a TM_ROLE_IDS role
  adminSheets: true,                // the Admin-only Sheets tab: /api/sheets changes which spreadsheets are read
  passParams: ['force', 'src'],     // src=tm is allowed only for TM_ROLE_IDS members (checked here, then marked tmrole=1 for Apps Script)
  maintenance: false,               // no maintenance mode in this app
  adminRoleId: '400096325678530580', // Discord role "Admin": the only people who may use the Sheets tab
  sessionDays: 1,                   // how long a sign-in lasts; roles are read again at the next sign-in
  who: 'Open to members of the RSC Discord server.',
  deniedNoServer: 'You are not in the RSC Discord server.',
  deniedNoRole: '',
  maxPostBytes: 10000,
  dataCacheSeconds: 120,            // /api/data: the shared copy counts as fresh this long
  staleSeconds: 900,                // after that, an older copy (up to 15 min) is answered at once while a fresh read runs behind
  refreshWaitMs: 800,               // ...and a visitor waits at most this long for that fresh read (the page asks again a few seconds later)
  warmData: true,                   // the cron (wrangler.jsonc "triggers", every 5 min) reads both sheets and stores them in KV
  cronWarm: false                   // no "?action=warm" cron in this app
};

// ---- Constants -------------------------------------------------------------
const JOIN_URL = 'https://discord.gg/rsc';   // shown to people who are not in the RSC server
const SESSION_COOKIE = '__Host-rsc_session';
const STATE_COOKIE = '__Host-rsc_oauth';
const TS_COOKIE = '__Host-rsc_ts';   // proof that this sign-in attempt passed Turnstile (signed, bound to the state, 10 minutes)
const REFRESH_WAIT_MS = 4000;    // /api/data with APP.staleSeconds: how long a visitor waits for a fresh copy before getting the older one
const GAS_TIMEOUT_MS = 40000;    // a visitor's Apps Script read gives up after this (the Trade Hub page itself gives up at 55 s)
const BG_TIMEOUT_MS = 25000;     // background refreshes and the cron stop waiting after this (waitUntil allows 30 s)
const MAINT_TIMEOUT_MS = 5000;   // the maintenance flag check gives up after this (the site then stays up)
const MAINT_FAIL_SECONDS = 60;   // a flag check that failed is not tried again for this long (nobody waits 5 s over and over)
const SEASON_TIMEOUT_MS = 10000; // /api/season gives up after this (the page then uses its own season)
const SEASON_CACHE_SECONDS = 300;
const MAINT_CACHE_SECONDS = 10;                // how long the maintenance flag is remembered
const CACHE_PATH = '/__cache/api-data';        // synthetic Cache API key (+ /c or /tm); never served
const DISCORD_API = 'https://discord.com/api/v10';
const DISCORD_AUTHORIZE = 'https://discord.com/oauth2/authorize';
const SCOPES = 'identify guilds.members.read';
const TS_HOST = 'https://challenges.cloudflare.com';   // Cloudflare Turnstile (the sign-in page's bot check)
let TS_KEY = '';                                        // the site key while Turnstile is on for this request, else ''
const MAX_ROLES = 100;          // role ids kept in the session cookie

export default {
  async fetch(request, env, ctx) {
    return secure(await route(request, env, ctx), randomHex(16));
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cronWarm(env).catch((e) => console.error('cron warm', e && e.stack || e)));
  }
};

// ---- Cron: keep Apps Script's copy of the data fresh while someone is on the site ----------------
// Runs every minute (wrangler.jsonc "triggers"). With nobody online it does nothing, so outside busy times it costs
// nothing. Apps Script re-reads the sheet only when its copy is older than about 50 s (?action=warm); visitors then get
// that copy through /api/data. Any failure just means this minute is skipped: the 5-minute Apps Script trigger and the
// visitors' own reads still keep the site working. Returns a short status (for tests and `wrangler tail`).
async function cronWarm(env) {
  if (APP.warmData) return await warmData(env);
  if (!APP.cronWarm || !env.GAS_URL || !env.GAS_SECRET) return 'off';
  if (APP.presence && env.PRESENCE) {
    try {
      const r = await env.PRESENCE.get(env.PRESENCE.idFromName('all')).fetch('https://presence/count');
      const o = await r.json();
      if (!(o && o.count > 0)) return 'nobody online';
    } catch (e) { /* cannot tell who is online: warm anyway */ }
  }
  const r = await callGas(env, '?' + new URLSearchParams({ action: 'warm', key: env.GAS_SECRET }), null, BG_TIMEOUT_MS);
  const out = r.fail ? 'failed: ' + r.fail : r.text.slice(0, 200);
  console.log('cron warm: ' + out);
  return out;
}

async function route(request, env, ctx) {
  TS_KEY = turnstileOn(env) ? String(env.TURNSTILE_SITE_KEY) : '';
  const url = new URL(request.url);
  const path = url.pathname;
  try {
    if (path === '/demo') return Response.redirect(url.origin + '/demo/' + url.search, 302);
    if (path.startsWith('/demo/')) return demoAsset(request, env, url);
    if (path === '/rsc-logo.png' || path === '/favicon.ico' || path === '/fonts/inter-latin.woff2' || path === '/fonts/inter-latin-ext.woff2') return env.ASSETS.fetch(request); // used by the sign-in page
    if (path === '/privacy') return html(privacyPage(), 200); // open to everyone, also during maintenance
    if (path === '/auth/login') return await loginRoute(request, env, url);
    if (path === '/auth/callback') return await callback(request, env, url, ctx);
    if (path === '/auth/logout') return logout(url);

    const user = await readSession(request, env);
    // Maintenance mode: everyone except Admins gets a "back soon" answer. Nothing is deleted; this only closes the door.
    if (user && APP.maintenance && !isAdmin(user) && await maintenanceOn(env)) {
      if (path.startsWith('/api/')) return json({ error: 'maintenance', postError: MAINT_TEXT, message: MAINT_TEXT }, 503);
      return html(messagePage('Back soon', '<p>' + esc(APP.title) + ' is down for a short update. Nothing has been lost; your Trade Board entries are safe.</p><p class="small">Please check back in a little while.</p>'), 503);
    }
    if (path.startsWith('/api/')) {
      if (!user) return json({ error: 'auth', message: 'Your sign-in has expired. Sign in again.' }, 401);
      if (path === '/api/data') return await apiData(request, env, url, ctx, user);
      if (path === '/api/access' && APP.tmRoles) return json(APP.adminSheets ? { tm: tmAllowed(env, user), admin: isAdmin(user) } : { tm: tmAllowed(env, user) });
      if (path === '/api/sheets' && APP.adminSheets) return await apiSheets(request, env, url, ctx, user);
      if (path === '/api/season' && env.SEASON_URL) return await apiSeason(env);
      if (path === '/api/post' && APP.allowPost) return await apiPost(request, env, url, user, ctx);
      if (path === '/api/me' && APP.identity) return await apiMe(request, env, user);
      return json({ error: 'not_found' }, 404);
    }
    if (!user) return html(signInPage(url.pathname + url.search), 401);
    return withUser(await env.ASSETS.fetch(stripConditional(request)), user);
  } catch (err) {
    console.error('worker error', err && err.stack || err);
    if (path.startsWith('/api/')) return json({ error: 'server', postError: 'Server error, try again in a minute.', message: 'Server error, try again in a minute.' }, 500);
    return html(messagePage('Something went wrong', '<p>Please try again in a minute.</p>'), 500);
  }
}

// ---- Security headers (every response) ---------------------------------------------------------
// A second lock behind the pages' own escaping. On HTML the browser runs only scripts that carry this response's
// nonce (stamped below on every <script> the Worker sends, including the static pages), connects only to this
// site, submits forms only here, and refuses to be framed. Inline styles stay allowed (pages use style="").
// The nonce is new on every response, so HTML never keeps an ETag / Last-Modified and is never served as a 304.
// Signed-in pages stay 'private, no-store' (set in withUser: they show the user's name); other pages get 'no-cache'.
function csp(nonce, ts) {
  return [
    "default-src 'self'", "script-src 'self' 'nonce-" + nonce + "'" + (ts ? ' ' + TS_HOST : ''), "style-src 'self' 'unsafe-inline'",
    "img-src 'self'", "connect-src 'self'" + (ts ? ' ' + TS_HOST : ''), "frame-src " + (ts ? TS_HOST : "'self'"), "font-src 'self'", "object-src 'none'", "base-uri 'none'",
    "form-action 'self'" + (ts ? ' https://discord.com' : ''), "frame-ancestors 'none'"
  ].join('; ');
}
function secure(res, nonce) {
  const isHtml = (res.headers.get('Content-Type') || '').includes('text/html');
  const ts = res.headers.get('X-Turnstile') === '1';   // set by html() on pages that carry the Turnstile widget
  let out = isHtml ? new HTMLRewriter().on('script', { element(el) { el.setAttribute('nonce', nonce); } }).transform(res) : res;
  out = new Response(out.body, out);
  const h = out.headers;
  h.delete('X-Turnstile');
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Referrer-Policy', 'same-origin');
  h.set('X-Frame-Options', 'DENY');
  if (isHtml) {
    h.set('Content-Security-Policy', csp(nonce, ts));
    h.delete('ETag');
    h.delete('Last-Modified');
    if (!/no-store/.test(h.get('Cache-Control') || '')) h.set('Cache-Control', 'no-cache');   // never reused unchecked; the Back button still works
  }
  return out;
}

// ---- Demo ------------------------------------------------------------------
// /demo/<file> serves /<file>. The page sees /demo in its path and switches to demo mode;
// relative links (rsc-logo.png, demo-data.json) stay under /demo/.
function demoAsset(request, env, url) {
  const u = new URL(url);
  u.pathname = url.pathname.slice('/demo'.length).replace(/\/index\.html$/, '/');
  return env.ASSETS.fetch(new Request(u, stripConditional(request)));
}

// ---- Discord OAuth ---------------------------------------------------------
async function login(env, url, tsPassed) {
  if (!env.DISCORD_CLIENT_ID || !env.DISCORD_CLIENT_SECRET || !env.SESSION_SECRET || !env.GUILD_ID) {
    return html(messagePage('Sign-in is not set up yet', '<p>The site owner still needs to finish the Discord setup.</p>' + demoLink()), 503);
  }
  const state = randomHex(16);
  const next = safeNext(url.searchParams.get('next'));
  const q = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID,
    redirect_uri: url.origin + '/auth/callback',
    response_type: 'code',
    scope: SCOPES,
    state,
    prompt: 'none' // skip the consent screen for people who already approved the app
  });
  const cookies = [cookie(STATE_COOKIE, state + '.' + encodeURIComponent(next), 600)];
  if (tsPassed) {
    // The callback refuses a sign-in without this, so a script cannot skip the check by forging the state cookie and calling /auth/callback.
    const exp = Math.floor(Date.now() / 1000) + 600;
    cookies.push(cookie(TS_COOKIE, exp + '.' + await sign(env.SESSION_SECRET, 'ts|' + state + '|' + exp), 600));
  }
  return redirect(DISCORD_AUTHORIZE + '?' + q, cookies);
}

// Turnstile is on only when both the site key (a var) and the secret (a Worker secret) are set; otherwise sign-in works as before.
function turnstileOn(env) { return !!(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET); }
async function verifyTurnstile(env, token, ip, hostname) {
  try {
    const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token.slice(0, 2048) });
    if (ip) body.set('remoteip', ip);
    const r = await fetch(TS_HOST + '/turnstile/v0/siteverify', { method: 'POST', body, signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    if (j && j.success === true && (!j.hostname || !hostname || j.hostname === hostname)) return true;
    if (j && j.success !== true) console.error('turnstile rejected: ' + JSON.stringify((j['error-codes'] || []).slice(0, 5)));   // codes only; invalid-input-secret here means the secret is wrong
    return false;
  } catch (e) {
    console.error('turnstile verify failed', e && e.message || e);
    return false;   // closed: if Cloudflare cannot be reached, nobody gets past the sign-in button until it can
  }
}
// With Turnstile on, the button is a form: the widget adds its token, and only a verified POST starts the Discord sign-in.
// A plain GET (links, the Back button) shows the sign-in page again.
async function loginRoute(request, env, url) {
  if (!turnstileOn(env)) return await login(env, url);
  if (request.method !== 'POST') return html(signInPage(safeNext(url.searchParams.get('next'))), 200);
  let form = null;
  try { form = await request.formData(); } catch (e) { /* treated as a failed check */ }
  const next = safeNext(form ? String(form.get('next') || '/') : '/');
  const token = form ? String(form.get('cf-turnstile-response') || '') : '';
  const ok = token ? await verifyTurnstile(env, token, request.headers.get('CF-Connecting-IP'), url.hostname) : false;
  if (!ok) return html(signInPage(next, 'We could not check this browser. Please try again.'), 403);
  const u = new URL(url);
  u.searchParams.set('next', next);
  return await login(env, u, true);
}

// Did this browser pass Turnstile for this very sign-in attempt? Only the Worker can make the cookie (it is signed with SESSION_SECRET).
async function tsPassedFor(request, env, state) {
  const v = readCookies(request)[TS_COOKIE] || '';
  const dot = v.indexOf('.');
  const exp = dot > 0 ? v.slice(0, dot) : '';
  if (!/^[0-9]{1,12}$/.test(exp) || +exp < Math.floor(Date.now() / 1000) || !env.SESSION_SECRET) return false;
  return safeEqual(v.slice(dot + 1), await sign(env.SESSION_SECRET, 'ts|' + state + '|' + exp));
}

async function callback(request, env, url, ctx) {
  const clearState = cookie(STATE_COOKIE, '', 0), clearTs = cookie(TS_COOKIE, '', 0);
  const saved = readCookies(request)[STATE_COOKIE] || '';
  const dot = saved.indexOf('.');
  const state = dot > 0 ? saved.slice(0, dot) : '';
  let next = '/';
  try { next = safeNext(decodeURIComponent(saved.slice(dot + 1))); } catch (e) { /* keep '/' */ }

  if (url.searchParams.get('error')) return html(signInPage(next, 'Sign-in was cancelled.'), 401, [clearState, clearTs]);
  const code = url.searchParams.get('code');
  if (!code || !state || !safeEqual(state, url.searchParams.get('state') || '')) {
    return html(signInPage(next, 'That sign-in attempt expired. Please try again.'), 400, [clearState, clearTs]);
  }
  if (turnstileOn(env) && !(await tsPassedFor(request, env, state))) {
    return html(signInPage(next, 'That sign-in attempt expired. Please try again.'), 400, [clearState, clearTs]);
  }
  if (!env.DISCORD_CLIENT_SECRET || !env.SESSION_SECRET) return html(messagePage('Sign-in is not set up yet', demoLink()), 503, [clearState, clearTs]);

  // Code -> access token
  const tr = await fetch(DISCORD_API + '/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID,
      client_secret: env.DISCORD_CLIENT_SECRET,
      grant_type: 'authorization_code',
      code,
      redirect_uri: url.origin + '/auth/callback'
    })
  });
  if (!tr.ok) {
    console.warn('token exchange failed', tr.status);
    return html(signInPage(next, 'Discord did not accept the sign-in. Please try again.'), 502, [clearState, clearTs]);
  }
  const token = (await tr.json()).access_token;

  // Who they are, and their membership in the RSC server (404 = not a member)
  const auth = { headers: { Authorization: 'Bearer ' + token } };
  const [meRes, memberRes] = await Promise.all([
    fetch(DISCORD_API + '/users/@me', auth),
    fetch(DISCORD_API + '/users/@me/guilds/' + env.GUILD_ID + '/member', auth)
  ]);
  ctx.waitUntil(revoke(env, token)); // the token is only needed for these two calls

  if (meRes.status === 429 || memberRes.status === 429) {
    return html(messagePage('Discord is busy', '<p>Discord asked us to slow down. Wait a minute and try again.</p>' + signInButton(next, 'Try again')), 503, [clearState, clearTs]);
  }
  if (!meRes.ok || (!memberRes.ok && memberRes.status !== 404)) {
    console.warn('discord lookup failed', meRes.status, memberRes.status);
    return html(signInPage(next, 'Could not check your Discord account. Please try again.'), 502, [clearState, clearTs]);
  }
  const me = await meRes.json();
  const member = memberRes.ok ? await memberRes.json() : null;
  const name = me.username || me.global_name || String(me.id);

  // Developer: Discord ids in the DEV_IDS secret always get in (even outside the server) and hold the Admin role
  // (plus the Tier Maker roles). The id comes from Discord's own answer to this sign-in, so it cannot be claimed.
  const dev = isDev(env, me.id);
  const denied = dev ? '' : !member ? APP.deniedNoServer : (APP.requireRole && !hasRole(member, env.MGMT_ROLE_IDS)) ? APP.deniedNoRole : '';
  if (denied) {
    return html(deniedPage(name, denied, !member), 403, [clearState, cookie(SESSION_COOKIE, '', 0)]);
  }
  const payload = { id: String(me.id), u: name, exp: Date.now() + APP.sessionDays * 86400000 };
  if (APP.identity || APP.tmRoles) {
    const roles = (member && Array.isArray(member.roles) ? member.roles : []).map(String);
    const extra = dev ? [APP.adminRoleId, ...String(env.TM_ROLE_IDS || '').split(',').map((s) => s.trim())].filter(Boolean) : [];
    payload.r = [...new Set([...extra, ...roles])].slice(0, MAX_ROLES);
  }
  const session = await signSession(env, payload);
  return redirect(next, [clearState, cookie(SESSION_COOKIE, session, APP.sessionDays * 86400)]);
}

// DEV_IDS (Worker secret, comma separated Discord ids): the developer(s) of the site.
function isDev(env, id) { return String(env.DEV_IDS || '').split(',').map((s) => s.trim()).filter(Boolean).includes(String(id)); }

// Access passes if the member has ANY of the comma-separated role ids. An empty list lets nobody in.
function hasRole(member, ids) {
  const want = String(ids || '').split(',').map((s) => s.trim()).filter(Boolean);
  const roles = Array.isArray(member.roles) ? member.roles.map(String) : [];
  return want.some((r) => roles.includes(r));
}

async function revoke(env, token) {
  try {
    await fetch(DISCORD_API + '/oauth2/token/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, client_secret: env.DISCORD_CLIENT_SECRET, token, token_type_hint: 'access_token' })
    });
  } catch (e) { /* best effort */ }
}

function logout(url) {
  return redirect(url.origin + '/', [cookie(SESSION_COOKIE, '', 0)]);
}

// Only same-site paths, never back into /auth/. Control characters, spaces and backslashes are refused outright:
// browsers drop tabs and newlines from a URL and read a backslash as "/", so "/<tab>/evil.example" would leave the
// site. The rest is resolved against a dummy origin and must stay on it; the normalized path is returned, so
// "/x/../auth/" is caught as well.
function safeNext(n) {
  if (typeof n !== 'string' || n.length > 2000 || n[0] !== '/' || /[\u0000- \u007f\\]/.test(n)) return '/';
  let u;
  try { u = new URL(n, 'https://next.invalid'); } catch (e) { return '/'; }
  if (u.origin !== 'https://next.invalid' || u.pathname.startsWith('/auth/')) return '/';
  return u.pathname + u.search + u.hash;
}

// ---- Session cookie ----------------------------------------------------------
const enc = new TextEncoder();
let hmacKey = null, hmacFor = null;
async function sign(secret, data) {
  if (hmacFor !== secret) {
    hmacKey = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    hmacFor = secret;
  }
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, enc.encode(data))));
}
async function signSession(env, payload) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  return body + '.' + await sign(env.SESSION_SECRET, body);
}
async function readSession(request, env) {
  const v = readCookies(request)[SESSION_COOKIE];
  if (!v || !env.SESSION_SECRET) return null;
  const [body, sig] = v.split('.');
  if (!body || !sig || !safeEqual(sig, await sign(env.SESSION_SECRET, body))) return null;
  try {
    const s = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if ((APP.identity || APP.tmRoles) && !Array.isArray(s && s.r)) return null; // signed in before roles were kept: sign in again
    if (!s || !(s.exp > Date.now()) || !s.u) return null;
    // Issued under a longer sessionDays (e.g. before it was shortened): sign in again, so roles are re-read.
    if (s.exp - Date.now() > APP.sessionDays * 86400000 + 300000) return null;
    return s;
  } catch (e) { return null; }
}

// ---- /api/data, /api/post ----------------------------------------------------
// "Season off": an Admin switch (Sheets tab) kept in KV. While it is on, /api/data answers {error:'no_season'} and the cron
// stops reading the sheets, so nothing from the finished season is shown. Saving new sheets switches it off again.
const SEASON_OFF_KEY = 'seasonoff';
const SEASON_OFF_MSG = 'No season yet. Lineups & Tryouts is paused until the new season starts.';
let offMem = null;     // {at, v}: the last answer, kept for a few seconds so a busy site does not read KV on every request
async function getSeasonOff(env) {
  const now = Date.now();
  if (offMem && now - offMem.at < 5000) return offMem.v;
  let v = offMem ? offMem.v : null;   // a KV hiccup keeps the last known answer
  try {
    if (env.DATA_KV) {
      const o = await env.DATA_KV.get(SEASON_OFF_KEY, { type: 'json' });
      v = o && o.on === true ? { on: true, by: String(o.by || ''), at: Number(o.at) || 0 } : null;
    }
  } catch (e) { /* see above */ }
  offMem = { at: now, v };
  return v;
}
async function setSeasonOff(env, on, by) {
  const v = on ? { on: true, by: String(by || '').slice(0, 80), at: Date.now() } : null;
  if (env.DATA_KV) {
    if (v) await env.DATA_KV.put(SEASON_OFF_KEY, JSON.stringify(v)); else await env.DATA_KV.delete(SEASON_OFF_KEY);
  }
  offMem = { at: Date.now(), v };
  return v;
}

const memCache = {};  // per-isolate copies in front of KV and the Cache API: {c|tm: {body, at}}
const refreshing = {}; // when this isolate's background refresh of /api/data started, per copy (absent = none running)
const dataFreshMs = () => (APP.dataCacheSeconds || 60) * 1000;
const keepMs = () => Math.max(dataFreshMs(), (APP.staleSeconds || 0) * 1000);   // how long a copy is kept at all
const refreshWaitMs = () => APP.refreshWaitMs || REFRESH_WAIT_MS;
const DATA_KEYS = ['c', 'tm'];
// When the stored copies were last purged (ms; 0 = never). Read from KV at most every few seconds per server, like the
// season switch. KV takes up to about a minute to reach every server, so other servers stop using old copies within that.
const PURGE_KEY = 'datapurged';
let purgeMem = { at: 0, v: 0 };   // {at: when KV was read, v: purge time}
async function purgedAt(env) {
  const now = Date.now();
  if (!env || !env.DATA_KV || now - purgeMem.at < 5000) return purgeMem.v;
  let v = purgeMem.v;   // a KV hiccup keeps the last known time; it never moves back
  try {
    const o = await env.DATA_KV.get(PURGE_KEY, { type: 'json' });
    v = Math.max(v, Number(o && o.at) || 0);
  } catch (e) { /* see above */ }
  purgeMem = { at: now, v };
  return v;
}

async function apiData(request, env, url, ctx, user) {
  if (request.method !== 'GET') return json({ error: 'method' }, 405);
  if (!env.GAS_URL || !env.GAS_SECRET) return json({ error: 'server', message: 'The data endpoint is not set up (GAS_URL / GAS_SECRET).' }, 503);
  if (await getSeasonOff(env)) return dataResponse(JSON.stringify({ error: 'no_season', message: SEASON_OFF_MSG }), 'OFF');
  const fwd = new URLSearchParams({ action: 'data' });
  for (const k of APP.passParams) {
    const v = url.searchParams.get(k);
    if (v !== null && v !== '') fwd.set(k, v);
  }
  if (fwd.get('src') && fwd.get('src') !== 'tm') fwd.delete('src');   // anything but the Tier Maker is the Contracts sheet
  const tm = fwd.get('src') === 'tm';
  // Tier Maker: only members with a role in TM_ROLE_IDS. Only this Worker can set tmrole (it is not in passParams, so a
  // browser cannot send it); Apps Script accepts it only together with the shared key.
  fwd.delete('tmrole');
  if (tm && APP.tmRoles && tmAllowed(env, user)) { fwd.delete('tmkey'); fwd.set('tmrole', '1'); }
  else if (tm && APP.tmRoleOnly) return json({ error: 'forbidden', message: 'The Tier Maker is for management only.' }, 403);
  const force = fwd.get('force') === '1';
  // A shared copy is the same answer for everyone who may ask. The Tier Maker counts only for role holders, so a copy
  // made for them is never handed to anyone else.
  const shared = [...fwd.keys()].every((k) => k === 'action' || k === 'force' || k === 'src' || k === 'tmrole') && (!tm || fwd.get('tmrole') === '1');
  const ck = tm ? 'tm' : 'c';
  fwd.set('key', env.GAS_SECRET);
  if (shared && !force) {
    const hit = await cacheGet(env, url, ck);
    if (hit && Date.now() - hit.at < dataFreshMs()) return dataResponse(hit.body, 'HIT');
    // An older copy (only with APP.staleSeconds): read a fresh one, but wait for it only briefly; if Apps Script is
    // slower, answer with the older copy (the page shows its time and asks again) and let the read finish behind.
    if (hit) {
      const fresh = await refreshBehind(env, url, fwd, ctx, refreshWaitMs(), ck);
      return fresh ? dataResponse(fresh, 'MISS') : dataResponse(hit.body, 'STALE');
    }
  }
  const started = Date.now();
  const r = await callGas(env, '?' + fwd, null, GAS_TIMEOUT_MS);
  if (r.fail) return json({ error: 'upstream', message: r.fail }, 502);
  if (shared && r.good) ctx.waitUntil(cachePut(env, url, r.text, started, ck));
  return dataResponse(r.text, 'MISS');
}

// Reads a fresh copy and stores it. Resolves with its text if it arrives within waitMs (else null; the read goes on
// behind, up to BG_TIMEOUT_MS). One such read at a time per isolate and copy: while one runs, others get null at once.
// A failed read keeps the older copy.
async function refreshBehind(env, url, fwd, ctx, waitMs, ck) {
  const now = Date.now();
  if (refreshing[ck] && now - refreshing[ck] < BG_TIMEOUT_MS + 5000) return null;
  refreshing[ck] = now;
  const read = callGas(env, '?' + fwd, null, BG_TIMEOUT_MS).catch(() => ({ fail: 'error' }));
  ctx.waitUntil(read.then((r) => (r.good ? cachePut(env, url, r.text, now, ck) : null))
    .catch(() => { /* keep the older copy */ })
    .finally(() => { if (refreshing[ck] === now) delete refreshing[ck]; }));
  let timer;
  const late = new Promise((res) => { timer = setTimeout(() => res(null), waitMs); });
  const r = await Promise.race([read, late]);
  clearTimeout(timer);
  return r && r.good ? r.text : null;
}

// Cron (every 5 min): reads both sheets from Apps Script and stores them in KV, where every visitor, on any Cloudflare
// server, finds them. So the first visitor after a quiet period gets a stored copy at once instead of waiting for a read.
async function warmData(env) {
  if (!env.GAS_URL || !env.GAS_SECRET) return 'off';
  if (await getSeasonOff(env)) return 'season off';
  // Both sheets are read at the same time (one slow read no longer holds up the other).
  const out = await Promise.all(DATA_KEYS.map(async (ck) => {
    const q = new URLSearchParams({ action: 'data', key: env.GAS_SECRET });
    if (ck === 'tm') { q.set('src', 'tm'); q.set('tmrole', '1'); }
    const started = Date.now();
    const r = await callGas(env, '?' + q, null, BG_TIMEOUT_MS);
    if (r.good) { await cachePut(env, null, r.text, started, ck, true); return ck + ': ok'; }
    return ck + ': ' + (r.fail || 'not stored');
  }));
  const msg = out.join(', ');
  console.log('warm data: ' + msg);
  return msg;
}

// Admin only: which sheets the site reads, and changing them. The sheets are checked first; a save that passes retires
// every stored copy and starts reading the new sheets at once.
async function apiSheets(request, env, url, ctx, user) {
  if (!isAdmin(user)) return json({ error: 'forbidden', message: 'Only Admins can change the sheets.' }, 403);
  if (!env.GAS_URL || !env.GAS_SECRET) return json({ error: 'server', message: 'The data endpoint is not set up (GAS_URL / GAS_SECRET).' }, 503);
  if (request.method === 'GET') {
    const r = await callGas(env, '?' + new URLSearchParams({ action: 'sheets', key: env.GAS_SECRET }), null, GAS_TIMEOUT_MS);
    if (r.fail) return json({ error: 'upstream', message: r.fail }, 502);
    let o0 = null;
    try { o0 = JSON.parse(r.text); } catch (e) { /* passed on as is */ }
    if (o0 && typeof o0 === 'object' && !Array.isArray(o0)) { o0.seasonOff = (await getSeasonOff(env)) || { on: false }; return dataResponse(JSON.stringify(o0), 'SHEETS'); }
    return dataResponse(r.text, 'SHEETS');
  }
  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  if (request.headers.get('Origin') !== url.origin) return json({ error: 'forbidden', message: 'Blocked: request from another site.' }, 403);
  const text = await request.text();
  if (text.length > 2000) return json({ error: 'too_large', message: 'Request too large.' }, 413);
  let body;
  try { body = JSON.parse(text); } catch (e) { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'bad_request', message: 'Bad request.' }, 400);
  // The season switch: handled here, no Apps Script call. Turning it off again starts reading the sheets at once.
  if (typeof body.seasonOff === 'boolean') {
    let v;
    try { v = await setSeasonOff(env, body.seasonOff, user.u); } catch (e) { return json({ error: 'server', message: 'Could not save the switch. Try again.' }, 500); }
    await purgeData(env, url);
    if (!v) ctx.waitUntil(warmData(env).catch(() => { /* the next visitor reads the sheets instead */ }));
    return json({ ok: true, seasonOff: v || { on: false } });
  }
  const field = (v) => (typeof v === 'string' ? v.trim().slice(0, 300) : '');
  const save = body.save === true;
  const r = await callGas(env, '?key=' + encodeURIComponent(env.GAS_SECRET), {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ action: save ? 'setsheets' : 'checksheets', contracts: field(body.contracts), tierMaker: field(body.tierMaker), by: user.u })
  }, save ? 0 : GAS_TIMEOUT_MS);
  if (r.fail) return json({ error: 'upstream', message: r.fail }, 502);
  let o = null;
  try { o = JSON.parse(r.text); } catch (e) { /* passed on as is */ }
  if (o && o.saved === true) {
    try { await setSeasonOff(env, false); } catch (e) { /* the switch stays as it was */ }   // new sheets mean the new season has started
    await purgeData(env, url);
    ctx.waitUntil(warmData(env).catch(() => { /* the next visitor reads the new sheets instead */ }));
  }
  return dataResponse(r.text, 'SHEETS');
}

// Forget every stored copy of the sheet data (after the sheets were changed or the season was switched). The time of
// the purge is kept in KV: a copy whose read started before it is refused when stored and when read (see purgedAt), so
// a slow read of the old sheets that lands after the purge cannot bring them back on this server or any other.
async function purgeData(env, url) {
  const t = Date.now();
  purgeMem = { at: t, v: Math.max(t, purgeMem.v) };
  try { if (env.DATA_KV) await env.DATA_KV.put(PURGE_KEY, JSON.stringify({ at: t }), { expirationTtl: 172800 }); } catch (e) { /* this server still knows; KV copies expire anyway */ }
  for (const ck of DATA_KEYS) {
    delete memCache[ck];
    try { await caches.default.delete(new Request(url.origin + CACHE_PATH + '/' + ck)); } catch (e) { /* see cacheGet */ }
    try { if (env.DATA_KV) await env.DATA_KV.delete('data:' + ck); } catch (e) { /* the copy simply expires */ }
  }
}

// Season label from another app's public ?action=season (Lineups reads the Draft Board's).
// Cached for 5 minutes here so every visitor does not call Apps Script. Any failure returns
// an empty season, and the page then falls back to its own.
let seasonCache = null; // {body, at}
async function apiSeason(env) {
  if (seasonCache && Date.now() - seasonCache.at < SEASON_CACHE_SECONDS * 1000) return dataResponse(seasonCache.body, 'HIT');
  let season = '';
  try {
    const r = await fetch(env.SEASON_URL + '?action=season', { redirect: 'follow', signal: AbortSignal.timeout(SEASON_TIMEOUT_MS) });
    const o = JSON.parse(await r.text());
    if (o && typeof o.season === 'string') season = o.season.trim().slice(0, 40);
  } catch (e) { /* use the page's own season */ }
  const body = JSON.stringify({ season });
  if (season) seasonCache = { body, at: Date.now() };
  return dataResponse(body, 'MISS');
}

async function apiPost(request, env, url, user, ctx) {
  if (request.method !== 'POST') return json({ postError: 'Method not allowed.' }, 405);
  if (request.headers.get('Origin') !== url.origin) return json({ postError: 'Blocked: request from another site.' }, 403);
  if (!env.GAS_URL || !env.GAS_SECRET) return json({ postError: 'The data endpoint is not set up (GAS_URL / GAS_SECRET).' }, 503);
  const text = await request.text();
  if (text.length > APP.maxPostBytes) return json({ postError: 'Request too large.' }, 413);
  let body;
  try { body = JSON.parse(text); } catch (e) { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ postError: 'Bad request.' }, 400);
  delete body.key;
  body.postedBy = user.u; // who made the change (recorded on the Trade Board)
  body.discordId = user.id; // Apps Script decides who may post for which GM from these two
  body.roles = Array.isArray(user.r) ? user.r : [];
  const r = await callGas(env, '?key=' + encodeURIComponent(env.GAS_SECRET), {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(body)
  });
  if (r.fail) return json({ postError: r.fail }, 502);
  // A Trade Board save returns the fresh board: share it. Admin replies (AGM list, backups ...) are not board data.
  if (r.good && isBoardData(r.text)) ctx.waitUntil(cachePut(env, url, r.text));
  return dataResponse(r.text, 'POST');
}

// Maintenance flag, read from Apps Script and remembered for MAINT_CACHE_SECONDS. If it cannot be read the site stays up.
const MAINT_TEXT = 'The site is down for a short update. Try again in a little while.';
let maintCache = null; // {on, at}
// Does this member hold one of the roles in TM_ROLE_IDS (comma separated)? Roles are read at sign-in.
function tmAllowed(env, user) { return hasRole({ roles: user && user.r }, env.TM_ROLE_IDS); }
function isAdmin(user) { return !!APP.adminRoleId && Array.isArray(user && user.r) && user.r.indexOf(APP.adminRoleId) >= 0; }
async function maintenanceOn(env) {
  if (maintCache && Date.now() - maintCache.at < maintCache.ttl * 1000) return maintCache.on;
  let on = false, failed = false;
  if (env.GAS_URL && env.GAS_SECRET) {
    const r = await callGas(env, '?key=' + encodeURIComponent(env.GAS_SECRET), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'maint' })
    }, MAINT_TIMEOUT_MS);
    if (r.fail) failed = true;
    else { try { on = JSON.parse(r.text).maintenance === true; } catch (e) { failed = true; } }
  }
  maintCache = { on, at: Date.now(), ttl: failed ? MAINT_FAIL_SECONDS : MAINT_CACHE_SECONDS };
  return on;
}

// Who the signed-in person may post for: {who: {canPost, gm, franchise, how, why}}. Never cached.
async function apiMe(request, env, user) {
  if (request.method !== 'GET') return json({ error: 'method' }, 405);
  if (!env.GAS_URL || !env.GAS_SECRET) return json({ error: 'server', message: 'The data endpoint is not set up (GAS_URL / GAS_SECRET).' }, 503);
  const r = await callGas(env, '?key=' + encodeURIComponent(env.GAS_SECRET), {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ action: 'who', discordId: user.id, roles: Array.isArray(user.r) ? user.r : [] })
  }, GAS_TIMEOUT_MS);
  if (r.fail) return json({ error: 'upstream', message: r.fail }, 502);
  return dataResponse(r.text, 'ME');
}

function isBoardData(text) {
  try { return Array.isArray(JSON.parse(text).tiers); } catch (e) { return false; }
}

// Calls Apps Script. Returns {text, good} (good = real data, safe to cache) or {fail: message}.
// timeoutMs (optional): give up after this long. Saves (/api/post) pass none: a save that is still running must not be
// reported as failed while it may yet go through.
async function callGas(env, query, init, timeoutMs) {
  let res, text;
  const opts = Object.assign({ redirect: 'follow' }, init || {});
  if (timeoutMs) opts.signal = AbortSignal.timeout(timeoutMs);
  try {
    res = await fetch(env.GAS_URL + query, opts);
    text = await res.text();
  } catch (e) {
    const late = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return { fail: late ? 'Apps Script did not answer in time. Try again in a minute.' : 'Could not reach Apps Script. Try again in a minute.' };
  }
  let o;
  try { o = JSON.parse(text); } catch (e) { o = null; }
  if (!o || typeof o !== 'object') return { fail: 'Apps Script sent an unexpected reply (HTTP ' + res.status + ').' };
  if (o.error === 'unauthorized') return { fail: 'Apps Script rejected the Worker key. GAS_SECRET must match in the Worker and in Script Properties.' };
  return { text, good: !o.error && !o.postError && !o.stale };
}

// The newest shared copy this isolate can see, {body, at}, or null (none, or older than keepMs()).
// at = when the read of that copy started. Looks in memory, then the Cache API (only works on custom domains), then KV.
// A copy read before the last purge (old sheets) is never used.
async function cacheGet(env, url, ck) {
  ck = ck || 'c';
  const now = Date.now();
  const cut = await purgedAt(env);
  let mem = memCache[ck];
  if (mem && mem.at < cut) { delete memCache[ck]; mem = null; }
  if (mem && now - mem.at < dataFreshMs()) return mem;
  let best = mem || null;
  const take = (c) => { if (c && c.at >= cut && (!best || c.at > best.at)) { best = c; memCache[ck] = c; } };
  try {
    const r = await caches.default.match(new Request(url.origin + CACHE_PATH + '/' + ck));
    if (r) take({ body: await r.text(), at: Number(r.headers.get('X-Stored-At')) || 0 });
  } catch (e) { /* Cache API unavailable: the in-memory copy still works */ }
  if (!best || now - best.at >= dataFreshMs()) take(await kvGet(env, ck));
  return best && now - best.at < keepMs() ? best : null;
}

// at = when the read started (default: now). A read that started before the copy already here (e.g. one stored right
// after a save) is older and is dropped, and so is one that started before the last purge (it may hold the old sheets).
// toKv: also store it in KV (only the cron and a sheet change do; free KV allows 1,000 writes a day).
async function cachePut(env, url, body, at, ck, toKv) {
  ck = ck || 'c';
  at = at || Date.now();
  if (at < await purgedAt(env)) return;
  const mem = memCache[ck];
  if (!(mem && mem.at > at)) {
    memCache[ck] = { body, at };
    if (url) {
      try {
        await caches.default.put(new Request(url.origin + CACHE_PATH + '/' + ck), new Response(body, {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + Math.ceil(keepMs() / 1000), 'X-Stored-At': String(at) }
        }));
      } catch (e) { /* see cacheGet */ }
    }
  }
  if (toKv) await kvPut(env, ck, body, at);
}

async function kvGet(env, ck) {
  if (!env || !env.DATA_KV) return null;
  try {
    const v = await env.DATA_KV.get('data:' + ck, { type: 'json', cacheTtl: 60 });
    return v && typeof v.body === 'string' && Number(v.at) > 0 ? { body: v.body, at: Number(v.at) } : null;
  } catch (e) { return null; }
}
// Never replaces a copy in KV whose read started later (as far as this server can see it).
async function kvPut(env, ck, body, at) {
  if (!env || !env.DATA_KV) return;
  const cur = await kvGet(env, ck);
  if (cur && cur.at > at) return;
  try { await env.DATA_KV.put('data:' + ck, JSON.stringify({ body, at }), { expirationTtl: 86400 }); } catch (e) { /* the next run tries again */ }
}

function dataResponse(body, cacheState) {
  return new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Cache': cacheState } });
}

// ---- Signed-in pages: the account menu in the header ----------------------------------------
// #who is the label of the account button (the Discord username); #signout is the last item of its menu
// (a GET form, so signing out needs no script). The page builds "Signed in with Discord as <user>" from #who.
function withUser(res, user) {
  const type = res.headers.get('Content-Type') || '';
  let out = res;
  if (type.includes('text/html')) {
    out = new HTMLRewriter().on('#who', {
      element(el) {
        el.setInnerContent(esc(user.u), { html: true });
      }
    }).on('#signout', {
      element(el) {
        el.setInnerContent('<form action="/auth/logout" method="get"><button type="submit">Sign out</button></form>', { html: true });
      }
    }).transform(res);
  }
  out = new Response(out.body, out);
  out.headers.set('Cache-Control', 'private, no-store');
  out.headers.delete('ETag');
  return out;
}

// Pages carry the signed-in username, so never answer 304 from a shared ETag.
function stripConditional(request) {
  const h = new Headers(request.headers);
  h.delete('If-None-Match');
  h.delete('If-Modified-Since');
  return new Request(request, { headers: h });
}

// ---- Sign-in / denied pages (same charcoal + amber + Inter family as the app; see DESIGN.md) ----
const UNOFFICIAL = 'Unofficial';
function shell(title, inner, cls) {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="robots" content="noindex"><title>' + esc(title + ' · ' + APP.title) + '</title><style>' +
    '@font-face{font-family:Inter;font-style:normal;font-weight:100 900;font-display:swap;src:url(/fonts/inter-latin-ext.woff2) format("woff2");unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C4,U+2113,U+2C60-2C7F,U+A720-A7FF}' +
    '@font-face{font-family:Inter;font-style:normal;font-weight:100 900;font-display:swap;src:url(/fonts/inter-latin.woff2) format("woff2");unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}' +
    ':root{color-scheme:dark}*{box-sizing:border-box}' +
    'body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;padding:24px 16px;background:#1a1d23;color:#e8eaed;font:15px/1.5 Inter,system-ui,-apple-system,"Segoe UI",Arial,sans-serif;-webkit-font-smoothing:antialiased}' +
    '.card{width:100%;max-width:420px;background:#22262e;border:1px solid #363c47;border-radius:14px;padding:28px 24px;text-align:center}' +
    '.logo{height:72px;width:auto;margin:0 auto 10px;display:block}' +
    'h1{font-size:19px;font-weight:700;margin:0 0 4px;color:#e8eaed;letter-spacing:-.01em}h2{font-size:15px;margin:0 0 14px;color:#9aa0a9;font-weight:500}' +
    'p{margin:0 0 14px;color:#c3c8d0}.msg{background:#40232a;color:#ff948c;border-radius:10px;padding:8px 12px;font-size:13.5px}' +
    '.btn{display:inline-block;background:linear-gradient(135deg,#f5c34a 0%,#e8a623 55%,#c48b1a 100%);color:#1a1d23;text-decoration:none;font-weight:700;border-radius:10px;padding:10px 20px;margin:4px 0 14px;box-shadow:0 2px 8px rgba(0,0,0,.3)}' +
    '.btn:hover{filter:brightness(1.07)}.btn:focus-visible,a:focus-visible{outline:2px solid #e8a623;outline-offset:2px}' +
    '#signin,#signin:hover{background:#5865F2;color:#fff}#signin:focus-visible{outline-color:#fff}' +
    'button.btn{border:0;font:inherit;font-weight:700;cursor:pointer}.btn[disabled]{opacity:.5;cursor:not-allowed;filter:none}.cf-turnstile{min-height:65px;margin:6px 0 10px;display:flex;justify-content:center}' +
    'a{color:#e8a623}.btn,.btn:hover{color:#1a1d23}.small{font-size:12.5px;color:#9aa0a9}footer{font-size:12.5px;color:#9aa0a9;text-align:center}footer b{color:#e8eaed}' +
    '.doc{max-width:640px;text-align:left}.doc h1,.doc h2{text-align:center}.doc h3{font-size:15px;margin:18px 0 6px;color:#e8eaed}.doc ul{margin:0 0 14px;padding-left:20px;color:#c3c8d0}.doc li{margin-bottom:6px}' +
    '</style></head><body><main class="card' + (cls ? ' ' + cls : '') + '"><img class="logo" src="/rsc-logo.png" alt=""><h1>' + esc(APP.title) + '</h1>' + inner +
    '</main><footer>' + esc(UNOFFICIAL) + ' · <a href="/privacy">Privacy Notice</a> · Bugs? DM <b>w.ntr</b></footer></body></html>';
}
function signInButton(next, label) {
  const text = label || 'Sign in with Discord';
  // the script adds the #hash (e.g. a Lineups share link) so it survives the sign-in round trip
  if (TS_KEY) {
    return '<form method="post" action="/auth/login"><input type="hidden" name="next" id="signnext" value="' + esc(next) + '">' +
      '<div class="cf-turnstile" data-sitekey="' + esc(TS_KEY) + '" data-theme="dark" data-callback="tsOk" data-expired-callback="tsOff" data-error-callback="tsOff"></div>' +
      '<button class="btn" id="signin" type="submit" disabled>' + esc(text) + '</button></form>' +
      '<script src="' + TS_HOST + '/turnstile/v0/api.js" async defer></script>' +
      '<script>var sb=document.getElementById("signin");window.tsOk=function(){sb.disabled=false;};window.tsOff=function(){sb.disabled=true;};window.addEventListener("pageshow",function(e){if(e.persisted&&window.turnstile){sb.disabled=true;window.turnstile.reset();}});try{if(location.pathname.indexOf("/auth/")!==0)document.getElementById("signnext").value=location.pathname+location.search+location.hash;}catch(e){}</script>';
  }
  // the script adds the #hash (e.g. a Lineups share link) so it survives the sign-in round trip
  return '<a class="btn" id="signin" href="/auth/login?next=' + esc(encodeURIComponent(next)) + '">' + esc(text) + '</a>' +
    '<script>try{var a=document.getElementById("signin");if(location.pathname.indexOf("/auth/")!==0)a.href="/auth/login?next="+encodeURIComponent(location.pathname+location.search+location.hash);}catch(e){}</script>';
}
function demoLink() {
  return '<p class="small">Just looking? <a href="/demo/">Try the demo</a> with sample data, no sign-in needed.</p>';
}
function signInPage(next, msg) {
  return shell('Sign in', '<h2>Sign in to continue</h2>' + (msg ? '<p class="msg">' + esc(msg) + '</p>' : '') +
    '<p>' + esc(APP.who) + '</p>' + signInButton(next) +
    demoLink());
}
function deniedPage(name, msg, notInServer) {
  const join = notInServer ? '<p>Join the RSC Discord server at <a href="' + JOIN_URL + '">discord.gg/rsc</a>, then sign in again.</p>' : '';
  return shell('No access', '<h2>Signed in as ' + esc(name) + '</h2><p class="msg">' + esc(msg) + '</p>' + join + demoLink() +
    '<p class="small">Wrong account? Log out of Discord in this browser, then <a href="/auth/login">sign in again</a>.</p>');
}
// Keep this page true: change it in the same commit as anything that collects, stores or shares data.
function privacyPage() {
  return shell('What this collects', '<h2>What this collects</h2>' +
    '<h3>When you sign in</h3>' +
    '<ul><li>Discord tells this site your Discord ID, username and roles in the RSC server. It also sends basic profile and server details, such as your nickname and avatar, which are not used or kept.</li>' +
    '<li>Your Discord ID, username and role IDs are kept in a sign-in cookie in your browser for ' + (APP.sessionDays * 24) + ' hours.</li>' +
    '<li>The site never sees your password, does not keep your Discord access token, and cannot post to Discord.</li>' +
    (TS_KEY ? '<li>Before the Discord step, the sign-in page runs Cloudflare Turnstile, a short automatic check that your browser is not a bot. Cloudflare sees basic browser signals and your IP address for this; this site only learns whether the check passed.</li>' : '') + '</ul>' +
    '<h3>What is saved</h3>' +
    '<ul><li>Nothing about regular users is saved on the server.</li>' +
    '<li>If an Admin changes the sheets or switches the season off, their username and the time are saved.</li></ul>' +
    '<h3>League data</h3>' +
    '<p>The site reads the contracts and Tier Maker sheets automatically: player names, teams, tiers, status and MMR. Copies are kept for up to a day so pages load quickly. Tier Maker data is shown to management roles only. It does not read rscna.com.</p>' +
    '<h3>In your browser</h3>' +
    '<p>A copy of the league data, your lineups and tryouts, and your theme. Signing out removes the league data; Start over clears your lineups and tryouts. A link made with Copy link contains the player names and results you entered.</p>' +
    '<h3>Where it goes</h3>' +
    '<p>The site runs on Cloudflare and Google (Sheets and Apps Script), which may keep their own standard request logs. There are no ads, analytics or trackers, and nothing is sold.</p>' +
    '<h3>Source code</h3>' +
    '<p>The code is public <a href="https://github.com/thdl-a/rsc-lineups" target="_blank" rel="noopener noreferrer">on GitHub</a>, so anyone can read how this works.</p>' +
    '<h3>Questions</h3>' +
    '<p>To ask what is stored about you, or to have it removed, DM <b>w.ntr</b> on Discord.</p>' +
    '<p class="small"><a href="/">Back to the site</a></p>', 'doc');
}
function messagePage(title, innerHtml) {
  return shell(title, '<h2>' + esc(title) + '</h2>' + innerHtml);
}

// ---- Small helpers -------------------------------------------------------------
function html(body, status, cookies) {
  const h = new Headers({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  (cookies || []).forEach((c) => h.append('Set-Cookie', c));
  if (typeof body === 'string' && body.includes(TS_HOST + '/turnstile')) h.set('X-Turnstile', '1');
  return new Response(body, { status, headers: h });
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}
function redirect(location, cookies) {
  const h = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  (cookies || []).forEach((c) => h.append('Set-Cookie', c));
  return new Response(null, { status: 302, headers: h });
}
function cookie(name, value, maxAge) {
  return name + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + maxAge;
}
function readCookies(request) {
  const out = {};
  (request.headers.get('Cookie') || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  });
  return out;
}
function randomHex(n) {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function safeEqual(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function b64url(bytes) {
  let s = '';
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
