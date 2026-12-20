# Admin setup (watch.squargraph.com/admin/)

Sign-in is by a one-time 8-digit code emailed to the configured Owner or a listed Editor. Settings are saved by the site's worker straight to this repository, so nobody types a GitHub token in the browser.

## One-time setup in Cloudflare (Workers & Pages > axischronicle > Settings > Variables and Secrets)

| Name | Type | Value |
| --- | --- | --- |
| `ADMIN_EMAIL` | Text | The permanent Owner for the current configuration |
| `ADMIN_SECRET` | Secret | A random string of 32+ characters (signs codes and sessions) |
| `GITHUB_TOKEN` | Secret | Fine-grained token, repository `SQUARGRAPH-Screen` only, Contents: Read and write, longest expiry offered (1 year). Put a reminder in your calendar to renew it. |
| `RESEND_API_KEY` | Secret | API key from resend.com (free plan is enough) |
| `MAIL_FROM` | Text, optional | e.g. `VARTA Admin <admin@your-verified-domain>`. Without it, mail is sent from Resend's test sender, which only delivers to the email that owns the Resend account. |

`keep_vars` is on, so redeploys keep these values.

Recommended: add a Cloudflare rate-limiting rule for `/api/admin/verify` and `/api/admin/request-code` (for example 10 requests per minute per IP).

## What the admin can do
- Hero slides: Automatic (latest 5 releases) with per-release cover, Watch link, button text and hide; or Manual slides with title, label, cover, link, button text, on/off and show-from/until dates.
- Autoplay on/off and seconds per slide.
- Overview: video count, total views, top videos, current settings, quick links.
- Videos: hide any video from the whole site, pin up to 6 to the start of Latest.
- Series: create shows with seasons and episodes from your YouTube videos (cover, genre, year, description, publish on/off). Published series get a Series row on the home page and a page at /series/?s=name with Play, Resume and autoplay to the next episode.
- Site: announcement bar (message, link, dates), Instagram and Facebook links, turn sections off or rename their headings.
- Hero look: per-slide cover focus (top, centre, bottom) and text shade.
- Media library: upload, browse, delete covers (stored in `assets/covers/`).
- History: load an earlier version of the settings into the editor.

Settings live in `assets/data/covers.json` and can still be edited by hand on GitHub.

## Viewer accounts

Viewers sign in with an emailed one-time code (Account button in the site header). Their saved titles and viewing progress sync through the D1 database `varta-viewers` (binding `VIEWERS` in `wrangler.jsonc`). It uses the same `ADMIN_SECRET`, `RESEND_API_KEY` and `MAIL_FROM` values.

To let any viewer receive codes you must verify a sending domain in Resend (Domains > Add domain, then add the DNS records it shows in Cloudflare) and set `MAIL_FROM` to an address on it, for example `VARTA <hello@your-domain>`. Until then Resend only delivers to the email that owns the Resend account.

### Phase 3 release order

1. With the existing production Worker still active, apply the numbered `migrations/0001_viewer_profiles_and_ratings.sql` to the existing `varta-viewers` D1 database through your usual migration workflow. Applying the file twice is safe. It adds tables and triggers and leaves the existing tables and data in place.
2. Verify the migration and then merge the approved Phase 3 pull request. The new Worker falls back to the old viewer library while the new schema is unavailable. Existing account libraries initialize the default profile on its first use.
3. To roll back the application, revert the Phase 3 PR through the usual release workflow and retain the additive tables. The previous version reads its legacy viewer library, while newly created profiles and votes stay available for a later roll-forward.

Verified the 100,000-iteration PBKDF2 setting with `wrangler dev --local` (workerd) and a local D1 fixture. The profile edit endpoint set a PIN, rejected an incorrect PIN, and accepted the correct PIN and saved the edit.

Use owner-assigned India age ratings in the Series editor. A series rating applies to its episodes unless an episode or individual title has its own owner-assigned rating. A restricted profile treats unrated titles as restricted. For a standalone video, the catalogue's optional `titles[].rating` accepts `U`, `UA 7+`, `UA 13+`, `UA 16+`, and `A`.

### Phase 4 PR 1 release order

1. Apply `migrations/0002_admin_roles_and_audit.sql` manually to `varta-viewers` before merging the PR. Use `wrangler d1 execute varta-viewers --remote --file migrations/0002_admin_roles_and_audit.sql`. The file is safe to apply more than once. The Worker checks the tables directly. Later migrations begin at `0003`.
2. The configured `ADMIN_EMAIL` keeps access to the existing dashboard before the migration. The dashboard shows a setup message until the new tools are available. As Owner, add or revoke up to 10 Editors. Editors request their own email codes and have read-only access to content. The Owner remains controlled by `ADMIN_EMAIL`.
3. To roll back, revert the application PR and retain the additive tables. The previous dashboard uses Owner-only sign-in.

Admin code requests return a generic result. Once the migration is applied, each address has a limit of 30 requests per UTC minute and 10 deliveries per UTC hour, subject to Resend's existing account limits. After 300 requests in a UTC minute, the Worker stops recording counters for unlisted addresses for the rest of the minute. The Owner and Editors still use their own budgets. Each valid sign-in challenge allows up to 10 code checks before it expires.

The Owner can find an account by its exact email, export its data directly to the browser, or delete one account after typing the full email. The Owner's export contains viewer account, library, profile, and rating data and omits PIN hashes, codes, and session data. The delete and its audit event commit in the same D1 transaction.

Audit records retain masked emails, purpose-keyed HMAC identifiers, timestamps, actions, and outcomes. Ordinary entries expire after 90 days. Viewer export and deletion entries expire after 12 months. Expired entries are hidden from the audit screen and purged in batches when new activity is recorded.

### Phase 4 PR 2 release order

1. Apply `migrations/0003_analytics_daily.sql` manually to `varta-viewers` before merging. Run `wrangler d1 execute varta-viewers --remote --file migrations/0003_analytics_daily.sql`. The SQL is additive and can be applied more than once. Existing playback and admin tools work before this migration.
2. In the Owner's Overview, select 7, 30, or 90 days (including today, IST) and use **Download CSV** for the same date range. The views and watch time are approximate VARTA playback totals. A view counts after five seconds of measured foreground playback. New registered accounts counts current accounts created in the selected period. YouTube feed totals are displayed separately.
3. The Worker adds a daily Cron Trigger at `30 18 * * *` UTC (midnight IST). The scheduled handler deletes totals outside the 90-day window and write budgets from previous days.
4. To roll back, revert the collector and Overview changes, retain the additive schema, and keep the scheduled cleanup handler and cron active until the last analytics rows expire. Remove the cron and the analytics rate-limit binding when the retention period is complete.

Analytics uses the existing free services. The ingestion limit is 6,500 accepted batches per IST day across the site, or up to 19,500 D1 row writes. Each title gets at most 750 batches per day so one title cannot consume the shared budget. The collector discards excess updates without retrying. The Worker also limits requests in memory per visitor and title, and applies a coarse location-level ceiling when the rate-limit binding is available. Playback continues during quota or feed outages.
