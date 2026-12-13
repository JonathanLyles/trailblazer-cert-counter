# Trailblazer Cert Counter

Counts the Salesforce certifications on public Trailblazer profiles.

- `public/index.html` is the browser app. At the top, a team summary (the Badge parade): every certification on the list stacked into a mountain of hexes coloured by cert family (Admin, Developer, Consultant, AI & Agentforce, Architect; anything unnamed counts as Admin). Up to 78 certs get one hex each; past that the mountain stays at 78 hexes and each is a slice of the team's certs. Hexes for certs earned in the last 30 days sparkle. Under it, stat cards (certifications, certified people, Agentblazers, last 30 days) and the Fresh badges wall: every cert earned in the last 30 days, newest first, with big cards for special moments (first cert ever, a round-number cert such as the 5th, 10th or 25th, and the first person on the list to earn that cert). The Filter button above the table opens the search box, quick chips (Agentblazers, earned in last 30 days, has certs, no certs yet) and the dropdowns and cert picker, and shows how many filters are on. Look up one handle, or upload an Excel (.xlsx) or CSV file of handles. The handle comes from a column named handle or profileId (or the first column); Leader, BU and email columns, if present, are added to the results as their own columns (with Leader and BU filter dropdowns), and only show when the file has them. Only the handle is looked up; a Name column is used only when Trailhead has no name for that person. Excel files are read in the browser by `public/xlsx.js`, with no library. The last uploaded list (handles plus any Name, LDR, BU and email) is remembered in that browser's local storage, never on the server: on a later visit, a panel under the drop zone names the file, counts the people and gives the date saved, and **Look up saved list** checks everyone again with fresh data (nothing is looked up until it's pressed). **Edit list** adds or removes people without a lookup, and **Forget saved list** clears it; uploading another file replaces it. Then then copy or download the results as CSV. Click a column header to sort; use the search box and the Employer, Role and Relationship dropdowns to filter. The Certifications picker filters to people holding any or all of the certs you tick; it lists every cert with how many people hold it, and "Active certifications only" leaves out expired ones. The totals line and the CSV cover only the rows shown. People with a cert in Maintenance Due get a "Next maintenance due" line under Show certifications, in bold red when it's under 7 days away. A Maintenance Due cert whose date has passed counts as expired, even before Trailhead marks it. The Agentblazer column shows each person's most recently earned Agentblazer level and its yearly edition (for example "Innovator 2026", with the date earned on hover); levels still in progress don't count. It sorts Legend, Innovator, Champion, and is in the CSV as AgentblazerStatus. The Recent certs button swaps the table for a list of every certification earned by the people shown, newest first, ten to a page with Newer/Older buttons, to celebrate recent passes; it follows the filters, shows LDR and BU when the list has them, and in that view Copy/Download CSV export the whole recent list. Press it again (All results) to go back. Some columns use short names (LDR = Leader, BU = Business Unit, Certs = Certifications), explained in a legend above the table and in a legend below the data in the CSV, after one blank line (select just the data block to sort or filter it in Excel). An uploaded file's leader column may be headed Leader or LDR. The Columns picker by the CSV buttons hides any column except Trailblazer; the choice is remembered in that browser, and the CSV always has every column. The page widens as far as the table needs (up to the screen width) so no column is cut off, and everything above the table lines up with it; on a smaller screen the table scrolls inside its box. The button by the title switches between light and dark mode; it starts with the device setting and remembers your choice in that browser. Its logic (file parsing, reply checks, CSV) is in `public/core.js`.
- `src/index.js` is a Cloudflare Worker that serves `public/` and answers `GET /api/profile?handle=<handle>` by relaying the lookup to Trailhead. The Agentblazer status is a separate query run alongside; if it fails, the certifications still come back and the status is left blank.
- `Get-TrailheadCerts.ps1` is the same lookup as a PowerShell script:
  `.\Get-TrailheadCerts.ps1 -Handles "handle1, handle2" | Export-Csv certs.csv -NoTypeInformation`

## Running it

- Locally: `npm run dev`, then open http://localhost:8787. `--use-system-ca` lets Node trust the Windows certificate store, which a corporate TLS proxy needs.
- Deploy: `npm run deploy` (runs `wrangler deploy`; needs a Cloudflare account). Live at https://trailblazer-cert-counter.trailblazer-cert-counter.workers.dev
  Behind the corporate TLS proxy, set `$env:NODE_OPTIONS = '--use-system-ca'` in PowerShell first, or wrangler fails with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`.

## Tests

- `npm test` runs the Worker and page tests offline. Every network reply is faked, including failures and timeouts, and timeouts run on a fake clock, so the suite takes well under a second.
- `npm run test:live` checks real lookups against Trailhead and salesforce.com. Set `$env:BASE_URL` to a running site (such as http://localhost:8787 or the workers.dev URL) to also check that its page and script load.
- `npm run test:browser` drives the real page in headless Edge against a running site (`BASE_URL`, default http://localhost:8787). It uploads the handle-list fixture (ten public Trailblazers), then sorts, filters and downloads the CSV, checks the CSV against the table, checks the layout at phone width, and checks the light/dark toggle (including that a saved dark choice applies before the first paint).

## Test guard

`scripts/test-guard.mjs` checks that every test passes and that no existing test was weakened to get there. It compares the tests against an approved baseline, `test/.test-baseline.json`: a removed, skipped or edited test, fewer assertions, a changed fixture or shared setup, or a dropped test file all need your sign-off.

- `npm run test:guard` runs the tests and reports anything that fails or differs from the baseline.
- `npm run test:baseline` shows what changed and, once you confirm, saves the current tests as the new baseline. It only runs in an interactive terminal and refuses while any test fails. Run it yourself after reviewing test changes; coding agents are blocked from running it.

`.claude/settings.json` runs the guard as hooks for Claude Code and GitHub Copilot in VS Code:

- before an edit, it blocks changes to the baseline, the guard scripts and the hook config;
- after an edit to `public/`, `src/`, `test/` or `package.json`, it reports failing tests and unapproved test changes;
- at the end of a turn, it stops the agent from finishing while tests fail (up to 3 times), and asks once for sign-off on test changes.

## Why the Worker

The data comes from `https://profile.api.trailhead.com/graphql`, the unofficial API behind the public profile pages. That API only accepts browser requests from `https://www.salesforce.com` (CORS), so the page can't call it directly. The Worker makes the call server-side, where CORS doesn't apply. The PowerShell script calls the API directly for the same reason.

The API is undocumented and can change without notice. Private profiles return no data.
