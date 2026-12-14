# New season checklist

Both apps need only settings changes each season: no code change, no deploy, nothing in Cloudflare or GitHub.

## Lineups & Tryouts (about 2 minutes)

An **Admin** does this on the site (no Google screens needed):

1. Open https://lineups.rscna.workers.dev and click the **Sheets** tab (only Admins see it).
2. Paste the new Contracts and Tier Maker sheet links. Leave a box empty to keep that sheet.
3. Click **Check**. It opens each sheet the way the site reads it and shows the name, season, player count and tier count. Nothing changes yet.
4. Click **Save and switch**. Everyone sees the new sheets within about 2 minutes (the Admin sees them at once).

Fallback (if the site is down): Apps Script > **Project Settings** > **Script Properties**: change `CONTRACTS_ID` and `TIER_MAKER_ID` (the part of the link between `/d/` and `/edit`) **and** set `DATA_VER` to any new value (for example today's date), then run `testRead`. `DATA_VER` retires the old cached copy.

Notes
- The season label in the header comes from the new Contracts sheet's title (e.g. "S28 RSC 3s Contracts"), so rename the sheet if its title has no season. Only then does it fall back to the Draft Board's label (see below).
- The Google account that owns the script must be able to open the new sheets (the **Check** button tells you if it cannot).
- No redeploy. Data shows up within about 2 minutes (**Refresh** forces it).
- There is no Tier Maker passcode any more: it opens only for the roles in `TM_ROLE_IDS` (Admin, General Manager, Assistant GM). You can delete the old `TM_KEY` script property.
- If a new season renames tabs or moves columns (`Contracts`, `Tiers`, `Count/Keeper`, `GM Tier List`), that is a code change: update the constants at the top of `Code.gs` and deploy it (Claude does this with `clasp`; by hand it is paste into Apps Script, then **Deploy > Manage deployments > Edit > New version**).

## Draft Board Analyzer (about 2 minutes, all in the sheet)

1. Open the DBA sheet > **Import** tab.
2. Paste the new links:
   - **B1**: the new draft layout file
   - **B2**: the new contracts sheet
3. Check the tab names in **B5**, **B6** and **B7** (`Picks`, `Teams`, `Contracts` today). Change them only if the new files renamed those tabs.
4. The first time a link is used, open **Picks Data**, **Tier Settings** and **Teams Data** and click **Allow access**.
5. Optional: if the draft layout file's name has no "S##" (like "S29"), type the label in **B3**. It overrides.

Notes
- The Trade Hub header season comes from the "S##" in the file name linked in B1. Lineups has its own: the "S##" in the Contracts sheet's title (it only uses this one if its own title has none).
- Trade Board: the old season's posts stay on the Trade Board tab. Use **Admin > Clear** (Admin role, click twice) at the start of a season to wipe them. Clear removes the Notes as well.
- No Script Property changes and no redeploy. Data shows up within about 1-2 minutes on the Trade Hub while someone has it open (about 6 minutes otherwise) and about 2 minutes on Lineups (**Refresh** forces it).

## Every even season (franchise renames)

When the API pushes renamed franchises (the Franchises tab of the contracts sheet updates by itself), open the DBA sheet > **Franchise Roles** tab and update the **Franchise** name next to each Role ID. The Role ID stays the same. A new franchise gets a new row. Then run `testRead` in the DBA Apps Script: it lists any franchise with no role and any role whose name is no longer on the Draft Board. Column C holds the GM's name as a backup: if only the franchise was renamed and the GM is the same, Assistant GMs keep working even before you edit the tab (testRead lists those rows). If the franchise and its GM both changed, they cannot post until the tab is updated. GMs are not affected: they are linked through the contracts sheet. The franchise list inside `setupTabs` in `Code.gs` is only the starting set for a brand-new tab; edit the tab, not the code.

## Remember

- The contracts sheet is set in two places: `Import!B2` (DBA) and the `CONTRACTS_ID` Script Property (Lineups). Update both. The DBA also uses `Import!B2` to link a Discord account to its GM (tabs `MMS`, `Contracts`, `Franchises`, which do not change name), so until it points at the new season's sheet GMs may not be able to post.
- Never needed for a new season: Cloudflare secrets or settings, GitHub pushes, `GAS_SECRET`, `SESSION_SECRET`, the Discord secret.
- Sheet IDs are never stored in the repos. They live only in Apps Script Script Properties.

## If something looks wrong

| Symptom | Likely cause |
|---|---|
| "Script Property CONTRACTS_ID / TIER_MAKER_ID / SHEET_ID is not set" | The property is missing or misspelled in Script Properties (for Lineups, use the **Sheets** tab). |
| Lineups header shows the old season | The Contracts sheet's title (`CONTRACTS_ID`) still says the old season: rename it or point `CONTRACTS_ID` at the new sheet. |
| Trade Hub header shows the old season | `Import!B1` still points at the old file, or fill `Import!B3`. |
| DBA data empty or `#REF!` | Click **Allow access** on Picks Data, Tier Settings and Teams Data. |
| Tier Maker "for management only" | The member has no role in `TM_ROLE_IDS`, or got the role after signing in (roles are read at sign-in, every 3 days: sign out and in). |
| Sheets tab says "Cannot open this sheet" | Share the sheet with the Google account that owns the Lineups Apps Script. |
| Site shows "Apps Script rejected the Worker key" | `GAS_SECRET` differs between the Worker and the Script Properties. |
