# Lineups & Tryouts

**Unofficial.** A personal project by w.ntr. It is not run or endorsed by RSC.

A web page for RSC 3s GMs and management to:

- **Lineups**: list every 3-player lineup for a 4–7 player roster and check each one against the tier's MMR cap.
- **Tryouts**: run balanced 3v3 rotations for 6–7 players, track who won, and check team MMR.

It replaces the "RSC Lineups & Tryouts" Google Sheet template. There are no copies to make and no sheets to link. Open the page and go.

- **Live page:** https://lineups.rscna.workers.dev/ (sign in with Discord: members of the RSC server)
- **Live demo:** https://lineups.rscna.workers.dev/demo, open to anyone, invented sample data, no sign-in. The demo's Tier Maker needs no passcode.

**Independent of the Trade Hub (DBA).** This site has its own repo, Worker, Apps Script project and KV store. Deploying or changing it never touches the DBA, and the reverse. The two `worker.js` files started from the same code and have diverged, so a bug fix in one is not copied to the other: make it in each file and test it there. The one shared piece is the deploy script `.clasp-tool\deploy.ps1`; a change to it affects both sites' deploys.

## Using it

### Lineups
1. Pick the tier. The cap, tier min and tier max appear.
2. Enter 4, 5, 6 or 7 players. Names autocomplete from Contracts.
3. Every lineup appears with:
   - **Total**: the 3 players' MMR.
   - **Room for 4th**: cap minus the total, i.e. the highest-MMR 4th player that still fits.
     - **Green**: a tier max 4th still fits.
     - **Red**: it won't fit even with a tier min 4th. Don't play these.
4. Tick **Played** after a lineup plays. The row greys out, and the Played column counts each player's games. Amber means that player is behind the others.

### Tryouts
1. Choose the **Player source**: Contracts, or Tier Maker 🔒 (management only: Admins, General Managers and Assistant GMs see it when signed in; nobody else, there is no passcode).
2. Pick the tier and enter 6 or 7 players. Any name works (e.g. `P1`); unknown names just have no MMR.
3. For 7 players, pick a schedule:
   - **7 games**: everyone sits once and teams up with every other player exactly twice.
   - **14 games**: the same, twice, with sides swapped.
   - **70 games**: every possible split.
   - 6 players always use all 10 splits.
4. Click **Blue won** or **Orange won** after each game (click again to undo). Each player's W–L updates.
5. **MMR Δ** = Blue total minus Orange total.

### MMR rule
- A player's MMR is their **base MMR**.
- A player from a **lower tier** (base below the selected tier's min) counts at the tier's **promoted MMR**, shaded amber. Promoted MMR is the highest Effective MMR among players in that tier's second-to-last Keeper round. If there is none, the tier min is used.
- Players already in the tier keep their own MMR.
- **Show MMR** (the switch above the results) off hides every MMR number and the green/red fits marks, so a player sees names only. Use it when you are testing roster moves you don't want players to read into. A badge says "MMR hidden: names only" while it is off, and Copy for Discord leaves the numbers and marks out too.

### Saving and sharing
- Your setup saves automatically in your browser.
- **🔗 Copy link** copies a short link that opens your exact setup (players, tier, played games, wins). Tier Maker data is never included. Older long links still work.
- **Copy for Discord** copies a text summary of lineups or tryout results.

### Player list
- Type in a player slot to filter, then click or press Enter (arrow keys and Esc work too).
- Each row shows the player's name and **tier** (Contracts column J). Tier Maker has no tier column, so it shows names only.
- In the Players box, each player has **Base** (true MMR) and **Eff.** (the MMR they count at if promoted into the selected tier; blank if not promoted) beside Played (Lineups) or W–L (Tryouts).
- Show MMR off hides the numbers (and the Base / Eff. columns).
- **Only show players of the selected tier and below** (Settings, Lineups and Tryouts; Contracts source only): with a tier selected, the list offers only that tier and the tiers under it. Players with no tier listed come last. Turning it on, or changing the tier, takes any entered players above that tier out of their slots (a message names them). Your choice is remembered in your browser and is not part of shared links.

### Theme
- Click your Discord username (top right) and choose **Dark** (the default), **Light** or **Auto** (follows your device). It is remembered per browser.

### Header
- The title shows the current season, e.g. **• S28**. It comes from the title of the Contracts sheet (`CONTRACTS_ID`), e.g. "S28 RSC 3s Contracts". Only if that title has no season does it fall back to the Draft Board Analyzer's season (its public `?action=season`).
- **Status pill**: player count. Click it for each tier's min, max, cap and promoted MMR, plus any data notes.
- **Refresh** re-reads the sheets. The page also refreshes every 5 minutes while in use.
- Your Discord username is the last button on the right. It opens a menu with who you are signed in as, the Theme (Auto / Light / Dark) and **Sign out**.

## How it works

```
                                                         ┌─► Contracts sheet
Browser ──► Cloudflare Worker (worker.js) ──key──► Apps Script (Code.gs)
            Discord sign-in, shared copy in KV, /demo     └─► Tier Maker sheet (management roles only)
```

- **`public/index.html`**: the whole app (one file). Schedules, MMR rules, cap checks and saving all run in the browser. It loads data from `/api/data` on the same site.
- **`worker.js`**: a Cloudflare Worker with static assets. It handles Discord sign-in, serves the page, proxies data from Apps Script and caches the Contracts data for 60 seconds (**Refresh** bypasses the cache). Apps Script calls have a time limit (40 s), so a slow Google gives a clear message instead of a page that keeps loading. It also serves `/demo`.
- **`Code.gs`**: the Apps Script data endpoint, a standalone script deployed as a web app (*Execute as: Me*, *Who has access: Anyone*). It is pasted into script.google.com and not served from here. The sheet IDs are not in the code: they are Script Properties (`CONTRACTS_ID`, `TIER_MAKER_ID`), so this file can be pasted into Apps Script as is. It reads:
  - Contracts → `Contracts` (players, with tier in column J), `Tiers` (min/max/cap), `Count/Keeper` (promoted MMR)
  - Tier Maker → `GM Tier List` (players, tier table, promoted MMR)

  Tier Maker data is returned only when the Worker says the member holds a management role (`tmrole=1`). There is no passcode.

## How auth works

1. A visitor without a session gets a "Sign in with Discord" page. A shared `#c=` link survives the sign-in.
2. **Sign in** goes to Discord OAuth with the scopes `identify guilds.members.read`. No bot is involved, and nothing is posted to Discord.
3. On the way back, the Worker checks membership in the RSC server (`GET /users/@me/guilds/{GUILD_ID}/member`). A 200 response means the visitor gets in; a 404 means they are not a member and get "Join the RSC server". The Discord token is revoked right after this check.
4. The Worker sets an HMAC-signed, `HttpOnly; Secure; SameSite=Lax` cookie holding the Discord id, the username, the member's Discord role ids and an expiry 1 day out (`sessionDays` in the `APP` block of `worker.js`). Nothing about regular users is stored on the server; the username of an Admin who changes the sheets or switches the season off is.
5. Apps Script answers only when the Worker's shared key (`GAS_SECRET`) matches. A direct call to the `/exec` link without the key returns `{"error":"unauthorized"}`.
6. The Tier Maker opens only for management. The session keeps the member's Discord role ids; a member with any role in `TM_ROLE_IDS` (Admin, General Manager, Assistant GM) gets it: the Worker tells Apps Script `tmrole=1` (only the Worker can set it; it drops anything the browser sends, and Apps Script honours it only with the shared `GAS_SECRET`). Anyone else gets a 403 from `/api/data?src=tm` and nothing is read. Roles are read at sign-in (every 3 days), so a changed role takes effect at the next sign-in.
7. **Sheets tab (Admin role only):** `/api/sheets` lets an Admin check and change `CONTRACTS_ID` / `TIER_MAKER_ID` from the site. Apps Script opens each pasted sheet the way the site reads it and reports the name, season, players and tiers; only after a clean check does Save write the properties and bump `DATA_VER`, which retires every cached copy (Apps Script cache keys carry it). The Worker also clears its copies and re-reads at once.
8. **Season switch (Admin, Sheets tab):** between seasons an Admin can switch the season off. The flag lives in KV (`seasonoff`, set by `/api/sheets` with `{seasonOff:true|false}`). While it is on, `/api/data` answers `{error:'no_season'}` (header `X-Cache: OFF`), the cron reads nothing, and the page shows "No season yet" and drops its saved copies. Saving new sheets, or switching it back on, clears it. No Apps Script change is involved.
9. **Speed:** a Cloudflare cron every 5 minutes reads both sheets and stores them in the KV namespace `DATA_KV`. `/api/data` answers from memory, then KV; a copy up to 15 minutes old is answered at once while a fresh read runs behind (a visitor waits at most 0.8 s, and the page asks again 6 s later). The page also keeps the last data in `localStorage` and shows it instantly. (The Cache API does nothing on `*.workers.dev`, which is why KV is used.)

**What it collects.** `/privacy` (open to everyone, linked as "Privacy Notice" in every footer) says what is collected, where it goes and how long it is kept. The text is `privacyPage()` in `worker.js`: update it in the same commit as any change to what is collected, stored or shared.

**Security headers.** Every response gets `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin` and `X-Frame-Options: DENY`. Pages also get a strict `Content-Security-Policy`: scripts run only if they carry a nonce that is new for every response (the Worker stamps it on each `<script>`), and the page may connect, load images and submit forms only to this site; no other site may frame it. It is a second lock behind the page's own escaping. Keep new page code inside `<script>` tags: inline `onclick="..."` handlers, `javascript:` links and outside URLs are blocked (a test in `test/worker.test.mjs` checks this). Because the nonce changes, pages are never served from a cached copy without asking: the demo and other public pages are `no-cache`, and the signed-in page stays `private, no-store` because it shows the username.

| Name | Where |
|---|---|
| `DISCORD_CLIENT_ID`, `GUILD_ID`, `GAS_URL`, `TM_ROLE_IDS` | `wrangler.jsonc` vars |
| `DISCORD_CLIENT_SECRET`, `SESSION_SECRET`, `GAS_SECRET` | Worker secrets (`wrangler secret put NAME`) |
| `DEV_IDS` | Worker secret (optional): Discord ids of the site's developer(s). They always get in, even outside the server, and hold the Admin role (and the Tier Maker roles in Lineups). The id comes from Discord's own sign-in answer, so it cannot be claimed. Kept as a secret so it is not in the public repo. |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET` | Cloudflare Turnstile (Managed) on the sign-in page. The site key is a public var in `wrangler.jsonc`; the secret is a Worker secret (`wrangler secret put TURNSTILE_SECRET`). The widget has to list this site's hostname. If either is missing, the check is off and sign-in works as before. If Cloudflare cannot be reached, sign-in is refused until it can. |
| `GAS_SECRET`, `CONTRACTS_ID`, `TIER_MAKER_ID`, `DATA_VER` | Apps Script > Project Settings > Script properties (`CONTRACTS_ID`, `TIER_MAKER_ID` and `DATA_VER` are changed by the Sheets tab) |

None of the secrets are in this repo.

## Demo mode

`/demo` serves the same page. The page sees `/demo` in its path and switches to demo mode:
- It loads `public/demo-data.json` (Contracts) and `public/demo-data-tm.json` (Tier Maker) and makes no Apps Script calls.
- Your demo setup is saved separately from your real one.
- The header shows "Demo – sample data".

The data is invented: fake players with made-up MMRs across all 10 tiers. It is generated by `node scripts/make-demo-data.mjs` and has the same shape as `getData_()` in `Code.gs`.

## Maintenance

**Starting a new season?** Follow [`NEW-SEASON.md`](NEW-SEASON.md): it covers Lineups and the Draft Board Analyzer.

| Task | What to do |
|---|---|
| New season / new sheets | An Admin opens the **Sheets** tab, pastes both links, clicks **Check**, then **Save and switch**. No code edit and no redeploy. (By hand: change `CONTRACTS_ID`, `TIER_MAKER_ID` and `DATA_VER` in Script Properties.) The Draft Board's season label (`Import!B1` / `B3`) sets the header. |
| Who can open the Tier Maker | Edit `TM_ROLE_IDS` in `wrangler.jsonc` and deploy. |
| Change `Code.gs` | Save, then deploy a **New version** (the URL stays the same). |
| Change the page or Worker | Edit `public/index.html` or `worker.js` and push to `main`. Workers Builds deploys in about a minute. |
| Rotate a secret | `npx wrangler secret put NAME`. For `GAS_SECRET`, also update the Script property. Changing `SESSION_SECRET` signs everyone out. |
| Data looks old | Click **Refresh**. Sheet edits show within about 2 minutes (60 s in Apps Script plus 60 s in the Worker). |
| Tab or column layout changes in a source sheet | Update the matching constants and ranges in `Code.gs`. |
| Demo data | Edit `scripts/make-demo-data.mjs`, run it and commit the two JSON files. |
| Tests | `node --test test/` (Worker sign-in, access rules and proxy, with Discord and Apps Script mocked). |

## Files

- `public/index.html`: the web app; `public/rsc-logo.png`: the logo; `public/fonts/`: the Inter font (self-hosted, the security policy allows no outside fonts); `public/demo-data*.json`: demo data
- `worker.js`, `wrangler.jsonc`: the Cloudflare Worker and its config
- `Code.gs`: the Apps Script data endpoint (paste into script.google.com)
- `scripts/make-demo-data.mjs`: demo data generator
- `test/worker.test.mjs`: Worker tests
- `changelog.txt`: what changed, from the original sheet template to this web app
- `README.md`: this file
