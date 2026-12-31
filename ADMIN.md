# Admin setup (watch.squargraph.com/admin/)

Sign-in is by a one-time 8-digit code emailed to the configured Owner or a listed Editor. The Owner saves settings to a private draft and publishes an approved revision to GitHub through the Worker.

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
- Hero slides: Automatic (latest 5 releases) with per-release cover, Watch link, button text and hide; or Manual slides with a title for assistive technology, cover, link, button text, on/off and show-from/until dates.
- Autoplay on/off and seconds per slide.
- Overview: video count, total views, top videos, current settings, quick links.
- Videos: hide any video from the whole site, pin up to 6 to the start of Latest.
- Series: create shows with seasons and episodes from your YouTube videos (cover, genre, year, description, publish on/off). Published series get a Series row on the home page and a page at /series/?s=name with Play, Resume and autoplay to the next episode.
- Site: announcement bar (message, link, dates), Instagram and Facebook links, turn sections off or rename their headings.
- Hero look: per-slide cover focus (top, centre, bottom).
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

### Phase 4 PR 3a release order

1. Apply `migrations/0004_drafts_and_publishing.sql` before merging. Run `wrangler d1 execute varta-viewers --remote --file migrations/0004_drafts_and_publishing.sql` manually. The SQL is additive and idempotent. The dashboard permits live reads and shows a publishing setup message before this migration.
2. Save a draft, open its private preview, and approve the revision in the same Owner session. The server records a keyed session identifier and revision content hash for 24 hours. Each edit requires a new preview and approval. **Publish now** sends the approved settings, catalogue and artwork in one commit. The new commit must be a direct child of the previewed live commit. If main changes, rebase and review the complete draft again before approving it.
3. **Restore as draft** opens a historical version for review. **Restore previous live version** is the emergency action in Publishing. It requires confirmation and creates a new commit that restores the managed settings, catalogue and cover files from the previous live version. GitHub publication and the live site build are separate steps.
4. For rollback, retain the additive D1 tables and the retention cleanup until outstanding records expire. Keep direct publishing disabled if reverting to a version of the dashboard that predates drafts. To recover already-published content, use a separately reviewed repository revert of the publication commit.

The existing `GITHUB_TOKEN` must be scoped to `singhsaurabhsohan/SQUARGRAPH-Screen` with **Contents: Read and write** on a fine-grained token. Git Data API ref, tree, blob and commit reads need Contents read. Creating blobs, trees and commits and pushing the branch need Contents write. The Worker checks that the prepared commit’s sole parent matches the current live SHA, then updates the ref through GitHub’s Git Data REST API with `force: false`. A 422 clears the draft approval and requires a fresh preview and approval. The REST endpoint enforces fast-forward ancestry. Preventing force pushes on main preserves the preflight check’s protection against competing publications. Main branch rules must permit the token's GitHub identity to push. These calls do not need Pull requests or Workflows access. If GitHub refuses access, the dashboard shows a token or branch permission error and retains the draft and prepared commit for retry.

An exact preview uses draft content and staged artwork. It continues to display the public YouTube feed for automatic sections. Staging accepts WebP up to 1 MiB per image and 10 MiB across at most 50 staged images. Each draft can include up to 12 artwork additions and 12 removals to fit the Worker subrequest budget. The daily retention run at midnight IST purges expired receipts, drafts older than 90 days that lack active approval, and unreferenced staged artwork after 30 days. Approved revisions keep their staged artwork until approval is cleared or publication completes. The newest revisions are kept within the 50-revision, 512 KiB-per-revision cap. PR 3a reuses the existing analytics cron for draft housekeeping.

### Phase 4 PR 3b release order

1. Apply `migrations/0005_scheduled_publishing.sql` manually to `varta-viewers` before merging. Use `wrangler d1 execute varta-viewers --remote --file migrations/0005_scheduled_publishing.sql`. The SQL is additive and idempotent. Without it, scheduling shows a setup message and immediate publishing remains available.
2. Preview and approve a draft, then schedule it 10 minutes to 60 days ahead. Publishing shows the same instant in IST and UTC. One schedule can wait at a time. A pending schedule blocks immediate publication and live recovery. Cancel it to unlock those controls. **Pause scheduled publishing** holds future claims without removing the scheduled revision. A ref update already underway can finish.
3. The single Worker cron now runs every five minutes. When due, the Worker compares the scheduled base’s settings, catalogue and cover tree with the current head. Unrelated changes stay in place. Any managed change returns the schedule to **Needs review** and requires a fresh preview and approval. Published content appears on the site when its build finishes.
4. The Owner receives one failure notice for an unresolved publication or a managed-content conflict. The dashboard shows email delivery state. The Worker records pending before delivery and uses the same Resend idempotency key for up to three attempts. The Worker reuses the first available daily run for analytics and draft retention at or after midnight IST.

For rollback, pause and cancel the pending schedule and let any in-flight publication settle first. Roll back the Worker and restore the previous midnight trigger, keeping the additive D1 tables. Restore published content through the usual reviewed recovery path.

## Homepage and hero builders

Use **Homepage** to reorder built-in and custom rows by dragging or using the Move buttons, and to show or hide rows. Each custom row supports up to 30 references to recent uploads, published series, or public playlists. A layout can have up to 12 custom rows and must fit within the existing 512 KB revision cap. Hidden or unavailable titles and titles blocked by a viewer’s profile are omitted. Use **Homepage** to add, remove or order up to six pins in Latest. You can also pin from **Videos**.

Use **Hero slides** to configure a trailer and optional display start and end times for each slide. Trailer IDs must be embeddable VARTA uploads in the current feed when first saved. The cover remains visible whenever a muted trailer preview is unavailable. Display times are entered in IST and evaluated with the visitor’s clock. For a server-controlled go-live target, use **Scheduled publishing** from PR 3b. The Worker checks schedules every five minutes, and the public site reflects the release after its build finishes.

Save the draft before using **Publishing → Preview width → Open device preview**. Mobile, tablet and desktop preview widths are 320, 768 and 1440 pixels. The Owner’s private preview shows the selected saved revision and records its receipt for approval. Use **Open private preview** to review it in its own tab. PR 4a uses the existing publishing migrations and feed configuration.

## Series builder and playlist import

Use **Series** to add seasons and episodes. Drag their handles or use the Move buttons to order them. An episode can also move to another season. Each series needs unique season and episode number pairs. A new season is saved when it has an episode. Use **Save draft**, then review the saved revision in Publishing before approval.

In **Cloudflare → Workers & Pages → axischronicle → Settings → Variables and Secrets**, select **Production**, click **Add**, choose **Secret**, and save a key restricted to **YouTube Data API v3** as `YOUTUBE_API_KEY`. Use the Google Cloud project where the API is enabled. Manual series editing works when this secret is missing.

Save the series and open **Import YouTube playlist**. Paste a playlist ID or link, choose a season, and review the eligible VARTA videos. The review shows when it reached the four-page limit and flags episodes already in this or another series. Only the selected episodes are appended. Existing episodes in the target series keep their titles, ratings and numbers. A review expires after 15 minutes and must be repeated if the working revision changes. The Worker caches lookups for an hour and allows 20 uncached lookups per UTC day.

## Social publishing

**Social publishing** is available to the Owner in `/admin/#social`. **Overview** counts the latest publications in each delivery state and shows which channels have credentials. **Activity** filters that same history by title, platform and outcome. Use **New post** to preview a local MP4, add a title and caption, select destinations and review each platform’s visibility before sending. The dashboard accepts up to **2 GB** (2,000,000,000 bytes) for YouTube and Facebook Page video. Up to **90 MB**, a single browser upload can stream to YouTube, Instagram Reels, and Facebook Reels. Above 90 MB, the browser sends resumable chunks to YouTube and to Facebook Page video independently, using the same selected file. Meta's Instagram Reels API caps files at 300 MB. Use a separate export at or below the dashboard's 90 MB limit for Instagram Reels or Facebook Reels.

Each destination can override the caption. YouTube requires an audience selection and defaults to Private. Meta posts are sent to the configured Page and professional account for public posting. Keep the tab open while uploading. If a large transfer is interrupted, open its publication, choose the original MP4, and select **Retry or resume uploads** within 24 hours. YouTube confirms its last accepted byte before retrying an uncertain range. If Facebook cannot confirm an interrupted range, retrying starts a new unpublished transfer. A failed or unclear final submission may require review on the destination before posting again. The Worker retains no video copy and accepts up to 15 new publications over 24 hours.

- Apply `migrations/0006_social_publications.sql` to the existing `varta-viewers` D1 database before deployment. The migration is additive and idempotent. Owner sign-in and the other admin tools still work before it runs.
- For YouTube, use a **separate** Google OAuth project/client and authorize `https://www.googleapis.com/auth/youtube.upload` with offline access for the VARTA YouTube channel. Set `VARTA_UPLOAD_CLIENT_ID`, `VARTA_UPLOAD_CLIENT_SECRET`, and `VARTA_UPLOAD_REFRESH_TOKEN` as Cloudflare secrets. Keep the viewer OAuth project and `GOOGLE_CLIENT_*` settings separate. Test that authorization selected the intended channel. Google may restrict videos uploaded by an unaudited API project to Private until that project passes its audit. An OAuth project in Testing can also issue short-lived refresh credentials.
- For Meta, use Facebook Login for Business and authorize the Facebook Page and its linked Instagram professional account. For the Page, configure `VARTA_SOCIAL_FACEBOOK_PAGE_ID` and a Facebook Page access token in `VARTA_SOCIAL_META_PAGE_TOKEN`. The app needs the Page roles and permissions for Page video and Reels publishing, including `pages_manage_posts` and `pages_read_engagement`. To publish to Instagram, also set `VARTA_SOCIAL_INSTAGRAM_ID` to the linked Instagram professional account ID. The token also needs `instagram_basic` and `instagram_content_publish`. The Page discovery step may need `pages_show_list`. Meta access level and app review requirements depend on the account and app configuration. `VARTA_SOCIAL_GRAPH_VERSION` defaults to `v24.0`.
- To obtain the YouTube refresh credential, add `https://developers.google.com/oauthplayground` to the upload client's redirect URIs. In Google's OAuth Playground settings, choose **Use your own OAuth credentials**, select **Offline**, authorize the upload scope with the intended channel, and exchange the authorization code. Save the resulting refresh token in Cloudflare as `VARTA_UPLOAD_REFRESH_TOKEN`. For Meta setup, use your approved Meta app to obtain a Page token for the correct Page and look up its linked professional Instagram account. Enter provider credentials only on their official authorization pages and in the Worker’s Cloudflare settings. [Google OAuth Playground](https://developers.google.com/oauthplayground/) · [Meta access tokens](https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived/)
- Instagram processing and automatic submission reuse the existing five-minute Worker cron. A result marked **Accepted by platform** means the platform returned a valid receipt. Processing and public availability can still be pending. **Needs review** means VARTA could not determine whether publishing completed. Check the destination before submitting again. The retry control skips accepted and uncertain destinations.
- D1 keeps submission metadata and results for 30 days. Unfinished resumable session records, including encrypted upload references and byte ranges, are removed after 24 hours or when the platform confirms the submission. The midnight UTC cron run deletes expired publication records. Removing authentication secrets stops new uploads. Delete any completed posts on their destination platforms if a publication needs to be recalled.

[YouTube upload requirements](https://developers.google.com/youtube/data/reference/rest/v3/videos/insert) · [Instagram content publishing](https://developers.facebook.com/documentation/instagram-platform/content-publishing) · [Facebook Reels publishing](https://developers.facebook.com/documentation/video-api/guides/reels-publishing) · [Facebook Page video API](https://developers.facebook.com/docs/graph-api/reference/page/videos/) · [Instagram Reels specifications](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media/)
