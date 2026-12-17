/**
 * Article extraction logic
 * This function is stringified and injected into the page, so it must be self-contained.
 */
// Note: This function is stringified, so no imports allowed!
export function extractArticle() {
    try {
        console.log('[X4] Extracting article...');
        const hostname = window.location.hostname;

        // --- Image helpers (self-contained; this function is stringified & injected) ---

        // Find a cover image for the EPUB from page metadata.
        const getMetaCover = () => {
            const selectors = [
                'meta[property="og:image:secure_url"]',
                'meta[property="og:image"]',
                'meta[name="twitter:image"]',
                'meta[name="twitter:image:src"]',
                'link[rel="image_src"]'
            ];
            for (const sel of selectors) {
                const el = document.querySelector(sel);
                const val = el && (el.getAttribute('content') || el.getAttribute('href'));
                if (val) {
                    try { return new URL(val, window.location.href).href; } catch (e) { return val; }
                }
            }
            return null;
        };

        // Pick the best candidate from a srcset: the smallest one at least ~800px
        // wide (the background downscales it to the X4's 480px screen), else the largest.
        const bestFromSrcset = (srcset) => {
            if (!srcset) return null;
            const cands = srcset.split(/,\s+(?=\S)/).map(part => {
                const [url, desc = ''] = part.trim().split(/\s+/);
                const n = parseFloat(desc) || 0;
                // "2x" density descriptors: approximate width from a ~400px CSS slot
                return { url, w: /x$/i.test(desc) ? n * 400 : /w$/i.test(desc) ? n : 1 };
            }).filter(c => c.url && !c.url.startsWith('data:'));
            if (!cands.length) return null;
            cands.sort((a, b) => a.w - b.w);
            return (cands.find(c => c.w >= 800) || cands[cands.length - 1]).url;
        };

        // A src that is only a stand-in until lazy-loading swaps in the real image.
        const isPlaceholder = (src) => !src || src.startsWith('data:') ||
            /(^|[/_.-])(placeholder|spacer|blank|1x1)([/_.-]|$)/i.test(src);

        // Author photos, site logos and icons that Readability keeps alongside content.
        const isChrome = (img) => {
            const file = (img.getAttribute('src') || '').split('?')[0].split('/').pop();
            const sig = [img.getAttribute('class'), img.parentElement && img.parentElement.getAttribute('class'), file].join(' ');
            return /(^|[^a-z])(avatar|author|byline|headshot|gravatar|logo|icon|emoji|badge)([^a-z]|$)/i.test(sig);
        };

        // Normalize <img> tags in extracted HTML: resolve lazy-loaded and responsive
        // sources to the best real absolute src, drop tracking pixels, avatars and logos,
        // and strip noisy attributes so the background can fetch + embed them reliably.
        const normalizeImages = (html) => {
            try {
                const doc = new DOMParser().parseFromString(html, 'text/html');
                doc.querySelectorAll('img').forEach(img => {
                    const attr = n => img.getAttribute(n);
                    const picture = img.parentElement && img.parentElement.tagName === 'PICTURE' ? img.parentElement : null;
                    const sourceSets = picture
                        ? Array.from(picture.querySelectorAll('source')).map(s => s.getAttribute('srcset') || s.getAttribute('data-srcset'))
                        : [];
                    const lazy = attr('data-src') || attr('data-original') || attr('data-lazy-src') ||
                        attr('data-url') || attr('data-hi-res-src');

                    let src = bestFromSrcset(attr('srcset')) || bestFromSrcset(attr('data-srcset')) ||
                        sourceSets.map(bestFromSrcset).find(Boolean) ||
                        (isPlaceholder(lazy) ? null : lazy) ||
                        (isPlaceholder(attr('src')) ? null : attr('src'));
                    if (!src && /^data:image\//.test(attr('src') || '') && attr('src').length > 2000) {
                        src = attr('src'); // a real inline image, not a placeholder
                    }
                    if (!src || isChrome(img)) { img.remove(); return; }

                    // Drop tracking pixels and icons declared via width/height attributes
                    const w = parseInt(attr('width') || '0', 10);
                    const h = parseInt(attr('height') || '0', 10);
                    if ((w && w < 100 && h && h < 100) || (w && w <= 2) || (h && h <= 2)) { img.remove(); return; }

                    try { src = new URL(src, window.location.href).href; } catch (e) { /* keep as-is */ }
                    const alt = attr('alt') || '';
                    Array.from(img.attributes).forEach(a => img.removeAttribute(a.name));
                    img.setAttribute('src', src);
                    if (alt) img.setAttribute('alt', alt);
                });
                // <source> elements are useless offline and would point at remote URLs.
                doc.querySelectorAll('picture source').forEach(s => s.remove());
                return doc.body.innerHTML;
            } catch (e) {
                console.warn('[X4] normalizeImages failed:', e);
                return html;
            }
        };

        // The hero photo shown near the top of the page: the largest wide image in
        // the first ~1.5 screens. Preferred over og:image, which is often a social
        // card with a logo stamped on it.
        const findHeroImage = () => {
            let best = null, bestArea = 0;
            // "Wide" relative to the screen, so phone layouts (~400px) qualify too
            const minWidth = Math.min(400, window.innerWidth * 0.8);
            const maxTop = Math.max(1400, window.innerHeight * 1.5);
            document.querySelectorAll('img').forEach(img => {
                const r = img.getBoundingClientRect();
                const top = r.top + window.scrollY;
                if (r.width < minWidth || r.height < 150 || top > maxTop || isChrome(img)) return;
                if (r.width * r.height > bestArea) { best = img; bestArea = r.width * r.height; }
            });
            if (!best) return null;
            const src = bestFromSrcset(best.getAttribute('srcset')) || best.currentSrc || best.src;
            return src && !isPlaceholder(src) ? { src, alt: best.getAttribute('alt') || '' } : null;
        };

        // Readability often leaves out the lead photo (it sits in the page header,
        // above the article text). When the extracted body has no images at all,
        // put the hero photo (or the og:image) back at the top so it isn't text-only.
        const withLeadImage = (html, coverUrl) => {
            if (/<img\b/i.test(html)) return html;
            const lead = findHeroImage() || (coverUrl && { src: coverUrl, alt: '' });
            if (!lead) return html;
            const esc = s => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
            let src = lead.src;
            try { src = new URL(src, window.location.href).href; } catch (e) { /* keep as-is */ }
            return `<figure><img src="${esc(src)}" alt="${esc(lead.alt)}" /></figure>\n${html}`;
        };

        // Remove leftover clutter Readability sometimes keeps: newsletter/share/
        // related/promo widgets and asides. Conservative: only obvious matches.
        const stripJunk = (html) => {
            try {
                const doc = new DOMParser().parseFromString(html, 'text/html');
                const junk = /(^|[\s_-])(newsletter|subscribe|signup|sign-up|share|social|related|recirc|promo|sponsor|advert|cookie|comment)([\s_-]|$)/i;
                doc.querySelectorAll('aside, [role="complementary"]').forEach(el => el.remove());
                doc.querySelectorAll('*').forEach(el => {
                    const sig = ((el.getAttribute('class') || '') + ' ' + (el.getAttribute('id') || '')).trim();
                    if (sig && junk.test(sig)) el.remove();
                });
                return doc.body.innerHTML;
            } catch (e) {
                console.warn('[X4] stripJunk failed:', e);
                return html;
            }
        };

        // Strip a trailing " | Site Name" / " - Site" / " — Site" suffix from the title.
        const cleanTitle = (title) => {
            if (!title) return title;
            const siteName = document.querySelector('meta[property="og:site_name"]')?.content || '';
            const host = window.location.hostname.replace(/^www\./, '').split('.').slice(-2, -1)[0] || '';
            const candidates = [siteName, host].filter(Boolean).map(s => s.toLowerCase());
            const m = title.match(/^(.*\S)\s+[|\-–—·:]{1,2}\s+([^|\-–—·:]+)$/);
            if (m && m[1].length >= 15) {
                const tail = m[2].trim().toLowerCase();
                if (candidates.some(c => tail === c || tail.includes(c) || c.includes(tail))) {
                    return m[1].trim();
                }
            }
            return title.trim();
        };

        // Document language for EPUB metadata (helps device hyphenation/TTS).
        const getDocLang = () => {
            const l = (document.documentElement.getAttribute('lang') ||
                document.querySelector('meta[http-equiv="content-language"]')?.content || '').trim();
            return l ? l.split(',')[0].trim() : 'en';
        };

        // --- TWITTER / X SUPPORT ---
        if (hostname.includes('twitter.com') || hostname.includes('x.com')) {
            console.log('[X4] Detected Twitter/X');

            // 1. Identify Author from URL
            const urlParts = new URL(window.location.href).pathname.split('/');
            const authorHandle = urlParts[1]; // /username/status/...

            if (!authorHandle || !window.location.href.includes('/status/')) {
                // Fallback to Readability if not a specific thread/status
                console.log('[X4] Not a thread URL, using standard extraction');
            } else {
                console.log('[X4] Extracting Thread for:', authorHandle);

                // Select tweets
                const tweets = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
                let threadContent = [];
                let title = '';
                let firstTweetFound = false;

                console.log('[X4] Found tweets:', tweets.length);

                tweets.forEach((tweet, index) => {
                    // Check author via User-Name links
                    const userLinks = tweet.querySelectorAll('div[data-testid="User-Name"] a');
                    let isAuthor = false;
                    let debugLinks = [];

                    for (const link of userLinks) {
                        const href = link.getAttribute('href');
                        debugLinks.push(href);
                        if (href && href.replace('/', '').toLowerCase() === authorHandle.toLowerCase()) {
                            isAuthor = true;
                            break;
                        }
                    }

                    // console.log(`[X4] Tweet ${index} author check:`, isAuthor, debugLinks);

                    // Simple Thread Logic: Capture Author's tweets
                    if (isAuthor) {
                        // Extract Text
                        let textEl = tweet.querySelector('[data-testid="tweetText"]');
                        let isArticle = false;

                        // Fallback for Twitter Articles (Long Posts)
                        if (!textEl) {
                            textEl = tweet.querySelector('[data-testid="twitterArticleRichTextView"]');
                            isArticle = !!textEl;
                        }

                        const text = textEl ? textEl.innerHTML : '';
                        console.log(`[X4] Tweet ${index} text length:`, text.length);

                        // Extract Images
                        const photoEls = tweet.querySelectorAll('[data-testid="tweetPhoto"] img');
                        // Thread photos load as small thumbnails; ask X for the 1200px version
                        const photoUrls = Array.from(photoEls).map(img => img.src.replace(/([?&]name=)[^&]+/, '$1medium'));

                        // Title logic
                        // For Articles, prefer the explicit article title
                        if (isArticle) {
                            const articleTitleEl = tweet.querySelector('[data-testid="twitter-article-title"]');
                            if (articleTitleEl) {
                                title = articleTitleEl.textContent.trim();
                            }
                        }
                        // Standard fallback
                        if (!title && textEl) {
                            title = textEl.textContent.substring(0, 50) + '...';
                        }

                        // Helper for XML escaping
                        const escapeXml = (str) => {
                            if (!str) return '';
                            return str.toString()
                                .replace(/&/g, '&amp;')
                                .replace(/</g, '&lt;')
                                .replace(/>/g, '&gt;')
                                .replace(/"/g, '&quot;')
                                .replace(/'/g, '&apos;');
                        };

                        let tweetHtml = `<div class="tweet" style="border-bottom: 1px solid #ccc; padding: 10px 0;">`;
                        if (isArticle && title) {
                            tweetHtml += `<h2>${escapeXml(title)}</h2>`;
                        }
                        if (text) tweetHtml += `<div>${text}</div>`; // Articles often have complex HTML structure, so use div

                        // Inline tweet images (downloaded + optimized later by the EPUB builder)
                        photoUrls.forEach(url => {
                            if (url) tweetHtml += `<img src="${escapeXml(url)}" />`;
                        });
                        tweetHtml += `</div>`;

                        threadContent.push(tweetHtml);
                    }
                });
                console.log('[X4] Thread content items:', threadContent.length);

                if (threadContent.length > 0) {
                    const finalTitle = `${authorHandle} on X: "${title.replace(/"/g, "'")}"`;
                    // Date from first time element
                    const dateEl = document.querySelector('time');
                    const date = dateEl ? dateEl.getAttribute('datetime').split('T')[0] : new Date().toISOString().split('T')[0];

                    // Use first image found as cover
                    let coverUrl = null;
                    const firstTweetPhotos = tweets[0].querySelectorAll('[data-testid="tweetPhoto"] img');
                    if (firstTweetPhotos.length > 0) {
                        coverUrl = firstTweetPhotos[0].src;
                    }

                    return {
                        success: true,
                        article: {
                            title: finalTitle,
                            author: `X (${authorHandle})`,
                            date,
                            coverUrl,
                            lang: getDocLang(),
                            wordCount: threadContent.length * 30,
                            body: threadContent.join('\n'),
                            rawText: '',
                            sourceUrl: window.location.href
                        }
                    };
                }
            }
        }

        // --- STANDARD READABILITY ---
        // Check if Readability is available
        const hasReadability = typeof Readability !== 'undefined';
        console.log('[X4] Readability available:', hasReadability);

        let title = document.title;
        let author = '';
        let date = new Date().toISOString().split('T')[0];
        let body = '';
        let textContent = '';
        let wordCount = 0;
        let coverUrl = null;

        if (hasReadability) {
            // Use Readability
            const docClone = document.cloneNode(true);
            // Mobile sites (Wikipedia on Android, for one) collapse article sections
            // with hidden="until-found". Readability skips hidden elements, which would
            // send only the intro, so reveal them in the clone.
            docClone.querySelectorAll('[hidden="until-found"]').forEach(el => el.removeAttribute('hidden'));
            const reader = new Readability(docClone);
            const article = reader.parse();

            if (article && article.textContent && article.textContent.length >= 400) {
                title = cleanTitle(article.title || document.title);
                author = article.byline || article.siteName || '';
                coverUrl = getMetaCover();
                body = withLeadImage(normalizeImages(stripJunk(article.content)), coverUrl);
                textContent = article.textContent;
                wordCount = textContent.split(/\s+/).length;

                // Try to get date
                const dateEl = document.querySelector('meta[property="article:published_time"]') ||
                    document.querySelector('time[datetime]');
                if (article.publishedTime) {
                    date = article.publishedTime.split('T')[0];
                } else if (dateEl) {
                    const dt = dateEl.getAttribute('content') || dateEl.getAttribute('datetime');
                    if (dt) date = dt.split('T')[0];
                }

                // Get author from meta if not in article
                if (!author) {
                    author = document.querySelector('meta[name="author"]')?.content ||
                        document.querySelector('meta[property="article:author"]')?.content ||
                        new URL(window.location.href).hostname.replace('www.', '');
                }

                console.log('[X4] Readability extracted:', title, wordCount, 'words');

                return {
                    success: true,
                    article: {
                        title,
                        author,
                        date,
                        coverUrl,
                        lang: getDocLang(),
                        wordCount,
                        body,
                        rawText: textContent,
                        sourceUrl: window.location.href
                    }
                };
            }
        }

        // Fallback: basic extraction
        console.log('[X4] Using fallback extraction');

        // Get main content area
        const mainContent = document.querySelector('article') ||
            document.querySelector('[role="main"]') ||
            document.querySelector('main') ||
            document.body;

        textContent = mainContent.innerText || mainContent.textContent || '';
        wordCount = textContent.split(/\s+/).length;

        if (textContent.length < 400) {
            console.log('[X4] Content too short:', textContent.length);
            return { success: false, reason: 'content_too_short', length: textContent.length };
        }

        // Get metadata
        author = document.querySelector('meta[name="author"]')?.content ||
            document.querySelector('meta[property="article:author"]')?.content ||
            new URL(window.location.href).hostname.replace('www.', '');

        const dateEl = document.querySelector('meta[property="article:published_time"]') ||
            document.querySelector('time[datetime]');
        if (dateEl) {
            const dt = dateEl.getAttribute('content') || dateEl.getAttribute('datetime');
            if (dt) date = dt.split('T')[0];
        }

        // Create simple HTML body
        const paragraphs = textContent.split(/\n\n+/).filter(p => p.trim().length > 0);
        coverUrl = getMetaCover();
        body = withLeadImage(paragraphs.map(p => `<p>${p.trim().replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`).join('\n'), coverUrl);

        return {
            success: true,
            article: {
                title: cleanTitle(title),
                author,
                date,
                coverUrl,
                lang: getDocLang(),
                wordCount,
                body,
                rawText: textContent,
                sourceUrl: window.location.href
            }
        };

    } catch (error) {
        console.error('[X4] Extraction error:', error);
        return { success: false, reason: error.message };
    }
}
