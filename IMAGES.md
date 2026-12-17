# Image support (fork)

This fork re-enables **inline article images** and an **EPUB cover image**, both
optimized for the Xteink X4's 480×800 e-ink screen.

## What it does

- **Cover image** — taken from the page's `og:image` / `twitter:image` meta tags
  (or the first photo of an X/Twitter thread) and made into a **portrait 480×800
  (3:5) cover** that matches the X4 screen. Portrait images fill the frame.
  Landscape images (almost every `og:image`) are *not* cropped: the whole picture
  spans the top of the cover with the article title and site set underneath, so
  the library thumbnail and sleep screen show the full image.
- **Inline images** — every `<img>` in the extracted article is:
  1. **resolved to its best source** — the largest useful `srcset` / `<picture>`
     candidate (≥800px wide where available), or the real URL behind lazy-load
     placeholders (`data-src`, `data-original`, …),
  2. **filtered** — avatars, logos, icons, tracking pixels and repeats of the same
     image are dropped,
  3. **downloaded** in the background (4 at a time; `<all_urls>` host permission
     allows cross-origin fetches). The article's site is sent as the `Referer`
     (origin only, via a temporary `declarativeNetRequest` rule) so hosts with
     hotlink protection serve the image, and a 401/403 is retried with your
     cookies, the way the page itself loaded it,
  4. **optimized** for e-ink — **grayscale** (with a slight gamma lift so photos
     aren't muddy), **fitted to 480×800** and re-encoded as baseline JPEG,
  5. **embedded** inside the EPUB (`OEBPS/images/imgN.jpg`) and the tag
     **rewritten** to the local copy.

  Why 480px: CrossPoint never upscales and shrinks larger images on the device
  with nearest-neighbour sampling, which looks jagged. An image that already fits
  the screen is drawn 1:1. Only JPEG, PNG and GIF decode on the X4, so an image
  that can't be re-encoded (e.g. SVG) is embedded only if it's already one of
  those, otherwise dropped.

- **Images Readability drops** — Readability keeps blocks by how much text they
  hold, so image-only blocks between paragraphs (photo essays, full-bleed
  figures) get thrown away. After extraction, the live page is walked in order
  and each dropped content image (≥200px wide) is put back after the last
  paragraph that made it into the article, with its caption. Only images between
  the article's first and last paragraphs count, so author photos and "related"
  thumbnails stay out.

- **Lead image** — Readability often leaves out the hero photo at the top of the
  page. If the extracted article has no images at all, the largest image near the
  top of the page (or else the `og:image`) is put back above the text.

## Where the code lives

| Concern | File |
|---|---|
| Fetch / grayscale / downscale / embed | `src/epub/image_utils.js` *(new)* |
| Cover + inline wiring into the build | `src/epub/epub_builder.js` |
| Manifest `<item>` entries + cover href + image CSS | `src/epub/epub_templates.js` |
| Capture cover, normalize lazy-loaded `<img>`, X/Twitter photos | `src/popup/modules/extraction_logic.js` |
| Load `image_utils.js` first | `manifest.json`, `src/background/service_worker.js` |

## Tuning

Edit `ImageUtils.config` in `src/epub/image_utils.js`:

```js
config: {
    grayscale: true,          // set false to keep colour (the X4 renders grey anyway)
    grayscaleGamma: 0.85,     // <1 lightens midtones (keeps pure black/white); 1 = no change
    maxWidth: 480,            // px; X4 screen width in portrait (the device never upscales)
    maxHeight: 800,           // px; one full screen
    minSide: 32,              // drop images thinner than this (dividers, spacers)
    minLongSide: 120,         // drop images smaller than this both ways (avatars, icons)
    coverSize: { width: 480, height: 800 }, // portrait cover frame, 3:5
    jpegQuality: 0.75,        // 0–1; lower = smaller files
    maxImages: 50,            // safety cap per article
    concurrency: 4,           // parallel downloads
    fetchTimeoutMs: 15000
}
```

- **Lighter images:** lower `grayscaleGamma` further (e.g. `0.8` or `0.75`) for a
  brighter look; raise toward `1` to keep them as-is.
- **Cover shape:** change `coverSize` (e.g. `{ width: 533, height: 800 }` for a 2:3
  cover).

## Important: download timing & WiFi

Images are fetched **at send time**, in the background service worker. Because the
extension must switch you to the X4 WiFi hotspot to upload, **stay on internet WiFi
until the EPUB is built** — i.e. press **Send** while still online. The build (with
image downloads) happens first, then the upload step uses the X4 hotspot. If an
image can't be fetched (paywalled, hotlink-protected, already offline) it's simply
skipped and the rest of the article still sends. If the first few downloads all
fail, the extension assumes you're already offline and skips the rest straight
away instead of waiting for each one to time out.

## How to load this fork

Test on desktop first (same codebase, easier to debug):

**Chrome / Edge**
1. `chrome://extensions` → enable **Developer mode**
2. **Load unpacked** → select this folder (the one with `manifest.json`)
3. Open an article, click the extension, **Send** / **Download EPUB**

**Firefox**
1. `about:debugging#/runtime/this-firefox`
2. **Load Temporary Add-on** → pick `manifest.json`

**Quetta (Android)** — the browser you use
1. Quetta **Settings → Extensions** → enable **Developer mode**
2. **Load unpacked** and point it at the extracted folder containing `manifest.json`
   (Quetta's extension support is in beta; if "Load unpacked" isn't available,
   zip this folder and use Quetta's add-from-file option, then select the folder
   after it unpacks.)
3. The forked **Send to X4** appears alongside / instead of the store version.

## How to verify the images are really embedded

An `.epub` is just a zip. After sending, grab the file and:

```bash
unzip -l "Your Article - ….epub"      # should list OEBPS/images/cover.jpg, img1.jpg, …
```

Open `OEBPS/content.opf` — each image has an `<item …/>` in `<manifest>`, and the
cover has `<meta name="cover" content="cover-image"/>`. Open `OEBPS/content.xhtml`
— every `<img>` points at `images/…`, not `http(s)://…`.
