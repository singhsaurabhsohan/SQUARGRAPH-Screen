# SQUARGRAPH™ Screen

A video home for AxisChronicle, Stargazing Lens and Verveaevum at `watch.squargraph.com`. The homepage features the newest playable release, and each channel has separate browsable rows for videos and playlists on both the homepage and its dedicated page.

The static pages load `/api/uploads`, which connects by each channel’s stable YouTube ID and returns public profile information, recent public uploads, public playlists and YouTube view counts. The browser checks for updates every five minutes while visible. Each card opens YouTube's own player, with playback initiated inside the player. Owner analytics are available in YouTube Studio.

Cloudflare serves the production pages and redirects `/api/uploads` to the existing Vercel function. The function allows browser requests from `watch.squargraph.com`. Vercel redirects the former public page paths to `watch.squargraph.com`. Its `/api/uploads` endpoint remains available on `axischronicle.vercel.app`. For an official API data source, set the server-only `YOUTUBE_API_KEY` to a key restricted to YouTube Data API v3. If the key is absent or channel discovery fails, the function uses YouTube's public channel pages and Atom uploads feeds. Transient upstream failures retain recent results when available and otherwise show a channel link for updates. The retained AxisChronicle production archive below is independent of the YouTube feed.

## Local preview

Serve the repository root to inspect the static pages. Use `vercel dev` to also run the live feed endpoint locally. This includes making upstream YouTube requests.

## AxisChronicle production archive



These files are copied **unchanged** from the `squargraph-site` repo. Do not edit them here; re-copy them when the main site changes.

| Copied file | Purpose |
| :--- | :--- |
| `fonts/` | Satoshi 400 / 500 / 700 |
| `assets/css/tokens.css`, `base.css`, `layout.css`, `components.css`, `animations.css` | Tokens, reset, nav, footer, buttons, forms |
| `assets/css/pages/home.css`, `home-studio.css`, `home-hero-v2.css`, `home-accent-consistency.css` | Homepage hero, section system, nav-over-hero |
| `assets/css/site-refresh.css`, `form-system.css` | Final palette overrides, footer, form system |
| `logo-g-v2.webp`, favicons, founder portrait | Brand assets |

Files specific to AxisChronicle:

| File | Purpose |
| :--- | :--- |
| `assets/css/axis.css` | Player, library, reader drawer, archive. Uses only SQUARGRAPH tokens. |
| `assets/js/site-nav.js` | Nav behaviour (extracted from the main site's `core.js`) |
| `assets/js/footer-map.js` | Footer "Business profile" block (extracted from the main site's `config.js`; no keys) |
| `assets/js/cinema-engine.js` | 8-second panel player, room tone, library, reader |
| `assets/data/library.json` | Everything published: films, stories, articles |
| `assets/data/baribari-panels.json`, `characters.json` | Production archive for BARIBARI |

Navigation and footer markup match `components/navigation.html.reference` and `components/footer.html.reference` on the main site, with absolute `https://squargraph.com/...` links. Two additions: a "Chronicle" item in the nav and an "AxisChronicle" link in the footer's Ecosystem column.

## Publishing new AxisChronicle work

See `CONTENT_UPDATE_GUIDE.md` for the retained production archive. Public YouTube uploads are discovered automatically from the configured channel.
