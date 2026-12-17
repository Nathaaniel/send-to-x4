/**
 * Image Utils
 * Fetches, optimizes, and embeds images into EPUBs.
 *
 * Runs in the background service worker (Chrome MV3) / background page (Firefox),
 * which has the <all_urls> host permission, so cross-origin image fetches are allowed.
 *
 * For the Xteink X4 (480x800, 4.3" e-ink) images are converted to grayscale and
 * pre-sized to the screen width. CrossPoint never upscales and shrinks oversized
 * images with nearest-neighbour sampling, so an image that already fits renders
 * 1:1 and stays sharp. Only JPEG, PNG and GIF decode on the device; anything else
 * that cannot be re-encoded here is dropped rather than embedded as a broken image.
 */
const ImageUtils = {
    config: {
        grayscale: true,
        grayscaleGamma: 0.85, // <1 lightens midtones (keeps pure black/white); 1 = no change
        maxWidth: 480,       // px, X4 screen width in portrait; the device never upscales
        maxHeight: 800,      // px, one full screen
        minSide: 32,         // drop images thinner than this (dividers, spacers)
        minLongSide: 120,    // drop images smaller than this on both axes (avatars, icons, logos)
        coverSize: { width: 480, height: 800 }, // portrait cover, 3:5 to match the X4 screen
        jpegQuality: 0.75,
        maxImages: 50,       // safety cap on embedded images per article
        concurrency: 4,      // parallel image downloads
        fetchTimeoutMs: 15000
    },

    /** True if we can decode + re-encode images in this context. */
    canProcess() {
        return typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function';
    },

    /**
     * Convert a 2D canvas context to grayscale in place (Rec. 601 luma),
     * with an optional gamma lift (config.grayscaleGamma < 1) to lighten midtones.
     */
    applyGrayscale(ctx, w, h) {
        const gamma = this.config.grayscaleGamma || 1;
        let lut = null;
        if (gamma !== 1) {
            lut = new Uint8Array(256);
            for (let i = 0; i < 256; i++) {
                lut[i] = Math.round(255 * Math.pow(i / 255, gamma));
            }
        }
        const imgData = ctx.getImageData(0, 0, w, h);
        const d = imgData.data;
        for (let i = 0; i < d.length; i += 4) {
            let lum = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
            if (lut) lum = lut[lum];
            d[i] = d[i + 1] = d[i + 2] = lum;
        }
        ctx.putImageData(imgData, 0, 0);
    },

    /**
     * Identify an image from its first bytes. Servers routinely send the wrong
     * Content-Type (or WebP/AVIF to anything that looks like Chrome), so the
     * blob's own type can't be trusted.
     * @returns {Promise<string|null>} media type, or null if not a format we know
     */
    async sniffType(blob) {
        const b = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
        const ascii = (from, to) => String.fromCharCode(...b.subarray(from, to));
        if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
        if (ascii(1, 4) === 'PNG') return 'image/png';
        if (ascii(0, 3) === 'GIF') return 'image/gif';
        if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
        if (ascii(4, 8) === 'ftyp') return 'image/avif';
        return null;
    },

    /**
     * Embed the original bytes unchanged (used when canvas processing is unavailable).
     * Only formats CrossPoint can decode are kept; WebP, AVIF and SVG are dropped.
     */
    async rawResult(blob) {
        const mediaType = await this.sniffType(blob);
        const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif' }[mediaType];
        if (!ext) throw new Error('unsupported format for the X4: ' + (mediaType || blob.type || 'unknown'));
        return { blob, mediaType, ext };
    },

    /**
     * Fetch a URL (http/https/data:) and return its Blob, or throw.
     * Cookies are left out unless the server refuses the image (401/403), in which
     * case it's retried with them, as the page itself would have loaded it.
     */
    async fetchBlob(url) {
        const attempt = async (credentials) => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), this.config.fetchTimeoutMs);
            try {
                return await fetch(url, { signal: controller.signal, credentials });
            } finally {
                clearTimeout(timer);
            }
        };

        let resp = await attempt('omit');
        if (resp.status === 401 || resp.status === 403) resp = await attempt('include');
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const blob = await resp.blob();
        if (!blob || blob.size === 0) throw new Error('empty body');
        return blob;
    },

    REFERER_RULE_ID: 4201,

    /**
     * Run a task with the article's site sent as the Referer on this extension's
     * own requests. Background fetches carry no Referer, so image hosts with
     * hotlink protection refuse them; a browser showing the page would send its
     * origin, so that's what is sent here (origin only, never the full URL).
     * Needs declarativeNetRequest; without it the task just runs as before.
     * @param {string} pageUrl
     * @param {() => Promise<T>} task
     * @returns {Promise<T>}
     * @template T
     */
    async withReferer(pageUrl, task) {
        const api = (typeof browser !== 'undefined' && browser.declarativeNetRequest) ? browser
            : (typeof chrome !== 'undefined' ? chrome : null);
        const dnr = api && api.declarativeNetRequest;
        let origin = null;
        try { origin = new URL(pageUrl).origin; } catch (e) { /* no page URL */ }
        if (!dnr || !dnr.updateSessionRules || !origin || origin === 'null') return task();

        const id = this.REFERER_RULE_ID;
        try {
            await dnr.updateSessionRules({
                removeRuleIds: [id],
                addRules: [{
                    id,
                    priority: 1,
                    action: {
                        type: 'modifyHeaders',
                        requestHeaders: [{ header: 'referer', operation: 'set', value: origin + '/' }]
                    },
                    condition: {
                        initiatorDomains: [new URL(api.runtime.getURL('')).host],
                        resourceTypes: ['xmlhttprequest', 'image', 'other']
                    }
                }]
            });
        } catch (e) {
            console.warn('[ImageUtils] could not set Referer rule:', e.message);
            return task();
        }

        try {
            return await task();
        } finally {
            await dnr.updateSessionRules({ removeRuleIds: [id] }).catch(() => {});
        }
    },

    /** Draw a bitmap onto a white canvas (e-ink has no alpha) and grayscale it. */
    drawFlattened(bitmap, cw, ch, dx, dy, dw, dh) {
        const canvas = new OffscreenCanvas(cw, ch);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, cw, ch);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bitmap, dx, dy, dw, dh);
        return { canvas, ctx };
    },

    async encode(canvas) {
        const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: this.config.jpegQuality });
        return { blob: out, mediaType: 'image/jpeg', ext: 'jpg' };
    },

    /**
     * Optimize an image Blob for e-ink: fit within maxWidth x maxHeight, grayscale,
     * JPEG re-encode. Throws for icons/avatars/spacers so the caller drops them.
     * @returns {Promise<{ blob: Blob, mediaType: string, ext: string }>}
     */
    async processBlob(blob, opts = {}) {
        const cfg = { ...this.config, ...opts };

        if (!this.canProcess()) return this.rawResult(blob);

        let bitmap;
        try {
            bitmap = await createImageBitmap(blob);
        } catch (e) {
            // Undecodable here (e.g. SVG in a worker): keep it only if the X4 can read it.
            return this.rawResult(blob);
        }

        try {
            const w = bitmap.width, h = bitmap.height;
            if (Math.min(w, h) < cfg.minSide || Math.max(w, h) < cfg.minLongSide) {
                throw new Error(`too small (${w}x${h}), likely an icon or avatar`);
            }

            const scale = Math.min(1, cfg.maxWidth / w, cfg.maxHeight / h);
            const ow = Math.max(1, Math.round(w * scale));
            const oh = Math.max(1, Math.round(h * scale));

            const { canvas, ctx } = this.drawFlattened(bitmap, ow, oh, 0, 0, ow, oh);
            if (cfg.grayscale) this.applyGrayscale(ctx, ow, oh);
            return await this.encode(canvas);
        } finally {
            if (bitmap.close) bitmap.close();
        }
    },

    /**
     * Wrap text into at most maxLines lines that fit maxWidth, ellipsizing the last.
     */
    wrapText(ctx, text, maxWidth, maxLines) {
        const words = String(text).split(/\s+/).filter(Boolean);
        const lines = [];
        let line = '';
        for (let i = 0; i < words.length; i++) {
            const candidate = line ? line + ' ' + words[i] : words[i];
            if (ctx.measureText(candidate).width <= maxWidth || !line) {
                line = candidate;
                continue;
            }
            lines.push(line);
            line = words[i];
            if (lines.length === maxLines) {
                line = '';
                const last = lines[maxLines - 1];
                lines[maxLines - 1] = last.replace(/\s*\S*$/, '') + '…';
                return lines;
            }
        }
        if (line) lines.push(line);
        return lines;
    },

    /**
     * Optimize an image for use as the EPUB cover, as a portrait 480x800 page.
     *
     * Portrait images fill the frame. Landscape images (nearly every og:image) are
     * not cropped to a sliver: they span the full width at the top, with the title
     * and site set underneath, so the whole picture is visible in the library and
     * on the sleep screen.
     * @param {Blob} blob
     * @param {{ title?: string, site?: string }} meta
     * @returns {Promise<{ blob: Blob, mediaType: string, ext: string }>}
     */
    async processCover(blob, meta = {}) {
        const cfg = this.config;

        if (!this.canProcess()) return this.rawResult(blob);

        const bitmap = await createImageBitmap(blob);
        try {
            const w = bitmap.width, h = bitmap.height;
            if (w < 2 || h < 2) throw new Error('cover image too small');

            const tw = cfg.coverSize.width, th = cfg.coverSize.height;
            const fillCrop = async () => {
                const scale = Math.max(tw / w, th / h);
                const sw = w * scale, sh = h * scale;
                const { canvas, ctx } = this.drawFlattened(bitmap, tw, th, (tw - sw) / 2, (th - sh) / 2, sw, sh);
                if (cfg.grayscale) this.applyGrayscale(ctx, tw, th);
                return this.encode(canvas);
            };

            // Portrait (or nothing to caption it with): scale to fill, centre-crop.
            if (w / h <= 0.8 || !meta.title) return await fillCrop();

            try {
                return await this.composeLandscapeCover(bitmap, meta);
            } catch (e) {
                console.warn('[ImageUtils] titled cover failed, cropping instead:', e.message);
                return await fillCrop();
            }
        } finally {
            if (bitmap.close) bitmap.close();
        }
    },

    /** Landscape cover: full-width picture on top, title and site below. */
    async composeLandscapeCover(bitmap, meta) {
        const cfg = this.config;
        const w = bitmap.width, h = bitmap.height;
        const tw = cfg.coverSize.width, th = cfg.coverSize.height;
        const imgH = Math.min(Math.round(tw * h / w), Math.round(th * 0.55));
        const imgW = Math.round(imgH * w / h);
        const { canvas, ctx } = this.drawFlattened(bitmap, tw, th, (tw - imgW) / 2, 0, imgW, imgH);

        const pad = 32;
        const textWidth = tw - pad * 2;
        const siteSize = 20;
        const titleTop = imgH + pad;
        const titleBottom = th - pad - (meta.site ? siteSize + 16 : 0);

        ctx.fillStyle = '#000000';
        ctx.textBaseline = 'top';
        let size = 44, lines = [];
        for (; size >= 26; size -= 2) {
            ctx.font = `bold ${size}px Georgia, "Times New Roman", serif`;
            const maxLines = Math.floor((titleBottom - titleTop) / (size * 1.2));
            lines = this.wrapText(ctx, meta.title, textWidth, maxLines);
            if (!lines[lines.length - 1].endsWith('…')) break;
        }
        size = Math.max(size, 26); // loop overshoots by one step when nothing fits
        lines.forEach((line, i) => ctx.fillText(line, pad, titleTop + i * size * 1.2));

        if (meta.site) {
            ctx.font = `${siteSize}px Georgia, "Times New Roman", serif`;
            ctx.fillStyle = '#444444';
            ctx.fillText(meta.site, pad, th - pad - siteSize);
        }

        if (cfg.grayscale) this.applyGrayscale(ctx, tw, th);
        return await this.encode(canvas);
    },

    /** Fetch + optimize a single remote image. Returns null on failure. */
    async prepareRemoteImage(url, opts = {}) {
        try {
            const blob = await this.fetchBlob(url);
            return await this.processBlob(blob, opts);
        } catch (e) {
            console.warn('[ImageUtils] skipping image:', url, '-', e.message);
            return null;
        }
    },

    /**
     * Render a QR code for a URL as a PNG. CrossPoint can't draw inline SVG, so the
     * code has to be a real image. Modules are whole pixels so it stays crisp at the
     * native size the X4 draws it at (~170-200px).
     * @returns {Promise<Blob|null>}
     */
    async renderQrPng(url) {
        if (typeof qrcode === 'undefined' || !url || !this.canProcess()) return null;
        try {
            const qr = qrcode(0, 'L'); // type 0 = auto-pick smallest version
            qr.addData(url);
            qr.make();
            const count = qr.getModuleCount();
            const margin = 4; // quiet zone, in modules
            const scale = Math.max(2, Math.floor(200 / (count + margin * 2)));
            const size = (count + margin * 2) * scale;

            const canvas = new OffscreenCanvas(size, size);
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, size, size);
            ctx.fillStyle = '#000000';
            for (let r = 0; r < count; r++) {
                for (let c = 0; c < count; c++) {
                    if (qr.isDark(r, c)) ctx.fillRect((c + margin) * scale, (r + margin) * scale, scale, scale);
                }
            }
            return await canvas.convertToBlob({ type: 'image/png' });
        } catch (e) {
            console.warn('[ImageUtils] QR rendering failed:', e.message);
            return null;
        }
    },

    /** Fetch + shape a remote image into a portrait cover. Returns null on failure. */
    async prepareRemoteCover(url, meta = {}) {
        try {
            const blob = await this.fetchBlob(url);
            return await this.processCover(blob, meta);
        } catch (e) {
            console.warn('[ImageUtils] failed to prepare cover:', url, '-', e.message);
            return null;
        }
    },

    // --- HTML <img> helpers (string-based; the service worker has no DOM) -----

    getAttr(tag, name) {
        const m = tag.match(new RegExp('\\s' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\')', 'i'));
        if (!m) return null;
        return m[2] !== undefined ? m[2] : m[3];
    },

    resolveUrl(src, baseUrl) {
        try { return new URL(src, baseUrl).href; } catch (e) { return src; }
    },

    decodeEntities(s) {
        return s ? s.replace(/&amp;/g, '&').replace(/&#0*38;/g, '&').replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'") : s;
    },

    escapeAttr(s) {
        return String(s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    },

    /**
     * Find every <img> in the body, download + optimize each, write it into the zip,
     * and rewrite the tag to point at the embedded local file.
     *
     * The extractor has already picked the best source for each image and put it in
     * src. Downloads run in parallel; duplicate URLs are stored once and shown once.
     * Images that fail to load or are too small to be content are dropped. If the
     * first few downloads all fail the network is assumed to be gone (e.g. already
     * on the X4 hotspot) and the rest are skipped instead of each timing out.
     *
     * @param {string} body - article HTML (with absolute or resolvable img src)
     * @param {string} baseUrl - page URL, used to resolve relative src
     * @param {JSZip} zip - the EPUB zip being built
     * @returns {Promise<{ body: string, images: Array<{id,href,mediaType}> }>}
     */
    async embedBodyImages(body, baseUrl, zip) {
        if (!body || !/<img/i.test(body)) return { body, images: [] };

        const tagUrl = (tag) => {
            const src = this.getAttr(tag, 'src');
            return src ? this.resolveUrl(this.decodeEntities(src.trim()), baseUrl) : null;
        };

        const urls = [];
        for (const tag of body.match(/<img\b[^>]*>/gi)) {
            const url = tagUrl(tag);
            if (url && !urls.includes(url) && urls.length < this.config.maxImages) urls.push(url);
        }

        const prepared = new Map();
        let next = 0, failures = 0, successes = 0;
        const worker = async () => {
            while (next < urls.length) {
                const url = urls[next++];
                if (successes === 0 && failures >= this.config.concurrency) {
                    prepared.set(url, null);
                    continue;
                }
                const prep = await this.prepareRemoteImage(url);
                prepared.set(url, prep);
                if (prep) successes++; else failures++;
            }
        };
        await Promise.all(Array.from({ length: this.config.concurrency }, worker));
        if (successes === 0 && urls.length > this.config.concurrency) {
            console.warn('[ImageUtils] no images could be downloaded; is the device offline?');
        }

        const images = [];
        const urlToHref = new Map();
        urls.forEach(url => {
            const prep = prepared.get(url);
            if (!prep) return;
            const n = images.length + 1;
            const href = `images/img${n}.${prep.ext}`;
            zip.file('OEBPS/' + href, prep.blob);
            urlToHref.set(url, href);
            images.push({ id: `img${n}`, href, mediaType: prep.mediaType });
        });

        const used = new Set();
        const out = body.replace(/<img\b[^>]*>/gi, (tag) => {
            const url = tagUrl(tag);
            const href = url && urlToHref.get(url);
            if (!href || used.has(href)) return this.DROPPED;
            used.add(href);
            const alt = this.decodeEntities(this.getAttr(tag, 'alt') || '');
            const altAttr = alt ? ` alt="${this.escapeAttr(alt)}"` : '';
            return `<img src="${href}"${altAttr} />`;
        });

        return { body: this.dropEmptyFigures(out), images };
    },

    DROPPED: '<!--x4-dropped-image-->',

    /**
     * Remove <figure>/<picture> wrappers whose image was dropped, so no orphan
     * captions are left behind. Figures that never held an image (code, tables) stay.
     */
    dropEmptyFigures(html) {
        return html
            .replace(/<figure\b[^>]*>(?:(?!<img\b|<\/figure>)[\s\S])*<\/figure>/gi,
                fig => fig.includes(this.DROPPED) ? '' : fig)
            .replace(/<picture\b[^>]*>(?:\s|<source\b[^>]*>|<!--x4-dropped-image-->)*<\/picture>/gi, '')
            .split(this.DROPPED).join('');
    }
};

// Attach to global scope (self in service worker, window in background page)
if (typeof self !== 'undefined') {
    self.ImageUtils = ImageUtils;
} else if (typeof window !== 'undefined') {
    window.ImageUtils = ImageUtils;
}
