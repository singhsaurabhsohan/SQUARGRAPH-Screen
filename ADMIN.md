# Admin setup (watch.squargraph.com/admin/)

Sign-in is by a one-time 8-digit code emailed to a single admin address. Settings are saved by the site's worker straight to this repository, so nobody types a GitHub token in the browser.

## One-time setup in Cloudflare (Workers & Pages > axischronicle > Settings > Variables and Secrets)

| Name | Type | Value |
| --- | --- | --- |
| `ADMIN_EMAIL` | Text | The only address allowed to sign in |
| `ADMIN_SECRET` | Secret | A random string of 32+ characters (signs codes and sessions) |
| `GITHUB_TOKEN` | Secret | Fine-grained token, repository `SQUARGRAPH-Screen` only, Contents: Read and write, longest expiry offered (1 year). Put a reminder in your calendar to renew it. |
| `RESEND_API_KEY` | Secret | API key from resend.com (free plan is enough) |
| `MAIL_FROM` | Text, optional | e.g. `VARTA Admin <admin@your-verified-domain>`. Without it, mail is sent from Resend's test sender, which only delivers to the email that owns the Resend account. |

`keep_vars` is on, so redeploys keep these values.

Recommended: add a Cloudflare rate-limiting rule for `/api/admin/verify` and `/api/admin/request-code` (for example 10 requests per minute per IP).

## What the admin can do
- Hero slides: Automatic (latest 5 releases) with per-release cover, Watch link, button text and hide; or Manual slides with title, label, cover, link, button text, on/off and show-from/until dates.
- Autoplay on/off and seconds per slide.
- Media library: upload, browse, delete covers (stored in `assets/covers/`).
- History: load an earlier version of the settings into the editor.

Settings live in `assets/data/covers.json` and can still be edited by hand on GitHub.
