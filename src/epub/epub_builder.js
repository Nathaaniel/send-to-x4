/**
 * EPUB Builder
 * Generates EPUB files from article/longpost data using JSZip
 */

// EpubBuilder will use the JSZip global from jszip.min.js (loaded via manifest)
const EpubBuilder = {
    /**
     * Generate EPUB blob from article data
     * @param {Object} article - { title, author, date, body, url }
     * @returns {Promise<Blob>} - EPUB blob
     */
    async build(article) {
        // JSZip is available globally from jszip.min.js loaded by service worker
        if (typeof JSZip === 'undefined') {
            throw new Error('JSZip not loaded');
        }

        const zip = new JSZip();
        const uuid = this.generateUuid();
        const hasImageUtils = typeof ImageUtils !== 'undefined';

        // mimetype must be the first entry in the archive (and uncompressed)
        zip.file('mimetype', EpubTemplates.mimetype, { compression: 'STORE' });

        // --- Images ------------------------------------------------------
        // Cover and inline images are downloaded with the article's site as the
        // Referer, so image hosts with hotlink protection serve them.
        let coverMediaType = null;
        let coverHref = null;
        let body = article.body;
        let images = [];
        if (hasImageUtils) {
            await ImageUtils.withReferer(article.sourceUrl, async () => {
                // Cover image
                if (article.coverUrl) {
                    console.log('[EpubBuilder] Fetching cover:', article.coverUrl);
                    let site = '';
                    try { site = new URL(article.sourceUrl).hostname.replace(/^www\./, ''); } catch (e) { /* no source */ }
                    const cover = await ImageUtils.prepareRemoteCover(article.coverUrl, { title: article.title, site });
                    if (cover) {
                        coverHref = 'images/cover.' + cover.ext;
                        coverMediaType = cover.mediaType;
                        zip.file('OEBPS/' + coverHref, cover.blob);
                    }
                }

                // Inline article images: download each <img>, optimize for e-ink,
                // embed in the zip, and rewrite the body to reference the local copies.
                try {
                    const embedded = await ImageUtils.embedBodyImages(article.body, article.sourceUrl, zip);
                    body = embedded.body;
                    images = embedded.images;
                    console.log('[EpubBuilder] Embedded', images.length, 'inline image(s)');
                } catch (e) {
                    console.warn('[EpubBuilder] Inline image embedding failed:', e.message);
                }
            });
        }

        // --- Links -> endnotes ---------------------------------------------
        // Web links can't be opened on the X4. Links to other sites become
        // numbered notes listed at the end (so you can still see where they
        // pointed); the rest are unwrapped, keeping their text.
        body = EpubTemplates.linksToEndnotes(body, article.sourceUrl).body;

        // --- Chapter TOC --------------------------------------------------
        // Inject ids into headings and derive a navMap so long articles are
        // navigable from the X4's table of contents.
        const toc = EpubTemplates.buildToc(body);
        body = toc.body;

        // --- Source QR ----------------------------------------------------
        // Links can't be tapped on the X4, so the footer carries a scannable QR.
        let qrHref = null;
        const sourceUrl = article.url || article.sourceUrl;
        const qrPng = hasImageUtils ? await ImageUtils.renderQrPng(sourceUrl) : null;
        if (qrPng) {
            qrHref = 'images/qr.png';
            zip.file('OEBPS/' + qrHref, qrPng);
            images.push({ id: 'qr', href: qrHref, mediaType: 'image/png' });
        }

        const metadata = {
            title: article.title,
            author: article.author,
            date: article.date,
            lang: article.lang || 'en',
            uuid: uuid,
            coverMediaType,
            coverHref,
            images,
            headings: toc.headings
        };

        // Add container.xml in META-INF
        zip.file('META-INF/container.xml', EpubTemplates.containerXml);

        // Add content.opf
        zip.file('OEBPS/content.opf', EpubTemplates.contentOpf(metadata));

        // Add toc.ncx
        zip.file('OEBPS/toc.ncx', EpubTemplates.tocNcx(metadata));

        // Add content.xhtml (pass full article with rewritten body)
        zip.file('OEBPS/content.xhtml', EpubTemplates.contentXhtml({ ...article, body, qrHref }));

        // Generate the EPUB as a Blob
        const epubBlob = await zip.generateAsync({
            type: 'blob',
            mimeType: 'application/epub+zip',
            compression: 'DEFLATE',
            compressionOptions: { level: 9 }
        });

        return epubBlob;
    },

    /**
     * Generate a filename for the EPUB.
     * Format: Title - Author - Source - Date.epub
     *
     * Every component is sanitized: downloads.download() rejects the whole
     * request with "Invalid filename" if any part contains a reserved
     * character (a page that publishes "2026-03-04 10:00" as its date, for
     * instance), and a stray "/" would silently write into a subdirectory.
     * @param {Object} article - { title, author, date, sourceUrl }
     * @returns {string}
     */
    generateFilename(article) {
        const parts = [];

        // 1. Title (First)
        parts.push(Sanitizer.sanitizeFilename(article.title, 50) || 'Untitled');

        // 2. Author
        const safeAuthor = Sanitizer.sanitizeFilename(article.author, 30);
        if (safeAuthor) parts.push(safeAuthor);

        // 3. Source (Domain)
        if (article.sourceUrl) {
            try {
                const hostname = new URL(article.sourceUrl).hostname;
                const source = Sanitizer.sanitizeFilename(hostname.replace(/^www\./, ''), 40);
                if (source) parts.push(source);
            } catch (e) {
                // ignore invalid url
            }
        }

        // 4. Date (Last)
        parts.push(this.normalizeDate(article.date));

        // Re-sanitize the joined name: it is the value handed to the downloads
        // API, and it must not end in a dot or space either.
        const filename = Sanitizer.sanitizeFilename(parts.join(' - '), 150) || 'Untitled';

        return filename + '.epub';
    },

    /**
     * Normalize whatever the page advertised as a publication date into
     * YYYY-MM-DD. Pages publish all sorts of things here ("2026-03-04 10:00",
     * "03/04/2026", free text), and the raw value used to go straight into the
     * filename.
     * @param {string} date
     * @returns {string}
     */
    normalizeDate(date) {
        const today = new Date().toISOString().split('T')[0];
        if (!date) return today;

        const iso = String(date).match(/(\d{4})-(\d{2})-(\d{2})/);
        if (iso) return iso[0];

        const parsed = new Date(date);
        if (!isNaN(parsed.getTime())) return parsed.toISOString().split('T')[0];

        return Sanitizer.sanitizeFilename(date, 20) || today;
    },

    /**
     * Generate a UUID v4
     * @returns {string}
     */
    generateUuid() {
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
            const r = Math.random() * 16 | 0;
            const v = c === 'x' ? r : (r & 0x3 | 0x8);
            return v.toString(16);
        });
    },

    /**
     * Convert Blob to ArrayBuffer for message passing
     * @param {Blob} blob 
     * @returns {Promise<ArrayBuffer>}
     */
    async blobToArrayBuffer(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error);
            reader.readAsArrayBuffer(blob);
        });
    }
};
