# Onhand — landing site

Static landing page. No build step. This directory is self-contained:

- `index.html` — the landing page
- `privacy.html` — privacy policy URL for Chrome Web Store submission
- `terms.html` — terms of use for the extension and its hosted services
- `support.html` — support and troubleshooting page
- `404.html` — fallback page
- `style.css` — Ramaway Dawn (light by default; dark or auto via the `data-theme` attribute + theme toggle in nav, where auto follows `prefers-color-scheme`)
- `site.js` — Chrome Web Store URL, release metadata, analytics events, theme toggle persistence

Plus assets:

- `fonts/`        — New York + Ioskeley Mono (self-hosted, no CDN); see [Fonts](#fonts)
- `icons/`        — Onhand manicule favicon at 128/48 + source SVG
- `screenshots/`  — promo screenshot used in the hero

## Deploy

Upload the whole `website/` directory to any static host. Examples:

```sh
# Netlify
netlify deploy --prod --dir=website

# Vercel
vercel --prod website

# GitHub Pages — push website/ contents to a gh-pages branch
# Cloudflare Pages — point build output to ./website

# Or just a plain bucket:
aws s3 sync website/ s3://onhand-site/ --acl public-read
```

`404.html` is included at the root so most hosts pick it up automatically.

## What to customize

- **Store URL and live version:** `site.js`, the `ONHAND_STORE` values near the top of the file. These drive the Chrome Web Store links and the approved store version labels. Run `npm run website:sync-store` from the repository root to refresh the live store version from Google's update endpoint and bump the `site.js` cache busters, or `npm run website:check-store` to fail when the site is stale.
- **Automatic store sync:** `.github/workflows/sync-chrome-store-version.yml` runs every six hours and can be triggered manually from GitHub Actions. It commits only when the live Chrome Web Store version differs from the website.
- **Release version:** `site.js`, the `ONHAND_RELEASE.version` value near the top of the file. This drives the visible GitHub release version badges, the release ZIP filename, and the GitHub release/download URLs. Run `npm run website:sync-release` from the repository root to refresh the latest GitHub release and bump the `site.js` cache busters, or `npm run website:check-release` to fail when the site is stale.
- **IndexNow:** `.github/workflows/submit-indexnow.yml` runs on each push to `main` that changes a page. Once the live site serves the new version, it sends the changed sitemap pages to IndexNow, which Bing uses. Pushes made by the version sync workflows don't trigger it, since they only change cache busters. To send every sitemap page, trigger the workflow manually or run `npm run website:indexnow -- --all`; add `--dry-run` to print the list without sending it. The key file is the 32-character `.txt` file in this directory. The key is public by design: it proves ownership of the domain.
- **Automatic release sync:** `.github/workflows/sync-github-release-version.yml` runs every six hours and can be triggered manually from GitHub Actions. It commits only when the latest GitHub release differs from the website.
- **Markdown copies for AI agents:** every page except `404.html` has a generated Markdown twin (`index.md`, `support.md` and so on). `vercel.json` serves it at the page's usual URL when the request's `Accept` header includes `text/markdown`; the `.md` URLs themselves carry `X-Robots-Tag: noindex` so search engines index only the HTML. After editing a page, run `npm run website:sync-markdown` from the repository root. CI runs `npm run website:check-markdown`, which fails when a copy is stale.
- **Hero copy:** `index.html`, sections starting at `<h1 class="hero-h1">`.
- **Feature card text:** `index.html`, the four `<div class="feat">` blocks.
- **Add to Chrome link:** generated from `ONHAND_STORE.url` for elements with `data-onhand-store-link`.
- **In Firefox and Edge:** `site.js` relabels the install buttons "Add to Firefox" or "Add to Edge" and links them to that browser's store (`ONHAND_BROWSER_STORES`). Links to the visitor's own store elsewhere on the page ("Also on Firefox and Edge", the footer) point to the Chrome Web Store instead, and the homepage install steps name the visitor's store (`data-onhand-browser-name`, `data-onhand-store-name`, `data-onhand-other-browsers`). Text links that name the Chrome Web Store stay as they are. Other Chromium browsers (Brave, Opera, Vivaldi, Arc) keep the Chrome Web Store. A page about one browser pins its own links with `data-onhand-fixed-store="firefox"` (or `"edge"`) next to `data-onhand-store-link`: the Firefox guide's "Add to Firefox" buttons open Firefox Add-ons in every browser and count as `firefox_store_click`.
- **On phones and tablets:** phones can't install extensions, so `site.js` relabels the `data-onhand-store-link` buttons "Send to my computer" and opens the share sheet with a link tagged `utm_source=phone` (an email draft where sharing isn't available). Chromebooks keep the store buttons. Text links to the store stay as they are.
- **Open Graph image:** `<meta property="og:image">` — currently the attention screenshot. Replace with a 1200×630 dedicated card when you have one.

## Analytics events

The site uses Google Analytics 4 (`G-JQ159C5BGF`) and Umami. Custom conversion events are defined in `site.js` under `ONHAND_ANALYTICS` and fired to both backends with the same event name.

| Event name | Intent | Hook attribute | GA category |
|------------|--------|----------------|-------------|
| `chrome_store_click` | Chrome Web Store install | `data-onhand-store-link` | `install` |
| `firefox_store_click` | Firefox Add-ons install, from the install buttons in Firefox | `data-onhand-store-link` buttons, relabeled in Firefox | `install` |
| `edge_store_click` | Edge Add-ons install, from the install buttons in Edge | `data-onhand-store-link` buttons, relabeled in Edge | `install` |
| `download_zip_click` | Manual ZIP download / load unpacked | `data-onhand-release-download` | `release` |
| `github_source_click` | View repo / build from source | `data-onhand-source-link` | `source` |
| `sponsor_click` | Open GitHub Sponsors | `data-onhand-sponsor-link` | `support` |
| `demo_video_play` | Play the homepage demo video (loads the YouTube player) | `data-onhand-video` | `video` |
| `phone_share_click` | On a phone or tablet, send the site to your computer (share sheet, or an email draft); `result` is `shared`, `cancelled` or `mailto` | `data-onhand-store-link` buttons, relabeled on phones | `install` |

Tracked elements also receive `data-onhand-analytics-event` with the event name for inspection in DevTools.

Verify locally with `npm run website:verify-analytics`.

## Fonts

Three things keep a page from flashing a stand-in font before its own fonts arrive:

- **Font files are cached for a year.** `vercel.json` sends `Cache-Control: public, max-age=31536000, immutable` for `/fonts/`. Without it a browser asks the server about every font on each refresh and paints the stand-in font while it waits. The price: never change a font file in place. Give the new file a new name and update `style.css` and the preloads. The host sends the same header with the 404 for a missing file in `/fonts/`, so a browser that asked for a name before the file existed may keep that answer for a year: one more reason not to reuse a name.
- **Each page preloads the fonts of its first screen** with `<link rel="preload" as="font" type="font/woff2" crossorigin>` before the stylesheet. Every page uses New York and Ioskeley Mono regular and bold up there; the homepage and `404.html` also set italic New York in the heading. Leave out `crossorigin` and the browser fetches the font twice.
- **Ioskeley Mono comes in two files per face.** The `-latin` file (about 65 KB) holds Latin and the symbol blocks the site uses; the whole font (about 480 KB) is fetched only for a character outside those, through `unicode-range` in `style.css`. To make a `-latin` file again (needs `fonttools` and `brotli` from pip):

  ```sh
  pyftsubset website/fonts/IoskeleyMono-Regular.woff2 \
    --unicodes="U+0000-00FF,U+2000-206F,U+20AC,U+2122,U+2190-21FF,U+2300-23FF,U+25A0-27BF,U+FEFF,U+FFFD" \
    --flavor=woff2 --name-IDs='*' --name-languages='*' --no-recalc-timestamp \
    --output-file=website/fonts/IoskeleyMono-Regular-latin.woff2
  ```

  The `--unicodes` list is the `unicode-range` of the `-latin` rules in `style.css`, and the whole-font rules list every other range. If you change the list, change both sets of rules to match.

`npm run website:check-fonts` (also in CI) checks the files, the preloads and the cache rule.

## Asset replacement

If the brand mark changes, replace `icons/onhand-128.png` and `icons/onhand-48.png` (and the SVG). The CSS uses the unicode ☞ glyph for everything *except* the favicon and the small mark in the nav, so the rest of the page picks up symbol-font rendering automatically.

The promo screenshot can be swapped in `screenshots/promo/attention-screenshot.png` at any time — the page sizes it responsively.

Link previews (the `og:image` and `twitter:image` tags on every page) use `og-image.jpg`, a 1200×630 card. Keep a replacement at that size and under ~300 KB so messaging apps show it.

## License

Apache 2.0, same as the rest of the Onhand project. New York and Ioskeley Mono are bundled under their respective licenses (verify before public distribution if you're concerned).
