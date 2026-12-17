/**
 * Article extraction logic
 * This function is stringified and injected into the page, so it must be self-contained.
 */
// Note: This function is stringified, so no imports allowed!
// It's async: it may tap "Continue reading" buttons and wait for the text to load.
// scripting.executeScript resolves the returned promise.
export async function extractArticle() {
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
        // The best real source for an <img>: responsive candidates, then lazy-load
        // attributes, then src, skipping placeholders. Null if there's nothing real.
        const pickImageSrc = (img) => {
            const attr = n => img.getAttribute(n);
            const picture = img.parentElement && img.parentElement.tagName === 'PICTURE' ? img.parentElement : null;
            const sourceSets = picture
                ? Array.from(picture.querySelectorAll('source')).map(s => s.getAttribute('srcset') || s.getAttribute('data-srcset'))
                : [];
            const lazy = attr('data-src') || attr('data-original') || attr('data-lazy-src') ||
                attr('data-url') || attr('data-hi-res-src');

            const src = bestFromSrcset(attr('srcset')) || bestFromSrcset(attr('data-srcset')) ||
                sourceSets.map(bestFromSrcset).find(Boolean) ||
                (isPlaceholder(lazy) ? null : lazy) ||
                (isPlaceholder(attr('src')) ? null : attr('src'));
            if (!src && /^data:image\//.test(attr('src') || '') && attr('src').length > 2000) {
                return attr('src'); // a real inline image, not a placeholder
            }
            return src || null;
        };

        // Size-independent identity for an image URL, so "photo-768x512.jpg" and
        // "photo.jpg" (or Wikipedia's "250px-photo.jpg") count as the same picture.
        const imageKey = (src) => {
            try {
                const file = new URL(src, window.location.href).pathname.split('/').pop();
                return decodeURIComponent(file).replace(/-\d+x\d+(?=\.\w+$)/, '').replace(/^\d+px-/, '').toLowerCase();
            } catch (e) { return src; }
        };

        // Readability scores blocks by how much text they hold, so image-only
        // blocks between the text (photo essays, full-bleed figures, galleries)
        // are dropped. Walk the live page in order and put each dropped content
        // image back after the last paragraph that made it into the article.
        // Only images between the first and last matched paragraphs count, which
        // keeps out bylines and author photos before the article and "related"
        // thumbnails after it.
        const rescueImages = (html) => {
            try {
                const doc = new DOMParser().parseFromString(html, 'text/html');
                const BLOCKS = 'p, h1, h2, h3, h4, blockquote, li, pre';
                const keyOf = el => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);

                const outBlocks = new Map();
                doc.body.querySelectorAll(BLOCKS).forEach(el => {
                    const k = keyOf(el);
                    if (k.length >= 25 && !outBlocks.has(k)) outBlocks.set(k, el);
                });
                if (!outBlocks.size) return html;

                const present = new Set();
                doc.querySelectorAll('img').forEach(img => {
                    const src = pickImageSrc(img);
                    if (src) present.add(imageKey(src));
                });

                const isContentImage = (img) => {
                    if (img.closest('nav, footer, aside, form, [role="navigation"], [role="contentinfo"]') || isChrome(img)) return false;
                    const width = Math.max(img.getBoundingClientRect().width, img.naturalWidth || 0,
                        parseInt(img.getAttribute('width') || '0', 10));
                    return width >= 200;
                };

                // One pass over the live page: note every matched paragraph and every
                // candidate image together with how many paragraphs preceded it.
                let anchor = null, anchors = 0;
                const found = [];
                const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
                for (let el = walker.nextNode(); el; el = walker.nextNode()) {
                    if (el.matches(BLOCKS)) {
                        const match = outBlocks.get(keyOf(el));
                        if (match) { anchor = match; anchors++; }
                    } else if (el.tagName === 'IMG' && anchor && isContentImage(el)) {
                        found.push({ img: el, anchor, seen: anchors });
                    }
                }

                const insertAfter = new Map(); // anchor -> last node inserted after it
                let rescued = 0;
                for (const { img, anchor, seen } of found) {
                    if (seen >= anchors || rescued >= 40) continue; // after the article's last paragraph
                    const src = pickImageSrc(img);
                    if (!src || present.has(imageKey(src))) continue;
                    present.add(imageKey(src));

                    const figure = doc.createElement('figure');
                    const source = img.parentElement && img.parentElement.tagName === 'PICTURE' ? img.parentElement : img;
                    figure.appendChild(doc.importNode(source, true));
                    const caption = img.closest('figure') && img.closest('figure').querySelector('figcaption');
                    const captionText = caption ? caption.textContent.replace(/\s+/g, ' ').trim() : '';
                    if (captionText && !doc.body.textContent.includes(captionText)) {
                        const fc = doc.createElement('figcaption');
                        fc.textContent = captionText;
                        figure.appendChild(fc);
                    }

                    const block = anchor.closest('ul, ol, blockquote, pre') || anchor;
                    const after = insertAfter.get(block) || block;
                    after.after(figure);
                    insertAfter.set(block, figure);
                    rescued++;
                }
                if (rescued) console.log('[X4] Restored', rescued, 'image(s) Readability dropped');
                return doc.body.innerHTML;
            } catch (e) {
                console.warn('[X4] rescueImages failed:', e);
                return html;
            }
        };

        const normalizeImages = (html) => {
            try {
                const doc = new DOMParser().parseFromString(html, 'text/html');
                doc.querySelectorAll('img').forEach(img => {
                    const attr = n => img.getAttribute(n);
                    let src = pickImageSrc(img);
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
        // above the article text). Put the hero photo back at the top unless the
        // article already includes it; when the body has no images at all and
        // there's no hero, fall back to the og:image so it isn't text-only.
        const withLeadImage = (html, coverUrl) => {
            const inBody = new Set((html.match(/<img\b[^>]*\ssrc="([^"]+)"/gi) || [])
                .map(tag => imageKey(tag.replace(/.*\ssrc="([^"]+)".*/i, '$1').replace(/&amp;/g, '&'))));
            const hero = findHeroImage();
            let lead = null;
            if (hero && !inBody.has(imageKey(hero.src))) lead = hero;
            else if (!inBody.size && coverUrl) lead = { src: coverUrl, alt: '' };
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

        // --- Truncated pages ("Continue reading" buttons, paywalls) ---

        // Unambiguous "the rest of this article is behind this button" wording.
        const EXPAND_STRONG = /^(continue reading|keep reading|read (the )?(full|whole|entire) (story|article|post|piece)|read the rest( of the (story|article|post))?|show (the )?(full|entire) (story|article|text|post)|(view|see) (the )?(full|entire) (story|article)|expand (the )?(full )?(story|article|post)|load (the )?(full|rest of the) (story|article))$/i;
        // Generic wording, only trusted inside the article itself.
        const EXPAND_WEAK = /^(read more|show more|see more|more)$/i;
        // Never tap anything that could sign up, log in, pay or consent.
        const EXPAND_BLOCKED = /subscri|sign ?(in|up)|log ?in|register|trial|member|premium|cookie|consent|newsletter|comment|repl(y|ies)/i;

        const labelOf = el => (el.getAttribute('aria-label') || el.textContent || '')
            .replace(/[\s›»→⌄▾▼↓…+]+/g, ' ').trim();

        const findExpandButtons = (strongOnly) => {
            const articleRoot = document.querySelector('[itemprop="articleBody"]') ||
                document.querySelector('article') || document.querySelector('main');
            return Array.from(document.querySelectorAll('button, [role="button"], a, summary')).filter(el => {
                const label = labelOf(el);
                if (!label || label.length > 45 || EXPAND_BLOCKED.test(label)) return false;
                const strong = EXPAND_STRONG.test(label);
                if (!strong && (strongOnly || !EXPAND_WEAK.test(label) || !articleRoot || !articleRoot.contains(el))) return false;
                if (el.closest('nav, footer, [role="dialog"], [aria-modal="true"], [class*="comment" i], [id*="comment" i]')) return false;
                // Links that go somewhere else would navigate away from the article
                if (el.tagName === 'A') {
                    const href = el.getAttribute('href') || '';
                    if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
                        try {
                            const u = new URL(href, window.location.href);
                            if (u.origin + u.pathname !== window.location.origin + window.location.pathname) return false;
                        } catch (e) { return false; }
                    }
                }
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
            });
        };

        // Wait until the page's visible text stops growing (max 3s); returns chars added.
        const waitForTextToSettle = async (before) => {
            const start = Date.now();
            let last = before, stableSince = start;
            while (Date.now() - start < 3000) {
                await new Promise(r => setTimeout(r, 200));
                const now = document.body.innerText.length;
                if (now !== last) { last = now; stableSince = Date.now(); }
                else if (Date.now() - stableSince >= 600) break;
            }
            return last - before;
        };

        // Tap "Continue reading"-style buttons (up to 3) so the full text is in the
        // page before extracting. Returns the labels of the ones that added text.
        const expandTruncated = async () => {
            const expanded = [];
            const tried = new Set();
            for (let i = 0; i < 3; i++) {
                const button = findExpandButtons(false).find(b => !tried.has(b));
                if (!button) break;
                tried.add(button);
                const label = labelOf(button);
                const before = document.body.innerText.length;
                try { button.click(); } catch (e) { continue; }
                const added = await waitForTextToSettle(before);
                console.log(`[X4] Tapped "${label}": +${added} chars`);
                if (added > 200) expanded.push(label);
            }
            return expanded;
        };

        // What the page says about itself in its structured data (JSON-LD):
        // how long the article is and whether it's subscriber-only.
        const getStructuredArticle = () => {
            const info = { wordCount: null, free: null };
            document.querySelectorAll('script[type="application/ld+json"]').forEach(script => {
                let data;
                try { data = JSON.parse(script.textContent); } catch (e) { return; }
                const items = [].concat(data).flatMap(d => (d && d['@graph']) ? d['@graph'] : [d]);
                items.forEach(item => {
                    if (!item || typeof item !== 'object') return;
                    if (!/Article|BlogPosting|Report/i.test([].concat(item['@type'] || []).join(' '))) return;
                    const declared = parseInt(item.wordCount, 10);
                    if (!info.wordCount && declared > 0) info.wordCount = declared;
                    if (!info.wordCount && typeof item.articleBody === 'string' && item.articleBody.length > 500) {
                        info.wordCount = item.articleBody.trim().split(/\s+/).length;
                    }
                    if (item.isAccessibleForFree === false || /^false$/i.test(String(item.isAccessibleForFree))) info.free = false;
                });
            });
            return info;
        };

        const hasVisiblePaywall = () => Array.from(document.querySelectorAll(
            '[class*="paywall" i], [id*="paywall" i], [class*="regwall" i], [class*="barrier" i], [id*="barrier" i], ' +
            '[class*="piano" i], [id*="piano" i], [class*="subscriber-only" i], [class*="meter-wall" i]'
        )).some(el => el.getBoundingClientRect().height > 40);

        // Does the extracted text look like the whole article? Only warns on real
        // evidence: far fewer words than the page declares, or a "Continue reading"
        // button still on the page. A subscriber-only flag alone isn't enough
        // (subscribers get the full text on the same page).
        const assessCompleteness = (extractedWords, expanded) => {
            const declared = getStructuredArticle();
            const remaining = findExpandButtons(true).map(labelOf)[0] || null;
            const short = declared.wordCount > 150 && extractedWords < declared.wordCount * 0.6;
            const matchesDeclared = declared.wordCount > 0 && extractedWords >= declared.wordCount * 0.6;
            // Subscriber-only and either a visible paywall or barely any text: a
            // signed-in subscriber gets the full article, so neither shows up for them.
            const paywalled = declared.free === false && !matchesDeclared &&
                (hasVisiblePaywall() || extractedWords < 250);
            let warning = null;
            if (short) {
                warning = `This page looks incomplete (${extractedWords.toLocaleString()} of ~${declared.wordCount.toLocaleString()} words).` +
                    (remaining ? ` Tap "${remaining}" on the page, then reopen this.`
                        : paywalled ? ' It looks subscriber-only; sign in to get the full text.' : '');
            } else if (remaining) {
                warning = `The page still shows a "${remaining}" button, so some text may be missing. Tap it on the page, then reopen this.`;
            } else if (paywalled) {
                warning = `This article looks subscriber-only and only ${extractedWords.toLocaleString()} words came through. Sign in to get the full text.`;
            } else if (extractedWords < 150) {
                warning = `Only ${extractedWords.toLocaleString()} words were found. This may be a preview, a sign-in or cookie page, or the article hasn't loaded yet.`;
            }
            return { extractedWords, declaredWords: declared.wordCount, expanded, warning };
        };

        // --- STANDARD READABILITY ---
        // Check if Readability is available
        const hasReadability = typeof Readability !== 'undefined';
        console.log('[X4] Readability available:', hasReadability);

        const expanded = await expandTruncated();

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
                body = withLeadImage(normalizeImages(rescueImages(stripJunk(article.content))), coverUrl);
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
                        completeness: assessCompleteness(wordCount, expanded),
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
                completeness: assessCompleteness(wordCount, expanded),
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
