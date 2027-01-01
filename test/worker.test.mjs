// Tests for worker.js with Discord, Apps Script and the static assets mocked.
//   node --test test/
// The same file runs in both repos; it reads APP settings from worker.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';

const SRC = readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
const REQUIRE_ROLE = /requireRole:\s*true/.test(SRC);
const ALLOW_POST = /allowPost:\s*true/.test(SRC);
const PASS_SRC = /passParams:[^\n]*'src'/.test(SRC);
const IDENTITY = /identity:\s*true/.test(SRC);
const TM_ROLES = /tmRoles:\s*true/.test(SRC);
const SESSION_DAYS = Number(/sessionDays:\s*(\d+)/.exec(SRC)[1]);
const DENIED_ROLE = /deniedNoRole:\s*'([^']*)'/.exec(SRC)[1];   // the message this app shows to members without the role
const FRESH_S = Number(/dataCacheSeconds:\s*(\d+)/.exec(SRC)[1]);   // /api/data: how long the shared copy counts as fresh
const STALE_S = Number(/staleSeconds:\s*(\d+)/.exec(SRC)[1]);       // then: wait a little for a fresh one, else the older copy (0 = off)
const CRON_WARM = /cronWarm:\s*true/.test(SRC);
const PRESENCE = /presence:\s*true/.test(SRC);
const TM_ROLE_ONLY = /tmRoleOnly:\s*true/.test(SRC);     // no Tier Maker passcode: members without a role get 403
const ADMIN_SHEETS = /adminSheets:\s*true/.test(SRC);     // the Admin-only Sheets tab (/api/sheets)
const WARM_DATA = /warmData:\s*true/.test(SRC);           // cron stores both sheets in KV
const ADMIN_ID = (/adminRoleId:\s*'([^']*)'/.exec(SRC) || [])[1] || '';

// ---- Workers runtime stubs -------------------------------------------------------
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
// Minimal HTMLRewriter: fills empty <span id="..."></span> elements (selector '#id') and sets attributes on every
// <script> (selector 'script') the way the real one would.
globalThis.HTMLRewriter = class {
  constructor() { this.handlers = []; }
  on(selector, handler) { this.handlers.push([selector, handler]); return this; }
  transform(res) {
    const hs = this.handlers;
    const stream = new ReadableStream({
      async start(c) {
        let t = await res.text();
        for (const [sel, h] of hs) {
          if (sel === 'script') {   // the nonce goes on every <script> tag
            h.element({ setAttribute: (k, v) => { t = t.replace(/<script(?=[\s>])/g, () => '<script ' + k + '="' + v + '"'); } });
            continue;
          }
          const id = sel.slice(1);   // '#who' -> who
          const attrs = [];
          h.element({
            setAttribute: (k, v) => { attrs.push(' ' + k + '="' + v + '"'); },
            setInnerContent: (v) => { t = t.replace('<span id="' + id + '"></span>', () => '<span id="' + id + '"' + attrs.join('') + '>' + v + '</span>'); }
          });
        }
        c.enqueue(new TextEncoder().encode(t)); c.close();
      }
    });
    return new Response(stream, { status: res.status, headers: res.headers });
  }
};
const RealResponse = Response;

const mod = await import('../worker.js?' + Date.now());
const worker = mod.default;

const ORIGIN = 'https://app.example';
const env = {
  DISCORD_CLIENT_ID: 'cid', DISCORD_CLIENT_SECRET: 'csecret', SESSION_SECRET: 'x'.repeat(64),
  GAS_SECRET: 'gas-key', GAS_URL: 'https://gas.example/exec', SEASON_URL: 'https://season.example/exec', GUILD_ID: 'G1', MGMT_ROLE_IDS: 'R1, R2', TM_ROLE_IDS: 'TM1, TM2', DEV_IDS: '777',
  ASSETS: {
    fetch: async (req) => {
      const p = new URL(req.url || req).pathname;
      if (p === '/rsc-logo.png') return new Response('png', { headers: { 'Content-Type': 'image/png' } });
      if (p === '/') {
        if (req.headers && req.headers.get('If-None-Match')) return new Response(null, { status: 304, headers: { ETag: '"abc"' } });
        return new Response('<html><head><script>var a=1</script></head><button id="acctBtn"><span id="who"></span></button><div id="acctMenu"><span id="signout"></span></div>' + p + '<script>var b=2</script></html>', { headers: { 'Content-Type': 'text/html', ETag: '"abc"', 'Last-Modified': 'Thu, 26 Nov 2026 10:00:00 GMT' } });
      }
      return new Response('asset ' + p, { headers: { 'Content-Type': 'application/octet-stream' } });
    }
  }
};

// ---- fetch mock: Discord + Apps Script --------------------------------------------
let scene = {}; const calls = [];
globalThis.fetch = async (input, init = {}) => {
  const url = String(input.url || input);
  calls.push({ url, init });
  const j = (o, s = 200) => new RealResponse(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });
  if (url.endsWith('/oauth2/token')) return scene.tokenFail ? j({ error: 'invalid_grant' }, 400) : j({ access_token: 'tok' });
  if (url.endsWith('/oauth2/token/revoke')) return j({});
  if (url.endsWith('/users/@me')) return j({ id: scene.userId || '42', username: scene.username || 'tester' });
  if (url.endsWith('/users/@me/guilds/G1/member')) return scene.member ? j(scene.member) : j({ message: 'Unknown Guild', code: 10004 }, 404);
  if (url.startsWith('https://season.example')) return scene.season ? scene.season() : j({ season: 'S28' });
  if (url.startsWith('https://gas.example/exec')) {
    if (scene.gas) return scene.gas(url, init);
    return j({ v: 1, season: 'S28', builtAt: 1 });
  }
  if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') return scene.turnstile ? scene.turnstile(init) : j({ success: false });
  throw new Error('unexpected fetch ' + url);
};

const ctx = () => { const w = []; return { waitUntil: (p) => w.push(p), done: () => Promise.all(w) }; };
async function go(path, opts = {}) {
  const c = ctx();
  const res = await worker.fetch(new Request(ORIGIN + path, opts), env, c);
  await c.done();
  return res;
}
const setCookies = (res) => res.headers.getSetCookie();
const cookieVal = (res, name) => { const c = setCookies(res).find((x) => x.startsWith(name + '=')); return c ? c.split(';')[0].slice(name.length + 1) : null; };

async function signIn(member, { next = '/', username, userId } = {}) {
  scene = { member, username, userId };
  const login = await go('/auth/login?next=' + encodeURIComponent(next));
  const state = new URL(login.headers.get('Location')).searchParams.get('state');
  const stateCookie = cookieVal(login, '__Host-rsc_oauth');
  return go('/auth/callback?code=abc&state=' + state, { headers: { Cookie: '__Host-rsc_oauth=' + stateCookie } });
}
async function session(member = { roles: ['R2'] }, opts) {
  const res = await signIn(member, opts);
  return '__Host-rsc_session=' + cookieVal(res, '__Host-rsc_session');
}

// ---- tests ---------------------------------------------------------------------
test('not signed in: sign-in page, API 401', async () => {
  const r = await go('/');
  assert.equal(r.status, 401);
  const t = await r.text();
  assert.match(t, /Sign in with Discord/);
  assert.match(t, /href="\/demo\/"/);
  const a = await go('/api/data');
  assert.equal(a.status, 401);
  assert.equal((await a.json()).error, 'auth');
});

test('demo and logo are public', async () => {
  const d = await go('/demo');
  assert.equal(d.status, 302);
  assert.equal(d.headers.get('Location'), ORIGIN + '/demo/');
  assert.match(await (await go('/demo/')).text(), /<html>/);
  assert.equal(await (await go('/demo/demo-data.json')).text(), 'asset /demo-data.json');
  assert.equal(await (await go('/rsc-logo.png')).text(), 'png');
  // the sign-in page uses the Inter font before anyone is signed in; any other file under /fonts/ stays behind the sign-in
  assert.equal(await (await go('/fonts/inter-latin.woff2')).text(), 'asset /fonts/inter-latin.woff2');
  assert.equal(await (await go('/fonts/inter-latin-ext.woff2')).text(), 'asset /fonts/inter-latin-ext.woff2');
  assert.notEqual(await (await go('/fonts/other.woff2')).text(), 'asset /fonts/other.woff2');
});

test('/auth/login redirects to Discord with state cookie', async () => {
  const r = await go('/auth/login');
  assert.equal(r.status, 302);
  const u = new URL(r.headers.get('Location'));
  assert.equal(u.origin + u.pathname, 'https://discord.com/oauth2/authorize');
  assert.equal(u.searchParams.get('client_id'), 'cid');
  assert.equal(u.searchParams.get('redirect_uri'), ORIGIN + '/auth/callback');
  assert.equal(u.searchParams.get('scope'), 'identify guilds.members.read');
  const c = setCookies(r)[0];
  assert.match(c, /^__Host-rsc_oauth=[0-9a-f]{32}\./);
  assert.match(c, /HttpOnly; Secure; SameSite=Lax/);
});

test('callback rejects a bad state and a cancelled sign-in', async () => {
  const bad = await go('/auth/callback?code=x&state=nope', { headers: { Cookie: '__Host-rsc_oauth=abc.%2F' } });
  assert.equal(bad.status, 400);
  assert.equal(cookieVal(bad, '__Host-rsc_session'), null);
  const cancel = await go('/auth/callback?error=access_denied');
  assert.equal(cancel.status, 401);
  scene = { member: { roles: ['R1'] }, tokenFail: true };
  const login = await go('/auth/login');
  const state = new URL(login.headers.get('Location')).searchParams.get('state');
  const r = await go('/auth/callback?code=abc&state=' + state, { headers: { Cookie: '__Host-rsc_oauth=' + cookieVal(login, '__Host-rsc_oauth') } });
  assert.equal(r.status, 502);
});

test('matrix: logged in, not in the RSC server -> denied', async () => {
  const r = await signIn(null);
  assert.equal(r.status, 403);
  const t = await r.text();
  assert.match(t, /Signed in as tester/);
  assert.match(t, /Join the RSC Discord server at <a href="https:\/\/discord\.gg\/rsc">discord\.gg\/rsc<\/a>/);
  assert.equal(cookieVal(r, '__Host-rsc_session'), '');
});

test('matrix: in server, no Management role', async () => {
  const r = await signIn({ roles: ['R9'] });
  if (REQUIRE_ROLE) {
    assert.equal(r.status, 403);
    const t = await r.text();
    assert.ok(t.includes(DENIED_ROLE), 'shows the own "no role" message');
    assert.doesNotMatch(t, /discord\.gg\/rsc/);   // in the server: no join prompt
  } else {
    assert.equal(r.status, 302);
    assert.ok(cookieVal(r, '__Host-rsc_session'));
  }
});

test('matrix: in server with any one of the Management roles', async () => {
  for (const role of ['R1', 'R2']) {
    const r = await signIn({ roles: ['R9', role] });
    assert.equal(r.status, 302, role);
    assert.equal(r.headers.get('Location'), '/');
    const c = setCookies(r).find((x) => x.startsWith('__Host-rsc_session='));
    assert.match(c, new RegExp('Max-Age=' + SESSION_DAYS * 86400));   // this apps own sessionDays
  }
});

test('callback returns to the page (and #hash) the visitor started on, never off-site', async () => {
  const r = await signIn({ roles: ['R1'] }, { next: '/?x=1#c=L_abc' });
  assert.equal(r.headers.get('Location'), '/?x=1#c=L_abc');
  for (const evil of ['//evil.example/', 'https://evil.example/', '/\\evil.example', '/auth/logout',
    '/\t/evil.example/', '/\n/evil.example/', '/\r/evil.example/', '/ /evil.example/', '/\\/evil.example/',
    '/x/\\evil.example', '/x/../auth/logout', '/%2e%2e/auth/logout']) {
    const e = await signIn({ roles: ['R1'] }, { next: evil });
    assert.equal(e.status, 302, JSON.stringify(evil));
    assert.equal(e.headers.get('Location'), '/', JSON.stringify(evil));
  }
  // what a browser would do with the Location: it must always stay on this site
  for (const ok of ['/', '/demo/', '/?tab=tb', '/#c=T_Elite', '/a%20b']) {
    const r2 = await signIn({ roles: ['R1'] }, { next: ok });
    assert.equal(new URL(r2.headers.get('Location'), 'https://site.example').origin, 'https://site.example', ok);
  }
});

test('signed in: the account button shows the username (escaped) and its menu has Sign out, never 304', async () => {
  const c = await session({ roles: ['R1'] }, { username: 'a<b>' });
  const r = await go('/', { headers: { Cookie: c, 'If-None-Match': '"abc"' } });
  assert.equal(r.status, 200);
  const t = await r.text();
  assert.match(t, /<button id="acctBtn"><span id="who">a&lt;b&gt;<\/span><\/button>/);
  assert.match(t, /<div id="acctMenu"><span id="signout"><form action="\/auth\/logout" method="get"><button type="submit">Sign out<\/button><\/form><\/span><\/div>/);
  assert.doesNotMatch(t, /Log out/);
  assert.equal(r.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(r.headers.get('ETag'), null);
});

test('tampered or expired session is refused', async () => {
  const c = await session({ roles: ['R1'] });
  const [body, sig] = c.split('=')[1].split('.');
  const p = JSON.parse(Buffer.from(body, 'base64url').toString());
  const forged = Buffer.from(JSON.stringify({ ...p, u: 'someone-else' })).toString('base64url');
  assert.equal((await go('/', { headers: { Cookie: '__Host-rsc_session=' + forged + '.' + sig } })).status, 401);
  // expired: sign a past expiry with the real secret
  const crypto = globalThis.crypto.subtle;
  const key = await crypto.importKey('raw', new TextEncoder().encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const old = Buffer.from(JSON.stringify({ ...p, exp: Date.now() - 1000 })).toString('base64url');
  const oldSig = Buffer.from(await crypto.sign('HMAC', key, new TextEncoder().encode(old))).toString('base64url');
  assert.equal((await go('/', { headers: { Cookie: '__Host-rsc_session=' + old + '.' + oldSig } })).status, 401);
  // a fresh one signed the same way works (checks the test's signing matches the Worker's)
  const ok = Buffer.from(JSON.stringify({ ...p, exp: Date.now() + 60000 })).toString('base64url');
  const okSig = Buffer.from(await crypto.sign('HMAC', key, new TextEncoder().encode(ok))).toString('base64url');
  assert.equal((await go('/', { headers: { Cookie: '__Host-rsc_session=' + ok + '.' + okSig } })).status, 200);
});

test('logout clears the session', async () => {
  const r = await go('/auth/logout');
  assert.equal(r.status, 302);
  assert.match(setCookies(r)[0], /^__Host-rsc_session=; .*Max-Age=0/);
});

test('/api/data adds the key, shares one copy, Refresh bypasses the cache', async () => {
  const c = await session({ roles: ['R1'] });
  scene = {};
  const n = () => calls.filter((x) => x.url.startsWith('https://gas.example')).length;
  const before = n();
  const a = await go('/api/data?force=1', { headers: { Cookie: c } }); // fills the cache
  assert.equal(a.headers.get('X-Cache'), 'MISS');
  const sent = new URL(calls.filter((x) => x.url.startsWith('https://gas.example')).pop().url);
  assert.equal(sent.searchParams.get('action'), 'data');
  assert.equal(sent.searchParams.get('key'), 'gas-key');
  assert.equal(sent.searchParams.get('force'), '1');
  assert.equal((await a.json()).season, 'S28');
  const b = await go('/api/data', { headers: { Cookie: c } });
  assert.equal(b.headers.get('X-Cache'), 'HIT');
  assert.equal(n(), before + 1);
  const f = await go('/api/data?force=1', { headers: { Cookie: c } });
  assert.equal(f.headers.get('X-Cache'), 'MISS');
  assert.equal(n(), before + 2);
  // the visitor cannot smuggle a different key or action
  await go('/api/data?force=1&key=evil&action=other', { headers: { Cookie: c } });
  const s2 = new URL(calls.filter((x) => x.url.startsWith('https://gas.example')).pop().url);
  assert.equal(s2.searchParams.get('key'), 'gas-key');
  assert.equal(s2.searchParams.get('action'), 'data');
});

test('/api/data reports a key mismatch or a non-JSON reply as 502', async () => {
  const c = await session({ roles: ['R1'] });
  scene = { gas: () => new RealResponse(JSON.stringify({ error: 'unauthorized' })) };
  const r = await go('/api/data?force=1', { headers: { Cookie: c } });
  assert.equal(r.status, 502);
  assert.match((await r.json()).message, /GAS_SECRET/);
  scene = { gas: () => new RealResponse('<html>Google error</html>', { status: 500 }) };
  const h = await go('/api/data?force=1', { headers: { Cookie: c } });
  assert.equal(h.status, 502);
});

test('Tier Maker requests are forwarded but never shared through the cache', { skip: !PASS_SRC || TM_ROLE_ONLY }, async () => {
  const c = await session({ roles: ['R1'] });
  scene = {};
  const n = () => calls.filter((x) => x.url.startsWith('https://gas.example')).length;
  const before = n();
  await go('/api/data?src=tm&tmkey=pass', { headers: { Cookie: c } });
  const r = await go('/api/data?src=tm&tmkey=pass', { headers: { Cookie: c } });
  assert.equal(r.headers.get('X-Cache'), 'MISS');
  assert.equal(n(), before + 2);
  const sent = new URL(calls.filter((x) => x.url.startsWith('https://gas.example')).pop().url);
  assert.equal(sent.searchParams.get('src'), 'tm');
  assert.equal(sent.searchParams.get('tmkey'), 'pass');
  assert.equal(sent.searchParams.get('key'), 'gas-key');
});

test('/api/post: origin check, key in query, Discord username as postedBy', { skip: !ALLOW_POST }, async () => {
  const c = await session({ roles: ['R1'] }, { username: 'poster' });
  const body = JSON.stringify({ action: 'add', gm: 'X', key: 'client-tried', postedBy: 'spoof' });
  const cross = await go('/api/post', { method: 'POST', body, headers: { Cookie: c, Origin: 'https://evil.example' } });
  assert.equal(cross.status, 403);
  let seen;
  scene = { gas: (url, init) => { seen = { url, init }; return new RealResponse(JSON.stringify({ postError: 'Unknown GM: X' })); } };
  const r = await go('/api/post', { method: 'POST', body, headers: { Cookie: c, Origin: ORIGIN } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).postError, 'Unknown GM: X');
  assert.equal(new URL(seen.url).searchParams.get('key'), 'gas-key');
  const sent = JSON.parse(seen.init.body);
  assert.equal(sent.postedBy, 'poster');
  assert.equal(sent.key, undefined);
  assert.equal(sent.action, 'add');
  const anon = await go('/api/post', { method: 'POST', body, headers: { Origin: ORIGIN } });
  assert.equal(anon.status, 401);
});

test('/api/post is off when the app only reads', { skip: ALLOW_POST }, async () => {
  const c = await session({ roles: ['R1'] });
  const r = await go('/api/post', { method: 'POST', body: '{}', headers: { Cookie: c, Origin: ORIGIN } });
  assert.equal(r.status, 404);
});

test('missing secrets: sign-in says it is not set up', async () => {
  const c = ctx();
  const r = await worker.fetch(new Request(ORIGIN + '/auth/login'), { ...env, DISCORD_CLIENT_SECRET: '' }, c);
  assert.equal(r.status, 503);
});

test('/api/season: needs sign-in, is cached for visitors, and fails soft', async () => {
  assert.equal((await go('/api/season')).status, 401);
  const c = await session({ roles: ['R1'] });
  const n = () => calls.filter((x) => x.url.startsWith('https://season.example')).length;
  scene = {};
  const before = n();
  const a = await go('/api/season', { headers: { Cookie: c } });
  assert.equal((await a.json()).season, 'S28');
  const b = await go('/api/season', { headers: { Cookie: c } });
  assert.equal(b.headers.get('X-Cache'), 'HIT');
  assert.equal(n(), before + 1);                       // many visitors, one call to Apps Script
  assert.match(calls.filter((x) => x.url.startsWith('https://season.example')).pop().url, /[?]action=season$/);
});

// ---- who may post (Draft Board: roles kept in the session, /api/me) ---------------------
const sessionBody = (cookie) => JSON.parse(Buffer.from(cookie.split('=')[1].split('.')[0], 'base64url').toString());

test('identity: the session keeps the Discord id and role ids', { skip: !IDENTITY }, async () => {
  const c = await session({ roles: ['R1', 'R9', 'R10'] }, { username: 'gm1' });
  const b = sessionBody(c);
  assert.equal(b.id, '42');
  assert.deepEqual(b.r, ['R1', 'R9', 'R10']);
  assert.ok(c.length < 1500);
});

test('identity: a session from before roles were kept must sign in again', { skip: !IDENTITY }, async () => {
  const body = Buffer.from(JSON.stringify({ id: '42', u: 'old', exp: Date.now() + 60000 })).toString('base64url');
  const sig = createHmac('sha256', env.SESSION_SECRET).update(body).digest('base64url');
  const old = '__Host-rsc_session=' + body + '.' + sig;
  assert.equal((await go('/', { headers: { Cookie: old } })).status, 401);
  assert.equal((await go('/api/me', { headers: { Cookie: old } })).status, 401);
});

test('/api/me: asks Apps Script who the person may post for, with the id and roles from the session', { skip: !IDENTITY }, async () => {
  const c = await session({ roles: ['R1', 'ROLE_ART'] }, { username: 'agm1' });
  let seen;
  scene = { gas: (url, init) => { seen = { url, init }; return new RealResponse(JSON.stringify({ who: { canPost: true, gm: 'Alpha', franchise: 'Art Club', how: 'agm', why: '' } })); } };
  const r = await go('/api/me', { headers: { Cookie: c } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).who.gm, 'Alpha');
  assert.equal(r.headers.get('Cache-Control'), 'no-store');
  assert.equal(seen.init.method, 'POST');
  assert.equal(new URL(seen.url).searchParams.get('key'), 'gas-key');
  assert.deepEqual(JSON.parse(seen.init.body), { action: 'who', discordId: '42', roles: ['R1', 'ROLE_ART'] });
  assert.equal((await go('/api/me')).status, 401);
  scene = { gas: () => new RealResponse(JSON.stringify({ error: 'unauthorized' })) };
  assert.equal((await go('/api/me', { headers: { Cookie: c } })).status, 502);
});

test('/api/post: the Discord id and roles come from the session, never from the browser', { skip: !(IDENTITY && ALLOW_POST) }, async () => {
  const c = await session({ roles: ['R1', 'ROLE_ART'] }, { username: 'poster' });
  let seen;
  scene = { gas: (url, init) => { seen = JSON.parse(init.body); return new RealResponse(JSON.stringify({ postError: 'x' })); } };
  await go('/api/post', { method: 'POST', body: JSON.stringify({ action: 'paste', gm: 'Bravo', discordId: '999', roles: ['AGM'], postedBy: 'spoof' }), headers: { Cookie: c, Origin: ORIGIN } });
  assert.equal(seen.discordId, '42');
  assert.deepEqual(seen.roles, ['R1', 'ROLE_ART']);
  assert.equal(seen.postedBy, 'poster');
});

test('/api/me does not exist for the app that does not use it', { skip: IDENTITY }, async () => {
  const c = await session({ roles: ['R1'] });
  assert.equal((await go('/api/me', { headers: { Cookie: c } })).status, 404);
});

// ---- maintenance mode ------------------------------------------------------------------------
const MAINT = /maintenance:\s*true/.test(SRC);
const ADMIN_ROLE = (/adminRoleId:\s*'(\d+)'/.exec(SRC) || [])[1];
// A fresh copy of the Worker has an empty flag memory, so each test starts from "not read yet".
async function freshWorker() { return (await import('../worker.js?m' + Math.random())).default; }
async function goWith(w, path, opts = {}) {
  const c = ctx(); const res = await w.fetch(new Request(ORIGIN + path, opts), env, c); await c.done(); return res;
}
const maintCalls = () => calls.filter((c) => /"action":"maint"/.test(String(c.init && c.init.body)));
const flag = (on) => ({ gas: (url, init) => new RealResponse(JSON.stringify(/"action":"maint"/.test(String(init && init.body)) ? { maintenance: on } : { tiers: [], posts: [], v: 1 })) });

test('maintenance on: everyone except Admins gets "back soon" (page 503, API 503); Admins get in; sign-in still works', { skip: !MAINT }, async () => {
  const gm = await session({ roles: ['R2'] }, { username: 'gm' });
  const admin = await session({ roles: ['R1', ADMIN_ROLE] }, { username: 'boss' });
  const w = await freshWorker();
  scene = flag(true);
  const page = await goWith(w, '/', { headers: { Cookie: gm } });
  assert.equal(page.status, 503);
  assert.match(await page.text(), /down for a short update/);
  const api = await goWith(w, '/api/data', { headers: { Cookie: gm } });
  assert.equal(api.status, 503);
  const o = await api.json(); assert.equal(o.error, 'maintenance'); assert.match(o.message, /short update/);
  assert.equal((await goWith(w, '/api/post', { method: 'POST', body: '{}', headers: { Cookie: gm, Origin: ORIGIN } })).status, 503);
  assert.equal((await goWith(w, '/api/me', { headers: { Cookie: gm } })).status, 503);
  assert.equal((await goWith(w, '/', { headers: { Cookie: admin } })).status, 200);
  assert.equal((await goWith(w, '/api/data', { headers: { Cookie: admin } })).status, 200);
  assert.equal((await goWith(w, '/api/me', { headers: { Cookie: admin } })).status, 200);
  assert.equal((await goWith(w, '/')).status, 401);                                   // signed out: the sign-in page
  assert.equal((await goWith(w, '/auth/login')).status, 302);                          // and signing in works
  assert.equal((await goWith(w, '/demo/')).status, 200);
});

test('maintenance off, or the flag cannot be read: the site stays up', { skip: !MAINT }, async () => {
  const gm = await session({ roles: ['R2'] }, { username: 'gm' });
  let w = await freshWorker(); scene = flag(false);
  assert.equal((await goWith(w, '/', { headers: { Cookie: gm } })).status, 200);
  w = await freshWorker(); scene = { gas: () => { throw new Error('Apps Script is down'); } };
  assert.equal((await goWith(w, '/', { headers: { Cookie: gm } })).status, 200);
  w = await freshWorker(); scene = { gas: () => new RealResponse('<html>not json</html>') };
  assert.equal((await goWith(w, '/', { headers: { Cookie: gm } })).status, 200);
  w = await freshWorker(); scene = { gas: () => new RealResponse(JSON.stringify({ error: 'unauthorized' })) };
  assert.equal((await goWith(w, '/', { headers: { Cookie: gm } })).status, 200);
});

test('maintenance: the flag is read with the key, and remembered for a few seconds', { skip: !MAINT }, async () => {
  const gm = await session({ roles: ['R2'] }, { username: 'gm' });
  const w = await freshWorker(); scene = flag(false);
  calls.length = 0;
  for (let i = 0; i < 4; i++) await goWith(w, '/', { headers: { Cookie: gm } });
  assert.equal(maintCalls().length, 1);
  assert.equal(new URL(maintCalls()[0].url).searchParams.get('key'), 'gas-key');
});

test('maintenance: an app without it never asks Apps Script about it', { skip: MAINT }, async () => {
  const c = await session({ roles: ['R1'] });
  scene = flag(true);
  calls.length = 0;
  assert.equal((await go('/', { headers: { Cookie: c } })).status, 200);
  assert.equal(maintCalls().length, 0);
});

// ---- only real board data is shared through the cache ----------------------------------------
test('an Admin reply (AGM list, backups) is passed on but never cached as board data', { skip: !(ALLOW_POST && IDENTITY) }, async () => {
  const c = await session({ roles: ['R1'] }, { username: 'a' });
  const w = await freshWorker();
  scene = { gas: () => new RealResponse(JSON.stringify({ agms: [{ id: '1' }] })) };
  const post = await goWith(w, '/api/post', { method: 'POST', body: JSON.stringify({ action: 'agmlist' }), headers: { Cookie: c, Origin: ORIGIN } });
  assert.deepEqual((await post.json()).agms, [{ id: '1' }]);
  scene = { gas: () => new RealResponse(JSON.stringify({ tiers: [], posts: [], v: 1 })) };
  calls.length = 0;
  const data = await (await goWith(w, '/api/data', { headers: { Cookie: c } })).json();
  assert.ok(Array.isArray(data.tiers), 'the board data, not the AGM list');
  assert.equal(calls.filter((x) => x.url.startsWith('https://gas.example')).length >= 1, true);
});
test('a Trade Board save reply (the fresh board) is still shared through the cache', { skip: !(ALLOW_POST && IDENTITY) }, async () => {
  const c = await session({ roles: ['R1'] }, { username: 'a' });
  const w = await freshWorker();
  scene = { gas: () => new RealResponse(JSON.stringify({ tiers: [], posts: [['fresh']], v: 1 })) };
  await goWith(w, '/api/post', { method: 'POST', body: JSON.stringify({ action: 'add' }), headers: { Cookie: c, Origin: ORIGIN } });
  scene = { gas: () => { throw new Error('should have been served from the cache'); } };
  const data = await (await goWith(w, '/api/data', { headers: { Cookie: c } })).json();
  assert.deepEqual(data.posts, [['fresh']]);
});

// ---- security review (C4): a cookie issued under a longer session length is refused ----
test('a session cookie that outlives this app\x27s sessionDays (issued before it was shortened) must sign in again', async () => {
  const mk = (exp) => {
    const body = Buffer.from(JSON.stringify({ id: '42', u: 'old', exp, r: ['R1'] })).toString('base64url');
    return '__Host-rsc_session=' + body + '.' + createHmac('sha256', env.SESSION_SECRET).update(body).digest('base64url');
  };
  scene = { gas: (url, init) => new RealResponse(JSON.stringify(/"action":"maint"/.test(String(init && init.body)) ? { maintenance: false } : { tiers: [], v: 1 })) };
  assert.equal((await go('/', { headers: { Cookie: mk(Date.now() + (SESSION_DAYS + 1) * 86400000) } })).status, 401);
  assert.equal((await go('/', { headers: { Cookie: mk(Date.now() + SESSION_DAYS * 86400000 - 3600000) } })).status, 200);
  assert.equal((await go('/', { headers: { Cookie: mk(Date.now() - 1000) } })).status, 401);
});

// ---- Tier Maker by role (Lineups) --------------------------------------------------
const gasCalls = () => calls.filter((x) => x.url.startsWith('https://gas.example/exec')).map((x) => new URL(x.url).searchParams);

test('/api/access does not exist when tmRoles is off', { skip: TM_ROLES }, async () => {
  const c = await session({ roles: ['R2'] });
  assert.equal((await go('/api/access', { headers: { Cookie: c } })).status, 404);
});

test('Tier Maker by role: a member with an allowed role skips the passcode', { skip: !TM_ROLES }, async () => {
  const c = await session({ roles: ['TM2', 'other'] });
  assert.deepEqual(await (await go('/api/access', { headers: { Cookie: c } })).json(), ADMIN_SHEETS ? { tm: true, admin: false } : { tm: true });
  calls.length = 0;
  await go('/api/data?src=tm&force=1', { headers: { Cookie: c } });
  const q = gasCalls().pop();
  assert.equal(q.get('tmrole'), '1');
  assert.equal(q.get('tmkey'), null);
  assert.equal(q.get('key'), 'gas-key');
  assert.equal(q.get('src'), 'tm');
});

test('Tier Maker by role: a wrong passcode sent by a role holder is dropped, not forwarded', { skip: !TM_ROLES }, async () => {
  scene = {};
  const c = await session({ roles: ['TM1'] });
  calls.length = 0;
  await go('/api/data?src=tm&tmkey=wrong&force=1', { headers: { Cookie: c } });
  const q = gasCalls().pop();
  assert.equal(q.get('tmrole'), '1');
  assert.equal(q.get('tmkey'), null);
});

test('Tier Maker by role: a member without the role cannot forge tmrole and still needs the passcode', { skip: !TM_ROLES || TM_ROLE_ONLY }, async () => {
  const c = await session({ roles: ['R1'] });
  assert.deepEqual(await (await go('/api/access', { headers: { Cookie: c } })).json(), { tm: false });
  calls.length = 0;
  await go('/api/data?src=tm&tmrole=1&tmkey=pass', { headers: { Cookie: c } });
  const q = gasCalls().pop();
  assert.equal(q.get('tmrole'), null);
  assert.equal(q.get('tmkey'), 'pass');
});

test('Tier Maker by role: contracts data stays shared and carries no tmrole', { skip: !TM_ROLES }, async () => {
  const c = await session({ roles: ['TM1'] });
  calls.length = 0;
  await go('/api/data?force=1&tmrole=1', { headers: { Cookie: c } });
  const q = gasCalls().pop();
  assert.equal(q.get('tmrole'), null);
  assert.equal(q.get('src'), null);
});

test('Tier Maker by role: a session from before roles were kept must sign in again', { skip: !TM_ROLES }, async () => {
  const body = Buffer.from(JSON.stringify({ id: '42', u: 'old', exp: Date.now() + 3600000 })).toString('base64url');
  const sig = createHmac('sha256', env.SESSION_SECRET).update(body).digest('base64url');
  const r = await go('/api/data', { headers: { Cookie: '__Host-rsc_session=' + body + '.' + sig } });
  assert.equal(r.status, 401);
});

// ---- Developer access (DEV_IDS) ----------------------------------------------------
const roleIdsOf = (res) => JSON.parse(Buffer.from(cookieVal(res, '__Host-rsc_session').split('.')[0], 'base64url').toString()).r;

test('developer id: gets in outside the server, holds the Admin role and the Tier Maker roles', async () => {
  const res = await signIn(null, { userId: '777' });
  assert.equal(res.status, 302);
  const r = roleIdsOf(res);
  if (ADMIN_ROLE) assert.ok(r.includes(ADMIN_ROLE));
  if (TM_ROLES) assert.ok(r.includes('TM1') && r.includes('TM2'));
});

test('developer id: keeps their own server roles too', async () => {
  const r = roleIdsOf(await signIn({ roles: ['R1', 'zz'] }, { userId: '777' }));
  assert.ok(r.includes('R1') && r.includes('zz'));
});

test('anyone else with the same name or a similar id is not a developer', async () => {
  const res = await signIn(null, { userId: '7777', username: 'w.ntr' });
  assert.equal(res.status, 403);
  const other = roleIdsOf(await signIn({ roles: ['R1'] }, { userId: '42' }));
  if (ADMIN_ROLE) assert.ok(!other.includes(ADMIN_ROLE));
  assert.ok(!other.includes('TM1'));
});

// ---- Security headers ----------------------------------------------------------------------------
function policy(r) { return r.headers.get('Content-Security-Policy') || ''; }
function nonceOf(r) { const m = /'nonce-([0-9a-f]{32})'/.exec(policy(r)); return m && m[1]; }
function basics(r, label) {
  assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff', label);
  assert.equal(r.headers.get('Referrer-Policy'), 'same-origin', label);
  assert.equal(r.headers.get('X-Frame-Options'), 'DENY', label);
}

test('security headers: signed-in page has a strict policy and every <script> carries its fresh nonce', async () => {
  const c = await session({ roles: ['R1'] });
  const r = await go('/', { headers: { Cookie: c } });
  assert.equal(r.status, 200);
  basics(r, 'page');
  const p = policy(r), n = nonceOf(r);
  assert.ok(n, 'nonce in the policy');
  for (const d of ["default-src 'self'", "connect-src 'self'", "img-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"]) assert.ok(p.includes(d), d);
  assert.doesNotMatch(p, /script-src[^;]*unsafe-inline/);
  const t = await r.text();
  const tags = t.match(/<script[^>]*>/g);
  assert.equal(tags.length, 2);
  for (const tag of tags) assert.equal(tag, '<script nonce="' + n + '">');
  assert.equal(r.headers.get('ETag'), null);
  assert.equal(r.headers.get('Last-Modified'), null);
  const r2 = await go('/', { headers: { Cookie: c } });
  assert.notEqual(nonceOf(r2), n, 'a new nonce for every response');
});

test('security headers: sign-in page script carries the nonce', async () => {
  const r = await go('/');
  assert.equal(r.status, 401);
  basics(r, 'sign-in');
  const n = nonceOf(r);
  assert.ok(n);
  const t = await r.text();
  assert.match(t, new RegExp('<script nonce="' + n + '">'));
  assert.doesNotMatch(t, /<script>/);
});

test('security headers: demo page is never a 304 (its nonce must match the new policy) and is always fetched fresh', async () => {
  const r = await go('/demo/', { headers: { 'If-None-Match': '"abc"' } });
  assert.equal(r.status, 200);
  basics(r, 'demo');
  const n = nonceOf(r);
  assert.ok(n);
  assert.match(await r.text(), new RegExp('<script nonce="' + n + '">var a=1'));
  assert.equal(r.headers.get('ETag'), null);
  assert.equal(r.headers.get('Cache-Control'), 'no-cache');
});

test('security headers: API replies, redirects and images get the basic headers but no page policy', async () => {
  const c = await session({ roles: ['R1'] });
  scene = { gas: () => new RealResponse(JSON.stringify({ v: 1, tiers: [] })) };
  for (const [path, opts] of [['/api/data', { headers: { Cookie: c } }], ['/auth/login', {}], ['/rsc-logo.png', {}], ['/auth/logout', {}]]) {
    const r = await go(path, opts);
    basics(r, path);
    assert.equal(policy(r), '', path);
  }
});

test('the real pages keep to the policy: no inline event handlers, javascript: links or outside URLs', () => {
  const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /<[a-z][^>]*\son[a-z]+\s*=/i, 'inline event handler');
  assert.doesNotMatch(page, /\son(click|load|error|change|input|submit|mouse\w+|key\w+|focus|blur)\s*=\s*\\?["']/i, 'event handler inside a string');
  assert.doesNotMatch(page, /javascript:/i);
  assert.doesNotMatch(page, /(src|href|action)\s*=\s*\\?["']\s*(https?:)?\/\//i, 'outside URL');
  assert.doesNotMatch(page, /\beval\(|new Function\(/);
  assert.match(page, /<script>/, 'inline scripts get their nonce from the Worker');
});

// ---- Shared copy answered at once, refreshed behind; time limits; cron ---------------------------------
const realNow = Date.now;
const gasRaw = () => calls.filter((x) => x.url.startsWith('https://gas.example'));
const board = (season, extra) => new RealResponse(JSON.stringify(Object.assign({ v: 1, tiers: [], season, builtAt: 1 }, extra || {})));
// The wait for a fresh copy (REFRESH_WAIT_MS) is cut to a few ms here, so a slow Apps Script is quick to test.
const realST = globalThis.setTimeout;
const shortWait = () => { globalThis.setTimeout = (f, ms, ...a) => realST(f, ms === 4000 ? 5 : ms, ...a); };
const normalWait = () => { globalThis.setTimeout = realST; };
// These tests move the clock. It only ever moves forward (an hour per test), so copies and flags remembered by
// earlier tests are always older, as they would be in real life.
let clockT = realNow();
const later = () => (clockT += 3600 * 1000);
// the maintenance flag check (non-Admins, DBA) also goes to Apps Script: answer it apart from the data reads
const data = (fn) => (url, init) => (init && init.method === 'POST' && /"action":"maint"/.test(String(init.body)))
  ? new RealResponse(JSON.stringify({ maintenance: false })) : fn(url, init);

test('/api/data: a fresh copy is a HIT; an older one is read again (a quick Apps Script answer is used at once)', async () => {
  const c = await session({ roles: ['R1'] });
  const base = later();
  let n = 0;
  scene = { gas: data(() => { n++; return board('S' + n); }) };
  try {
    Date.now = () => base;
    let r = await go('/api/data?force=1', { headers: { Cookie: c } });
    assert.equal(r.headers.get('X-Cache'), 'MISS'); assert.equal((await r.json()).season, 'S1');
    Date.now = () => base + FRESH_S * 1000 - 1000;
    r = await go('/api/data', { headers: { Cookie: c } });
    assert.equal(r.headers.get('X-Cache'), 'HIT'); assert.equal((await r.json()).season, 'S1'); assert.equal(n, 1);
    Date.now = () => base + FRESH_S * 1000 + 1000;
    r = await go('/api/data', { headers: { Cookie: c } });
    assert.equal(r.headers.get('X-Cache'), 'MISS'); assert.equal((await r.json()).season, 'S2'); assert.equal(n, 2);
    r = await go('/api/data', { headers: { Cookie: c } });
    assert.equal(r.headers.get('X-Cache'), 'HIT'); assert.equal((await r.json()).season, 'S2'); assert.equal(n, 2);
    const sent = new URL(gasRaw().pop().url);
    assert.equal(sent.searchParams.get('key'), 'gas-key'); assert.equal(sent.searchParams.get('action'), 'data');
    Date.now = () => base + FRESH_S * 1000 + Math.max(STALE_S, FRESH_S) * 1000 + 60000;   // past any kept copy: a normal read
    r = await go('/api/data', { headers: { Cookie: c } });
    assert.equal(r.headers.get('X-Cache'), 'MISS'); assert.equal((await r.json()).season, 'S3');
  } finally { Date.now = realNow; }
});

test('/api/data without staleSeconds: an older copy is never used, the visitor waits for Apps Script', { skip: STALE_S > 0 }, async () => {
  const c = await session({ roles: ['R1'] });
  const base = later();
  let release = null;
  try {
    Date.now = () => base;
    scene = { gas: data(() => board('A')) };
    await go('/api/data?force=1', { headers: { Cookie: c } });
    Date.now = () => base + FRESH_S * 1000 + 1000;
    scene = { gas: data(() => new Promise((res) => { release = () => res(board('B')); })) };
    let done = false;
    const p = go('/api/data', { headers: { Cookie: c } }).then((r) => { done = true; return r; });
    await new Promise((r) => realST(r, 30));
    assert.equal(done, false);                                           // still waiting: no older copy is handed out
    release();
    const r = await p;
    assert.equal(r.headers.get('X-Cache'), 'MISS'); assert.equal((await r.json()).season, 'B');
  } finally { Date.now = realNow; }
});

test('/api/data: nobody waits long for a slow Apps Script, one refresh runs at a time, a failed refresh keeps the older copy', { skip: !STALE_S }, async () => {
  const c = await session({ roles: ['R1'] });
  const base = later();
  let n = 0, release = null;
  shortWait();
  try {
    Date.now = () => base;
    scene = { gas: data(() => board('A')) };
    await go('/api/data?force=1', { headers: { Cookie: c } });
    Date.now = () => base + FRESH_S * 1000 + 1000;
    scene = { gas: data(() => { n++; return new Promise((res) => { release = () => res(board('B')); }); }) };
    const c1 = ctx(), c2 = ctx();
    const r1 = await worker.fetch(new Request(ORIGIN + '/api/data', { headers: { Cookie: c } }), env, c1);
    const r2 = await worker.fetch(new Request(ORIGIN + '/api/data', { headers: { Cookie: c } }), env, c2);
    assert.equal(r1.headers.get('X-Cache'), 'STALE'); assert.equal(r2.headers.get('X-Cache'), 'STALE');
    assert.equal((await r1.json()).season, 'A'); assert.equal((await r2.json()).season, 'A');
    assert.equal(n, 1);                                                  // the second visitor did not start another
    release(); await c1.done(); await c2.done();
    Date.now = () => base + FRESH_S * 1000 + 2000;
    assert.equal((await (await go('/api/data', { headers: { Cookie: c } })).json()).season, 'B');
    // a refresh that fails (Apps Script error, junk or a stale backup copy) is not stored
    for (const bad of [() => new RealResponse(JSON.stringify({ error: 'server', message: 'x' })), () => new RealResponse('<html>oops</html>', { status: 500 }),
                       () => board('OLD', { stale: true })]) {
      Date.now = () => base + FRESH_S * 1000 * 3 + 5000;
      scene = { gas: data(bad) };
      const r = await go('/api/data', { headers: { Cookie: c } });
      assert.equal(r.headers.get('X-Cache'), 'STALE'); assert.equal((await r.json()).season, 'B');
    }
    // older than staleSeconds: not used any more, a normal read
    Date.now = () => base + FRESH_S * 1000 * 3 + STALE_S * 1000 + 10000;
    scene = { gas: data(() => board('C')) };
    const r = await go('/api/data', { headers: { Cookie: c } });
    assert.equal(r.headers.get('X-Cache'), 'MISS'); assert.equal((await r.json()).season, 'C');
  } finally { Date.now = realNow; normalWait(); }
});

test('/api/data: a slower refresh never replaces a copy stored after it started (e.g. right after a save)', { skip: !ALLOW_POST || !STALE_S }, async () => {
  const c = await session({ roles: ['R1'] });
  const base = later();
  let release = null;
  shortWait();
  try {
    Date.now = () => base;
    scene = { gas: data(() => board('before')) };
    await go('/api/data?force=1', { headers: { Cookie: c } });
    Date.now = () => base + FRESH_S * 1000 + 1000;
    scene = { gas: data((url, init) => (init && init.method === 'POST') ? board('saved') : new Promise((res) => { release = () => res(board('slow')); })) };
    const cs = ctx();
    const stale = await worker.fetch(new Request(ORIGIN + '/api/data', { headers: { Cookie: c } }), env, cs);
    assert.equal(stale.headers.get('X-Cache'), 'STALE');
    Date.now = () => base + FRESH_S * 1000 + 2000;
    const p = await go('/api/post', { method: 'POST', headers: { Cookie: c, Origin: ORIGIN }, body: JSON.stringify({ action: 'add' }) });
    assert.equal((await p.json()).season, 'saved');
    release(); await cs.done();
    Date.now = () => base + FRESH_S * 1000 + 3000;
    assert.equal((await (await go('/api/data', { headers: { Cookie: c } })).json()).season, 'saved');
  } finally { Date.now = realNow; normalWait(); }
});

test('time limits: reads give up (502, clear message) instead of hanging; saves are never cut off', async () => {
  const c = await session({ roles: ['R1'] });
  const realTimeout = AbortSignal.timeout, asked = [];
  AbortSignal.timeout = (ms) => { asked.push(ms); return realTimeout.call(AbortSignal, 5); };
  const base = later();
  Date.now = () => base;
  const hang = (url, init) => new Promise((res, rej) => {
    if (init && init.signal) init.signal.addEventListener('abort', () => rej(init.signal.reason));
  });
  try {
    scene = { gas: data(hang) };
    const r = await go('/api/data?force=1', { headers: { Cookie: c } });
    assert.equal(r.status, 502);
    assert.match((await r.json()).message, /did not answer in time/);
    assert.ok(asked.includes(40000));
    if (ALLOW_POST) {
      let sawSignal = 'unset';
      scene = { gas: data((url, init) => { sawSignal = init && init.signal; return board('ok'); }) };
      await go('/api/post', { method: 'POST', headers: { Cookie: c, Origin: ORIGIN }, body: JSON.stringify({ action: 'add' }) });
      assert.equal(sawSignal, undefined);
    }
  } finally { AbortSignal.timeout = realTimeout; Date.now = realNow; }
});

test('time limits: a hanging maintenance check gives up after 5 s and the site stays up', { skip: !MAINT }, async () => {
  const c = await session({ roles: ['R2'] });                         // not an Admin: the maintenance flag is checked
  const realTimeout = AbortSignal.timeout, asked = [];
  AbortSignal.timeout = (ms) => { asked.push(ms); return realTimeout.call(AbortSignal, 5); };
  const base = later();
  try {
    Date.now = () => base;                                             // past any remembered flag
    scene = { gas: (url, init) => new Promise((res, rej) => { if (init && init.signal) init.signal.addEventListener('abort', () => rej(init.signal.reason)); }) };
    const r = await go('/', { headers: { Cookie: c } });
    assert.equal(r.status, 200);
    assert.ok(asked.includes(5000));
    // the failed check is remembered for a minute: the next pages do not wait again
    const n = asked.length;
    Date.now = () => base + 30 * 1000;
    assert.equal((await go('/', { headers: { Cookie: c } })).status, 200);
    assert.equal(asked.length, n);
    Date.now = () => base + 61 * 1000;
    await go('/', { headers: { Cookie: c } });
    assert.equal(asked.length, n + 1);
  } finally { AbortSignal.timeout = realTimeout; Date.now = realNow; }
});

test('maintenance: a flag that was read is remembered for only a few seconds, so turning it on takes effect fast', { skip: !MAINT }, async () => {
  const gm = await session({ roles: ['R2'] }, { username: 'gm' });
  const w = await freshWorker(); scene = flag(false);
  const base = later();
  try {
    Date.now = () => base;
    calls.length = 0;
    await goWith(w, '/', { headers: { Cookie: gm } });
    scene = flag(true);
    Date.now = () => base + 11 * 1000;
    assert.equal((await goWith(w, '/', { headers: { Cookie: gm } })).status, 503);
    assert.equal(maintCalls().length, 2);
  } finally { Date.now = realNow; }
});

const presenceEnv = (count, fail) => {
  const seen = [];
  return {
    seen,
    env: Object.assign({}, env, { PRESENCE: { idFromName: () => 'all', get: () => ({ fetch: async (u, init) => { seen.push([u, init]); if (fail) throw new Error('down'); return new RealResponse(JSON.stringify({ count, names: [] })); } }) } })
  };
};
async function cron(e) { const c = ctx(); await worker.scheduled({ cron: '* * * * *' }, e, c); await c.done(); }

test('cron: off unless APP.cronWarm', { skip: CRON_WARM || WARM_DATA }, async () => {
  const before = gasRaw().length;
  await cron(presenceEnv(3).env);
  assert.equal(gasRaw().length, before);
});

test('cron: asks Apps Script to warm only while someone is online; failures never throw', { skip: !CRON_WARM }, async () => {
  scene = { gas: () => new RealResponse(JSON.stringify({ ok: true, rebuilt: true })) };
  let before = gasRaw().length;
  if (PRESENCE) {
    const nobody = presenceEnv(0);
    await cron(nobody.env);
    assert.equal(gasRaw().length, before);                           // nobody online: nothing
    assert.equal(nobody.seen.length, 1);
    assert.equal(nobody.seen[0][1], undefined);                        // a plain count: no heartbeat, nobody is added
  }
  const some = presenceEnv(2);
  await cron(some.env);
  assert.equal(gasRaw().length, before + 1);
  const u = new URL(gasRaw().pop().url);
  assert.equal(u.searchParams.get('action'), 'warm'); assert.equal(u.searchParams.get('key'), 'gas-key');
  before = gasRaw().length;
  await cron(presenceEnv(0, true).env);                                // cannot tell who is online: warm anyway
  assert.equal(gasRaw().length, before + 1);
  scene = { gas: () => { throw new Error('network down'); } };
  await cron(presenceEnv(2).env);                                      // no throw
  scene = { gas: () => new RealResponse('<html>junk</html>', { status: 500 }) };
  await cron(presenceEnv(2).env);
});

test('presence: a plain count (the cron) adds nobody; a heartbeat adds the person', { skip: !PRESENCE }, async () => {
  const p = new mod.Presence({}, {});
  let o = await (await p.fetch(new Request('https://presence/count'))).json();
  assert.equal(o.count, 0);
  o = await (await p.fetch(new Request('https://presence/ping', { method: 'POST', body: JSON.stringify({ id: '1', name: 'Ann' }) }))).json();
  assert.equal(o.count, 1);
  o = await (await p.fetch(new Request('https://presence/count'))).json();
  assert.deepEqual([o.count, o.names], [1, ['Ann']]);
});


// ---- No passcode: Tier Maker for management roles only (Lineups) -------------------------------------
const j = (o) => new RealResponse(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });
const dataBody = (src, season) => ({ v: 1, src, season, builtAt: Date.now(), tiers: [], players: [['A', 1, '', '', '']] });

test('Tier Maker without a management role: 403, nothing is sent to Apps Script, a forged tmrole or passcode changes nothing', { skip: !TM_ROLE_ONLY }, async () => {
  const c = await session({ roles: ['R1'] });
  calls.length = 0;
  for (const q of ['src=tm', 'src=tm&tmrole=1', 'src=tm&tmkey=pass', 'src=tm&tmrole=1&tmkey=pass&force=1']) {
    const r = await go('/api/data?' + q, { headers: { Cookie: c } });
    assert.equal(r.status, 403, q);
    const o = await r.json();
    assert.equal(o.error, 'forbidden');
    assert.ok(!('players' in o));
  }
  assert.equal(gasCalls().length, 0);
  assert.deepEqual(await (await go('/api/access', { headers: { Cookie: c } })).json(), ADMIN_SHEETS ? { tm: false, admin: false } : { tm: false });
});

test('Tier Maker for role holders is shared like Contracts, in its own copy; others never get it', { skip: !TM_ROLE_ONLY }, async () => {
  const mgmt = await session({ roles: ['TM1'] });
  const plain = await session({ roles: ['R1'] });
  scene = { gas: (url) => j(dataBody(new URL(url).searchParams.get('src') === 'tm' ? 'tm' : 'c', 'S28')) };
  const prime = await go('/api/data?src=tm&force=1', { headers: { Cookie: mgmt } });
  assert.equal(prime.headers.get('X-Cache'), 'MISS');
  calls.length = 0;
  const again = await go('/api/data?src=tm', { headers: { Cookie: mgmt } });
  assert.equal(again.headers.get('X-Cache'), 'HIT');
  assert.equal((await again.json()).src, 'tm');
  assert.equal(gasCalls().length, 0);
  const contracts = await go('/api/data?force=1', { headers: { Cookie: mgmt } });
  assert.equal((await contracts.json()).src, 'c');                         // the Contracts copy is separate
  const other = await go('/api/data?src=tm', { headers: { Cookie: plain } });
  assert.equal(other.status, 403);                                         // a cached copy is not a way around the role
  assert.equal((await other.text()).includes('players'), false);
  const asContracts = await go('/api/data?src=bogus', { headers: { Cookie: plain } });
  assert.equal(asContracts.status, 200);
  assert.notEqual((await asContracts.json()).src, 'tm');                   // unknown src = Contracts, never Tier Maker
});

// ---- Admin Sheets tab -------------------------------------------------------------------------
test('/api/sheets: Admins only; the browser cannot choose the action; saving retires the old copies', { skip: !ADMIN_SHEETS }, async () => {
  const mgmt = await session({ roles: ['TM1', 'TM2'] });                   // management, but not Admin
  const admin = await session({ roles: [ADMIN_ID] }, { username: 'boss' });
  const mg = await session({ roles: ['TM1'] });
  calls.length = 0;
  assert.equal((await go('/api/sheets', { headers: { Cookie: mgmt } })).status, 403);
  assert.equal((await go('/api/sheets', { method: 'POST', headers: { Cookie: mgmt, Origin: ORIGIN }, body: '{"save":true,"contracts":"x"}' })).status, 403);
  assert.equal(gasCalls().length + calls.filter((x) => x.url.startsWith('https://gas.example')).length, 0);

  let season = 'S28';
  const posts = [];
  scene = {
    gas: (url, init) => {
      const q = new URL(url).searchParams;
      if (init && init.method === 'POST') {
        const b = JSON.parse(init.body); posts.push(b);
        if (b.action === 'setsheets') season = 'S29';
        return j({ ok: true, saved: b.action === 'setsheets', checked: {} });
      }
      if (q.get('action') === 'sheets') return j({ ok: true, contracts: { ok: true, name: 'S28 Contracts' }, tierMaker: { ok: true } });
      return j(dataBody(q.get('src') === 'tm' ? 'tm' : 'c', season));
    }
  };
  const got = await go('/api/sheets', { headers: { Cookie: admin } });
  assert.equal(got.status, 200);
  assert.equal((await got.json()).contracts.name, 'S28 Contracts');

  const post = (body, origin = ORIGIN) => go('/api/sheets', { method: 'POST', headers: { Cookie: admin, Origin: origin }, body: JSON.stringify(body) });
  assert.equal((await post({ save: true, contracts: 'x' }, 'https://evil.example')).status, 403);   // other site
  assert.equal(posts.length, 0);
  const chk = await post({ contracts: ' https://docs.google.com/spreadsheets/d/AAA/edit ', tierMaker: '', action: 'setsheets', by: 'spoof' });
  assert.equal((await chk.json()).saved, false);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].action, 'checksheets');                            // no save flag: only a check, whatever the body says
  assert.equal(posts[0].by, 'boss');
  assert.equal(posts[0].contracts, 'https://docs.google.com/spreadsheets/d/AAA/edit');

  const before = await (await go('/api/data?force=1', { headers: { Cookie: mg } })).json();
  assert.equal(before.season, 'S28');
  const saved = await post({ save: true, contracts: 'AAA' });
  assert.equal((await saved.json()).saved, true);
  assert.equal(posts[1].action, 'setsheets');
  const after = await (await go('/api/data', { headers: { Cookie: mg } })).json();
  assert.equal(after.season, 'S29');                                       // the new sheets show at once, not the old copy
  const afterTm = await (await go('/api/data?src=tm', { headers: { Cookie: mg } })).json();
  assert.equal(afterTm.season, 'S29');
});

test('season switch: Admin only; while on, /api/data says no_season and the cron reads nothing; saving new sheets turns it off', { skip: !ADMIN_SHEETS }, async () => {
  const store = new Map();
  env.DATA_KV = { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); } };
  try {
    const mgmt = await session({ roles: ['TM1'] });
    const admin = await session({ roles: [ADMIN_ID] }, { username: 'boss' });
    const mg = await session({ roles: ['TM1'] });
    scene = { gas: (url, init) => {
      if (init && init.method === 'POST') return j({ ok: true, saved: JSON.parse(init.body).action === 'setsheets', checked: {} });
      const q = new URL(url).searchParams;
      if (q.get('action') === 'sheets') return j({ ok: true, contracts: { ok: true, name: 'S27' }, tierMaker: { ok: true } });
      return j(dataBody(q.get('src') === 'tm' ? 'tm' : 'c', 'S27'));
    } };
    const post = (cookie, body) => go('/api/sheets', { method: 'POST', headers: { Cookie: cookie, Origin: ORIGIN }, body: JSON.stringify(body) });
    assert.equal((await post(mgmt, { seasonOff: true })).status, 403);                    // not an Admin
    assert.equal(store.has('seasonoff'), false);

    assert.equal((await (await go('/api/data?force=1', { headers: { Cookie: mg } })).json()).season, 'S27');   // season on: data as usual (force: skips a copy an earlier test left)
    const on = await post(admin, { seasonOff: true });
    assert.equal((await on.json()).seasonOff.on, true);
    assert.equal(JSON.parse(store.get('seasonoff')).by, 'boss');
    const off = await go('/api/data', { headers: { Cookie: mg } });
    assert.equal((await off.json()).error, 'no_season');
    assert.equal(off.headers.get('X-Cache'), 'OFF');
    assert.equal((await (await go('/api/data?src=tm', { headers: { Cookie: mg } })).json()).error, 'no_season');
    calls.length = 0;
    await cron(env);
    assert.equal(gasCalls().length, 0);                                                    // nothing is read while it is off
    assert.equal((await (await go('/api/sheets', { headers: { Cookie: admin } })).json()).seasonOff.on, true);   // the Sheets tab can show it

    const saved = await post(admin, { save: true, contracts: 'AAA' });                     // new sheets = new season
    assert.equal((await saved.json()).saved, true);
    assert.equal(store.has('seasonoff'), false);
    assert.equal((await (await go('/api/data?force=1', { headers: { Cookie: mg } })).json()).season, 'S27');

    await post(admin, { seasonOff: true });                                                // and switching it off by hand
    assert.equal((await (await post(admin, { seasonOff: false })).json()).seasonOff.on, false);
    assert.equal((await (await go('/api/data?force=1', { headers: { Cookie: mg } })).json()).season, 'S27');
  } finally {
    delete env.DATA_KV;
  }
});

test('/api/sheets does not exist when adminSheets is off', { skip: ADMIN_SHEETS }, async () => {
  const c = await session({ roles: ['R2'] });
  assert.equal((await go('/api/sheets', { headers: { Cookie: c } })).status, 404);
});

// ---- Cron: both sheets stored in KV; a copy in KV answers at once ------------------------------------
test('cron (warmData): reads Contracts and Tier Maker and stores both in KV; failures never throw', { skip: !WARM_DATA }, async () => {
  const store = new Map();
  const kv = { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); } };
  scene = { gas: (url) => j(dataBody(new URL(url).searchParams.get('src') === 'tm' ? 'tm' : 'c', 'S28')) };
  calls.length = 0;
  await cron(Object.assign({}, env, { DATA_KV: kv }));
  const qs = gasCalls();
  assert.equal(qs.length, 2);
  assert.equal(qs[0].get('src'), null);
  assert.equal(qs[1].get('src'), 'tm');
  assert.equal(qs[1].get('tmrole'), '1');
  assert.equal(qs.every((q) => q.get('key') === 'gas-key' && q.get('action') === 'data'), true);
  assert.deepEqual([...store.keys()].sort(), ['data:c', 'data:tm']);
  assert.equal(JSON.parse(JSON.parse(store.get('data:tm')).body).src, 'tm');
  scene = { gas: () => { throw new Error('network down'); } };
  await cron(Object.assign({}, env, { DATA_KV: kv }));                    // no throw, old copies stay
  scene = { gas: () => new RealResponse('<html>junk</html>', { status: 500 }) };
  await cron(Object.assign({}, env, { DATA_KV: kv }));
  assert.equal(store.size, 2);
  await cron(env);                                                         // no KV bound: no throw
});

test('a copy in KV answers at once when this server has none that is fresh (and a newer KV copy beats an older memory copy)', { skip: !WARM_DATA }, async (t) => {
  const mgmt = await session({ roles: ['TM1'] });
  scene = { gas: (url) => j(dataBody(new URL(url).searchParams.get('src') === 'tm' ? 'tm' : 'c', 'S28')) };
  await go('/api/data?src=tm&force=1', { headers: { Cookie: mgmt } });     // memory copy, made now
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(300000);                                              // 5 minutes later: stale, but kept (15 min)
  const kvCopy = JSON.stringify(dataBody('tm', 'FROM_KV'));
  const kv = { get: async (k) => (k.startsWith('data:') ? { body: kvCopy, at: Date.now() - 1000 } : null), put: async () => {}, delete: async () => {} };
  const e2 = Object.assign({}, env, { DATA_KV: kv });
  calls.length = 0;
  const c = ctx();
  const res = await worker.fetch(new Request(ORIGIN + '/api/data?src=tm', { headers: { Cookie: mgmt } }), e2, c);
  await c.done();
  assert.equal(res.headers.get('X-Cache'), 'HIT');
  assert.equal((await res.json()).season, 'FROM_KV');
  assert.equal(gasCalls().length, 0);                                      // nobody waited for Apps Script
});

test('a read of the old sheets that lands after a save never comes back (not in KV, memory, or on other servers)', { skip: !ADMIN_SHEETS || !WARM_DATA }, async (t) => {
  const store = new Map();
  const kv = { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); } };
  const e2 = Object.assign({}, env, { DATA_KV: kv });
  const admin = await session({ roles: [ADMIN_ID] }, { username: 'boss' });
  const mg = await session({ roles: ['TM1'] });
  const req = async (path, opts) => { const c = ctx(); const r = await worker.fetch(new Request(ORIGIN + path, opts), e2, c); await c.done(); return r; };
  const kvSeason = (ck) => JSON.parse(JSON.parse(store.get('data:' + ck)).body).season;
  let season = 'S28';
  const held = [];
  scene = { gas: (url, init) => {
    if (init && init.method === 'POST') {
      const b = JSON.parse(init.body);
      if (b.action === 'setsheets') season = 'S29';
      return j({ ok: true, saved: b.action === 'setsheets', checked: {} });
    }
    const res = j(dataBody(new URL(url).searchParams.get('src') === 'tm' ? 'tm' : 'c', season));
    return season === 'S28' ? new Promise((ok) => held.push(() => ok(res))) : res;   // the old sheets answer slowly
  } };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const slow = cron(e2);                                                   // the cron starts reading the old sheets ...
  for (let i = 0; held.length < 2 && i < 200; i++) await new Promise((r) => setImmediate(r));
  assert.equal(held.length, 2);
  t.mock.timers.tick(2000);
  const saved = await req('/api/sheets', { method: 'POST', headers: { Cookie: admin, Origin: ORIGIN }, body: JSON.stringify({ save: true, contracts: 'AAA' }) });
  assert.equal((await saved.json()).saved, true);
  assert.equal(kvSeason('c'), 'S29');                                      // ... an Admin saves new sheets, which are stored at once ...
  t.mock.timers.tick(2000);
  held.forEach((f) => f());
  await slow;                                                              // ... and then the old read lands
  assert.equal(kvSeason('c'), 'S29');
  assert.equal(kvSeason('tm'), 'S29');
  assert.equal((await (await req('/api/data', { headers: { Cookie: mg } })).json()).season, 'S29');

  // Another server purges (a later save) while a copy read just before it sits in KV and in this server's memory:
  // once this server sees the purge time, neither copy is used and the sheets are read again.
  t.mock.timers.tick(10000);
  store.set('data:c', JSON.stringify({ body: JSON.stringify(dataBody('c', 'S29')), at: Date.now() - 1000 }));
  store.set('datapurged', JSON.stringify({ at: Date.now() }));
  season = 'S30';
  const r2 = await req('/api/data', { headers: { Cookie: mg } });
  assert.equal((await r2.json()).season, 'S30');
});

// ---- Unofficial notice and the "What this collects" page --------------------------------------
test('/privacy is open to everyone and carries the usual headers', async () => {
  const r = await go('/privacy');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('Content-Security-Policy'), /default-src 'self'/);
  assert.equal(r.headers.get('Set-Cookie'), null);
  const t = await r.text();
  assert.match(t, /What this collects/);
  assert.match(t, /Discord ID, username and role IDs are kept in a sign-in cookie/);
  assert.ok(t.includes('for ' + SESSION_DAYS * 24 + ' hours'));
  assert.match(t, /href="https:\/\/github\.com\/thdl-a\/rsc-[a-z]+"/);
  assert.match(t, /Unofficial/);
});
test('sign-in page: unofficial, and links the Privacy Notice once', async () => {
  const t = await (await go('/')).text();
  assert.match(t, /Unofficial/);
  assert.doesNotMatch(t, /Signing in shares/); // that is in the Privacy Notice
  assert.equal(t.match(/href="\/privacy"/g).length, 1); // the footer's Privacy Notice only
});
test('the page footer has the notice, and signing out removes the saved league data', () => {
  const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(page, /<footer>Unofficial [^<]*<a href="\/privacy">Privacy Notice<\/a>/);
  assert.match(page, /closest\('#signout'\)\) \{ signedOut = true; (try \{ localStorage\.removeItem\(DATA_KEY\)|cacheDrop\('c'\); cacheDrop\('tm'\))/);
});

// ---- Cloudflare Turnstile on the sign-in page ----------------------------------------------------------
const envTs = { ...env, TURNSTILE_SITE_KEY: 'site-key-1', TURNSTILE_SECRET: 'ts-secret' };
async function goTs(path, opts = {}, e = envTs) {
  const c = ctx();
  const res = await worker.fetch(new Request(ORIGIN + path, opts), e, c);
  await c.done();
  return res;
}
const postLogin = (fields) => goTs('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });

test('turnstile off (no key or no secret): sign-in works exactly as before, no widget, CSP unchanged', async () => {
  for (const e of [env, { ...env, TURNSTILE_SITE_KEY: 'k' }, { ...env, TURNSTILE_SECRET: 's' }]) {
    const r = await goTs('/auth/login', {}, e);
    assert.equal(r.status, 302);
    assert.match(r.headers.get('Location'), /^https:\/\/discord\.com\/oauth2\/authorize/);
    const page = await goTs('/', {}, e);
    assert.equal(page.status, 401);
    assert.doesNotMatch(await page.text(), /data-sitekey|challenges.cloudflare.com/);
    assert.doesNotMatch(page.headers.get('Content-Security-Policy'), /challenges\.cloudflare\.com/);
  }
});

test('turnstile on: the sign-in page has the widget, a disabled button, and a CSP that allows only Cloudflare\'s host', async () => {
  const r = await goTs('/');
  assert.equal(r.status, 401);
  const t = await r.text();
  assert.match(t, /class="cf-turnstile" data-sitekey="site-key-1"/);
  assert.match(t, /<form method="post" action="\/auth\/login">/);
  assert.match(t, /<button class="btn" id="signin" type="submit" disabled>/);
  const n = /'nonce-([0-9a-f]{32})'/.exec(r.headers.get('Content-Security-Policy'))[1];
  assert.match(t, new RegExp('<script nonce="' + n + '" src="https://challenges\.cloudflare\.com/turnstile/v0/api\.js"'));
  const p = r.headers.get('Content-Security-Policy');
  assert.match(p, /script-src 'self' 'nonce-[0-9a-f]{32}' https:\/\/challenges\.cloudflare\.com;/);
  assert.match(p, /frame-src https:\/\/challenges\.cloudflare\.com;/);
  assert.match(p, /connect-src 'self' https:\/\/challenges\.cloudflare\.com;/);
  assert.ok(p.includes("form-action 'self' https://discord.com;"), 'the form is redirected to Discord, which form-action also governs');
  assert.equal(r.headers.get('X-Turnstile'), null, 'the internal marker header never leaves the Worker');
  // other pages keep the tight policy
  const priv = await goTs('/privacy');
  assert.doesNotMatch(priv.headers.get('Content-Security-Policy'), /challenges\.cloudflare\.com/);
  assert.match(await priv.text(), /Cloudflare Turnstile/);
});

test('turnstile on: a plain GET of /auth/login shows the sign-in page instead of going to Discord', async () => {
  const r = await goTs('/auth/login?next=%2Ftier');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /name="next" id="signnext" value="\/tier"/);
});

test('turnstile on: no token, a bad token, or an unreachable check all stop the sign-in (403, no redirect to Discord)', async () => {
  calls.length = 0;
  scene = {};
  let r = await postLogin({ next: '/' });
  assert.equal(r.status, 403);
  assert.equal(calls.filter((c) => c.url.includes('siteverify')).length, 0, 'no token: Cloudflare is not even asked');
  assert.match(await r.text(), /could not check this browser/);
  r = await postLogin({ next: '/', 'cf-turnstile-response': 'bad' });
  assert.equal(r.status, 403);
  assert.equal(r.headers.get('Location'), null);
  scene = { turnstile: () => { throw new Error('network down'); } };
  r = await postLogin({ next: '/', 'cf-turnstile-response': 'any' });
  assert.equal(r.status, 403);
});

test('turnstile on: a verified token starts the Discord sign-in and keeps the next page; the secret is sent to Cloudflare only', async () => {
  calls.length = 0;
  scene = { turnstile: () => new RealResponse(JSON.stringify({ success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }) };
  const r = await postLogin({ next: '/tier', 'cf-turnstile-response': 'good-token' });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('Location'));
  assert.equal(loc.origin + loc.pathname, 'https://discord.com/oauth2/authorize');
  assert.ok(cookieVal(r, '__Host-rsc_oauth'));
  assert.match(decodeURIComponent(cookieVal(r, '__Host-rsc_oauth')), /\/tier$/);
  const v = calls.find((c) => c.url.includes('siteverify'));
  const body = new URLSearchParams(String(v.init.body));
  assert.equal(body.get('secret'), 'ts-secret');
  assert.equal(body.get('response'), 'good-token');
  assert.equal(loc.search.includes('ts-secret'), false);
  // a next that points off-site is still neutralised
  const r2 = await postLogin({ next: '//evil.example/x', 'cf-turnstile-response': 'good-token' });
  assert.equal(r2.status, 302);
  assert.doesNotMatch(decodeURIComponent(cookieVal(r2, '__Host-rsc_oauth')), /evil/);
});

const tsReply = (o) => () => new RealResponse(typeof o === 'string' ? o : JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
const tsCookies = (r) => '__Host-rsc_oauth=' + cookieVal(r, '__Host-rsc_oauth') + '; __Host-rsc_ts=' + cookieVal(r, '__Host-rsc_ts');
const callbackTs = (r, cookieHeader) => goTs('/auth/callback?code=abc&state=' + new URL(r.headers.get('Location')).searchParams.get('state'), { headers: { Cookie: cookieHeader } });

test('turnstile on: the bad token really is sent to Cloudflare, and odd replies never let anyone through', async () => {
  for (const reply of [{ success: false, 'error-codes': ['invalid-input-response'] }, { success: 'true' }, { success: 1 }, {}, 'not json', { success: true, hostname: 'other.example' }]) {
    calls.length = 0;
    scene = { turnstile: tsReply(reply) };
    const r = await postLogin({ next: '/', 'cf-turnstile-response': 'bad-token' });
    assert.equal(r.status, 403, JSON.stringify(reply));
    assert.equal(r.headers.get('Location'), null);
    const v = calls.find((c) => c.url.includes('siteverify'));
    assert.equal(new URLSearchParams(String(v.init.body)).get('response'), 'bad-token');
  }
});

test('turnstile on: a forged state cookie cannot skip the check by going straight to /auth/callback', async () => {
  calls.length = 0;
  scene = { member: { roles: ['R2'] } };
  const r = await goTs('/auth/callback?code=abc&state=abc', { headers: { Cookie: '__Host-rsc_oauth=abc.%2F' } });
  assert.equal(r.status, 400);
  assert.equal(cookieVal(r, '__Host-rsc_session'), null);
  assert.equal(calls.filter((c) => c.url.includes('discord')).length, 0, 'Discord is never asked');
  // a made-up proof cookie fails too
  const r2 = await goTs('/auth/callback?code=abc&state=abc', { headers: { Cookie: '__Host-rsc_oauth=abc.%2F; __Host-rsc_ts=' + (Math.floor(Date.now() / 1000) + 500) + '.forged' } });
  assert.equal(r2.status, 400);
  assert.equal(cookieVal(r2, '__Host-rsc_session'), null);
});

test('turnstile on: the whole sign-in works after a verified token, and the proof cannot be reused for another attempt', async () => {
  scene = { member: { roles: ['R2'] }, turnstile: tsReply({ success: true }) };
  const a = await postLogin({ next: '/', 'cf-turnstile-response': 'good' });
  assert.equal(a.status, 302);
  assert.ok(cookieVal(a, '__Host-rsc_ts'));
  const done = await callbackTs(a, tsCookies(a));
  assert.equal(done.status, 302);
  assert.ok(cookieVal(done, '__Host-rsc_session'), 'signed in');
  // the proof is tied to its own sign-in attempt: another attempt's state cookie with it is refused
  const b = await postLogin({ next: '/', 'cf-turnstile-response': 'good' });
  const mixed = '__Host-rsc_oauth=' + cookieVal(b, '__Host-rsc_oauth') + '; __Host-rsc_ts=' + cookieVal(a, '__Host-rsc_ts');
  const bad = await callbackTs(b, mixed);
  assert.equal(bad.status, 400);
  assert.equal(cookieVal(bad, '__Host-rsc_session'), null);
});

test('turnstile off: the callback does not ask for the proof cookie', async () => {
  scene = { member: { roles: ['R2'] } };
  const login = await goTs('/auth/login', {}, env);
  assert.equal(cookieVal(login, '__Host-rsc_ts'), null);
  const state = new URL(login.headers.get('Location')).searchParams.get('state');
  const r = await goTs('/auth/callback?code=abc&state=' + state, { headers: { Cookie: '__Host-rsc_oauth=' + cookieVal(login, '__Host-rsc_oauth') } }, env);
  assert.equal(r.status, 302);
  assert.ok(cookieVal(r, '__Host-rsc_session'));
});

test('sign-in button is Discord purple with white text; the amber stays for everything else', async () => {
  for (const e of [env, envTs]) {
    const t = await (await goTs('/', {}, e)).text();
    assert.ok(t.includes('#signin,#signin:hover{background:#5865F2;color:#fff}'));
    assert.ok(t.includes('.btn{display:inline-block;background:linear-gradient(135deg,#f5c34a'), 'other buttons keep the amber style');
  }
});
