const fs = require('fs');
const path = require('path');
const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ComponentType
} = require('discord.js');

const X_ACCOUNTS_FILE = path.join(__dirname, '..', 'config', 'xMemeAccounts.json');

const DEFAULT_X_ACCOUNTS = [
    { username: 'HumansNoContext', note: 'Meme & kejadian acak tanpa konteks' },
    { username: 'NoContextHumans', note: 'Klip & gambar lucu tanpa konteks' },
    { username: 'EverythingOOC', note: 'Everything Out Of Context' },
    { username: 'FAFO_TV', note: 'Klip video viral & momen FAFO' },
    { username: 'Fun_Viral_Vids', note: 'Klip video lucu & viral' }
];

// Mirror RSS publik sebagai jalur alternatif
const X_RSS_MIRRORS = [
    (user) => `https://xcancel.com/${encodeURIComponent(user)}/rss`,
    (user) => `https://nitter.poast.org/${encodeURIComponent(user)}/rss`,
    (user) => `https://nitter.privacyredirect.com/${encodeURIComponent(user)}/rss`,
    (user) => `https://lightbrd.com/${encodeURIComponent(user)}/rss`
];

const DEFAULT_SUBREDDITS = [
    'memes',
    'dankmemes',
    'me_irl',
    'wholesomememes',
    'ProgrammerHumor',
    'engineeringmemes',
    'physicsmemes',
    'indowibu',
    'indonesia',
    'shitposting',
    'funny',
    'Animemes'
];

const POPULAR_SUBREDDITS = [
    { name: 'r/memes (Meme Umum)', value: 'memes' },
    { name: 'r/dankmemes (Dank Memes)', value: 'dankmemes' },
    { name: 'r/me_irl (Relatable)', value: 'me_irl' },
    { name: 'r/wholesomememes (Wholesome)', value: 'wholesomememes' },
    { name: 'r/ProgrammerHumor (Coding & IT)', value: 'ProgrammerHumor' },
    { name: 'r/engineeringmemes (Teknik & Engineering)', value: 'engineeringmemes' },
    { name: 'r/physicsmemes (Fisika & Sains)', value: 'physicsmemes' },
    { name: 'r/Animemes (Anime Memes)', value: 'Animemes' },
    { name: 'r/indowibu (Meme Wibu Indo)', value: 'indowibu' },
    { name: 'r/indonesia (Komunitas Indonesia)', value: 'indonesia' }
];

const REDDIT_SORTS = [
    { sort: 'new', query: 'limit=80' },
    { sort: 'rising', query: 'limit=50' },
    { sort: 'top', query: 't=day&limit=80' },
    { sort: 'top', query: 't=week&limit=80' },
    { sort: 'hot', query: 'limit=80' }
];

// Riwayat ID postingan agar meme tidak berulang (dibatasi 250 item agar hemat RAM)
const MAX_SEEN_POSTS = 250;
const seenPostIds = new Set();

// Cache daftar ID tweet per akun X selama 15 menit agar hemat request & RAM
const X_CACHE_TTL_MS = 15 * 60 * 1000;
const xTimelineCache = new Map();

const BROWSER_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
    'Accept-Language': 'en-US,en;q=0.9'
};

function markPostAsSeen(postKey) {
    if (!postKey) return;
    if (seenPostIds.has(postKey)) {
        seenPostIds.delete(postKey);
    }
    seenPostIds.add(postKey);
    while (seenPostIds.size > MAX_SEEN_POSTS) {
        const oldestKey = seenPostIds.values().next().value;
        seenPostIds.delete(oldestKey);
    }
}

function pickUnseenOrFallback(items, getKey) {
    if (!items || items.length === 0) return null;
    const unseen = items.filter(item => !seenPostIds.has(getKey(item)));
    const pool = unseen.length > 0 ? unseen : items;
    const chosen = pool[Math.floor(Math.random() * pool.length)];
    markPostAsSeen(getKey(chosen));
    return chosen;
}

function normalizeXUsername(raw) {
    if (!raw) return '';
    return String(raw)
        .trim()
        .replace(/^https?:\/\/(www\.)?(x\.com|twitter\.com)\//i, '')
        .replace(/^@+/, '')
        .split(/[/?#]/)[0]
        .replace(/[^a-zA-Z0-9_]/g, '');
}

function sanitizeSubreddit(rawInput) {
    if (!rawInput) return '';
    return String(rawInput)
        .trim()
        .replace(/^\/?r\//i, '')
        .replace(/[^a-zA-Z0-9_]/g, '');
}

function isDirectImageUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return /\.(jpg|jpeg|png|gif|webp)(\?.*)?$/i.test(url);
}

/**
 * Mengekstrak ID status tweet milik username tertentu dari teks HTML/Markdown/XML
 */
function extractTweetIdsForUser(rawText, username) {
    if (!rawText) return [];
    const targetLower = username.toLowerCase();
    const regex = /(?:x\.com|twitter\.com|xcancel\.com|fxtwitter\.com|vxtwitter\.com|nitter\.[a-z0-9.-]+)\/([a-zA-Z0-9_]{1,20})\/status\/(\d{15,22})/gi;

    const seen = new Set();
    const ids = [];
    let match;

    while ((match = regex.exec(rawText)) !== null) {
        const handle = match[1].toLowerCase();
        const statusId = match[2];
        if (handle === targetLower && !seen.has(statusId)) {
            seen.add(statusId);
            ids.push(statusId);
        }
    }

    return ids;
}

/**
 * Membaca daftar akun X dari config/xMemeAccounts.json (otomatis dibuat jika belum ada)
 */
function getConfiguredXAccounts() {
    try {
        const dir = path.dirname(X_ACCOUNTS_FILE);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        if (!fs.existsSync(X_ACCOUNTS_FILE)) {
            fs.writeFileSync(X_ACCOUNTS_FILE, JSON.stringify(DEFAULT_X_ACCOUNTS, null, 2), 'utf8');
        }

        const raw = JSON.parse(fs.readFileSync(X_ACCOUNTS_FILE, 'utf8'));
        const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.accounts) ? raw.accounts : []);

        const parsed = list
            .map(entry => {
                if (typeof entry === 'string') {
                    const username = normalizeXUsername(entry);
                    return username ? { username, note: '', rssUrl: '' } : null;
                }
                if (entry && typeof entry === 'object') {
                    const username = normalizeXUsername(entry.username || entry.handle || entry.url);
                    const rssUrl = String(entry.rssUrl || entry.feedUrl || entry.rss || '').trim();
                    return username ? { username, note: entry.note || entry.description || '', rssUrl } : null;
                }
                return null;
            })
            .filter(Boolean);

        return parsed.length > 0 ? parsed : DEFAULT_X_ACCOUNTS;
    } catch (err) {
        console.warn('[MEME] Gagal membaca config/xMemeAccounts.json, memakai daftar bawaan:', err.message);
        return DEFAULT_X_ACCOUNTS;
    }
}

/**
 * Mengambil detail foto/video dari 1 tweet menggunakan API publik FxTwitter / VxTwitter
 */
async function resolveTweetMediaDetails(username, tweetId) {
    // 1. Coba api.fxtwitter.com
    try {
        const fxUrl = `https://api.fxtwitter.com/${encodeURIComponent(username)}/status/${encodeURIComponent(tweetId)}`;
        const res = await fetch(fxUrl, {
            signal: AbortSignal.timeout(7000),
            headers: { 'User-Agent': 'DiscordBot:ten-a-bot-discord:v1.3.0' }
        });

        if (res.ok) {
            const json = await res.json();
            const tweet = json?.tweet;
            if (tweet && !tweet.possibly_sensitive) {
                const mediaAll = tweet.media?.all || [];
                const videos = tweet.media?.videos || [];
                const photos = tweet.media?.photos || [];

                const hasVideo = videos.length > 0 || mediaAll.some(m => m.type === 'video' || m.type === 'gif');
                const firstPhoto = photos[0]?.url || mediaAll.find(m => m.type === 'photo')?.url || '';

                if (hasVideo || firstPhoto) {
                    const authorHandle = tweet.author?.screen_name || username;
                    return {
                        source: 'x',
                        id: tweetId,
                        username: authorHandle,
                        displayName: tweet.author?.name || authorHandle,
                        avatarUrl: tweet.author?.avatar_url || null,
                        caption: String(tweet.text || '').replace(/https:\/\/t\.co\/\w+/g, '').replace(/\s+/g, ' ').trim(),
                        isVideo: hasVideo,
                        imageUrl: firstPhoto,
                        postLink: `https://x.com/${authorHandle}/status/${tweetId}`,
                        embedVideoUrl: `https://fxtwitter.com/${authorHandle}/status/${tweetId}`,
                        likes: Number(tweet.likes) || 0
                    };
                }
            }
        }
    } catch {
        // Lanjut ke fallback vxtwitter
    }

    // 2. Fallback ke api.vxtwitter.com
    try {
        const vxUrl = `https://api.vxtwitter.com/${encodeURIComponent(username)}/status/${encodeURIComponent(tweetId)}`;
        const res = await fetch(vxUrl, {
            signal: AbortSignal.timeout(7000),
            headers: { 'User-Agent': 'DiscordBot:ten-a-bot-discord:v1.3.0' }
        });

        if (res.ok) {
            const tweet = await res.json();
            if (tweet && !tweet.possiblySensitive && Array.isArray(tweet.media_extended) && tweet.media_extended.length > 0) {
                const primary = tweet.media_extended[0];
                const isVideo = primary.type === 'video' || primary.type === 'gif';
                const authorHandle = tweet.user_screen_name || username;

                return {
                    source: 'x',
                    id: tweetId,
                    username: authorHandle,
                    displayName: tweet.user_name || authorHandle,
                    avatarUrl: tweet.user_profile_image_url || null,
                    caption: String(tweet.text || '').replace(/https:\/\/t\.co\/\w+/g, '').replace(/\s+/g, ' ').trim(),
                    isVideo,
                    imageUrl: isVideo ? (primary.thumbnail_url || '') : (primary.url || ''),
                    postLink: `https://x.com/${authorHandle}/status/${tweetId}`,
                    embedVideoUrl: `https://fxtwitter.com/${authorHandle}/status/${tweetId}`,
                    likes: Number(tweet.likes) || 0
                };
            }
        }
    } catch {
        // Abaikan jika gagal
    }

    return null;
}

/**
 * Jalur 1: Ambil ID tweet dari URL RSS kustom jika diisi di config/xMemeAccounts.json
 */
async function fetchIdsFromCustomRss(rssUrl, username) {
    if (!rssUrl) return [];
    try {
        const res = await fetch(rssUrl, {
            signal: AbortSignal.timeout(8000),
            headers: BROWSER_HEADERS
        });
        if (!res.ok) return [];
        const text = await res.text();
        return extractTweetIdsForUser(text, username);
    } catch {
        return [];
    }
}

/**
 * Jalur 2: Ambil ID tweet lewat proxy Jina Reader (melewati blokir IP datacenter)
 */
async function fetchIdsViaJinaProxy(username) {
    const proxyTargets = [
        `https://r.jina.ai/https://xcancel.com/${encodeURIComponent(username)}`,
        `https://r.jina.ai/https://x.com/${encodeURIComponent(username)}`
    ];

    for (const targetUrl of proxyTargets) {
        try {
            const res = await fetch(targetUrl, {
                signal: AbortSignal.timeout(10000),
                headers: {
                    'User-Agent': BROWSER_HEADERS['User-Agent'],
                    'Accept': 'text/plain,text/markdown,*/*;q=0.8'
                }
            });
            if (!res.ok) continue;

            const text = await res.text();
            const ids = extractTweetIdsForUser(text, username);
            if (ids.length > 0) {
                return ids;
            }
        } catch {
            // Lanjut ke target berikutnya
        }
    }

    return [];
}

/**
 * Jalur 3: Ambil ID tweet lewat mirror RSS publik (Xcancel / Nitter)
 */
async function fetchIdsFromRssMirrors(username) {
    for (const buildUrl of X_RSS_MIRRORS) {
        try {
            const res = await fetch(buildUrl(username), {
                signal: AbortSignal.timeout(6000),
                headers: BROWSER_HEADERS
            });
            if (!res.ok) continue;

            const xml = await res.text();
            const ids = extractTweetIdsForUser(xml, username);
            if (ids.length > 0) {
                return ids;
            }
        } catch {
            // Coba mirror berikutnya
        }
    }

    return [];
}

/**
 * Jalur 4: Ambil ID tweet yang terindeks di pencarian web (DuckDuckGo HTML)
 */
async function fetchIdsFromSearchIndex(username) {
    try {
        const query = encodeURIComponent(`site:x.com/${username}/status`);
        const res = await fetch(`https://html.duckduckgo.com/html/?q=${query}`, {
            signal: AbortSignal.timeout(8000),
            headers: BROWSER_HEADERS
        });
        if (!res.ok) return [];

        const html = await res.text();
        const decodedHtml = decodeURIComponent(html.replace(/&amp;/g, '&'));
        return extractTweetIdsForUser(decodedHtml, username);
    } catch {
        return [];
    }
}

/**
 * Mengambil daftar ID tweet kandidat untuk 1 akun X dari berbagai jalur
 */
async function discoverTweetIdsForAccount(accountObj) {
    const { username, rssUrl } = accountObj;
    const cacheKey = username.toLowerCase();
    const cached = xTimelineCache.get(cacheKey);

    if (cached && Date.now() - cached.fetchedAt < X_CACHE_TTL_MS && cached.ids.length > 0) {
        return cached.ids;
    }

    let ids = [];

    if (rssUrl) {
        ids = await fetchIdsFromCustomRss(rssUrl, username);
    }
    if (ids.length === 0) {
        ids = await fetchIdsViaJinaProxy(username);
    }
    if (ids.length === 0) {
        ids = await fetchIdsFromRssMirrors(username);
    }
    if (ids.length === 0) {
        ids = await fetchIdsFromSearchIndex(username);
    }

    const uniqueLimited = [...new Set(ids)].slice(0, 30);

    if (uniqueLimited.length > 0) {
        if (xTimelineCache.size >= 20) {
            const oldestKey = xTimelineCache.keys().next().value;
            xTimelineCache.delete(oldestKey);
        }
        xTimelineCache.set(cacheKey, { fetchedAt: Date.now(), ids: uniqueLimited });
    }

    return uniqueLimited;
}

/**
 * Mengambil 1 meme dari akun X tertentu atau acak dari daftar config/xMemeAccounts.json
 */
async function fetchMemeFromX(specificUsername = '') {
    const cleanSpecific = normalizeXUsername(specificUsername);
    const configured = getConfiguredXAccounts();

    let candidates = [];
    if (cleanSpecific) {
        const found = configured.find(a => a.username.toLowerCase() === cleanSpecific.toLowerCase());
        candidates = [found || { username: cleanSpecific, note: '', rssUrl: '' }];
    } else {
        candidates = [...configured].sort(() => Math.random() - 0.5);
    }

    for (const accountObj of candidates) {
        const tweetIds = await discoverTweetIdsForAccount(accountObj);
        if (tweetIds.length === 0) {
            console.warn(`[MEME][X] Tidak ada ID postingan ditemukan untuk @${accountObj.username}`);
            continue;
        }

        // Coba hingga 5 kandidat tweet berbeda dari akun ini (melewati tweet yang hanya berisi teks tanpa foto/video)
        const triedInThisTurn = new Set();
        const maxAttempts = Math.min(5, tweetIds.length);

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const remainingPool = tweetIds.filter(id => !triedInThisTurn.has(id));
            if (remainingPool.length === 0) break;

            const pickedId = pickUnseenOrFallback(remainingPool, id => `x:${id}`);
            if (!pickedId) break;
            triedInThisTurn.add(pickedId);

            const resolvedMeme = await resolveTweetMediaDetails(accountObj.username, pickedId);
            if (resolvedMeme) {
                return resolvedMeme;
            }
        }
    }

    return null;
}

/**
 * Mengambil meme segar dari Reddit JSON API (acak sort & anti-duplikat) dengan fallback meme-api.com
 */
async function fetchMemeFromSubreddit(subreddit) {
    const chosenSort = REDDIT_SORTS[Math.floor(Math.random() * REDDIT_SORTS.length)];

    try {
        const redditUrl = `https://www.reddit.com/r/${encodeURIComponent(subreddit)}/${chosenSort.sort}.json?${chosenSort.query}&raw_json=1`;
        const res = await fetch(redditUrl, {
            signal: AbortSignal.timeout(8000),
            headers: {
                'User-Agent': 'DiscordBot:ten-a-bot-discord:v1.3.0 (by /u/discord_bot)'
            }
        });

        if (res.ok) {
            const json = await res.json();
            const children = json?.data?.children || [];

            const validPosts = children
                .map(c => c?.data)
                .filter(post => {
                    if (!post || post.over_18 || post.stickied || post.is_video) return false;
                    const imgUrl = post.url_overridden_by_dest || post.url || '';
                    return isDirectImageUrl(imgUrl) || post.post_hint === 'image';
                });

            if (validPosts.length > 0) {
                const picked = pickUnseenOrFallback(validPosts, p => `reddit:${p.id || p.permalink}`);
                return {
                    source: 'reddit',
                    id: picked.id || picked.permalink,
                    title: picked.title || `Meme dari r/${subreddit}`,
                    imageUrl: picked.url_overridden_by_dest || picked.url,
                    postLink: picked.permalink ? `https://www.reddit.com${picked.permalink}` : `https://www.reddit.com/r/${subreddit}`,
                    subreddit: picked.subreddit || subreddit,
                    author: picked.author || 'unknown',
                    ups: picked.ups ?? 0
                };
            }
        }
    } catch {
        // Lanjut ke fallback API
    }

    try {
        const fallbackRes = await fetch(`https://meme-api.com/gimme/${encodeURIComponent(subreddit)}/15`, {
            signal: AbortSignal.timeout(8000)
        });
        if (!fallbackRes.ok) return null;

        const data = await fallbackRes.json();
        const memesList = Array.isArray(data?.memes) ? data.memes : (data?.url ? [data] : []);
        const validFallback = memesList.filter(m => m && !m.nsfw && m.url && isDirectImageUrl(m.url));

        if (validFallback.length === 0) return null;

        const picked = pickUnseenOrFallback(validFallback, m => `reddit:${m.postLink || m.url}`);
        return {
            source: 'reddit',
            id: picked.postLink || picked.url,
            title: picked.title || `Meme dari r/${subreddit}`,
            imageUrl: picked.url,
            postLink: picked.postLink || `https://www.reddit.com/r/${subreddit}`,
            subreddit: picked.subreddit || subreddit,
            author: picked.author || 'unknown',
            ups: picked.ups ?? 0
        };
    } catch {
        return null;
    }
}

/**
 * Membangun payload pesan Discord (mendukung Embed Gambar maupun Autoplay Video X)
 */
function buildMemeMessagePayload(meme, disabled = false) {
    const row = buildNextRow(disabled);

    if (meme.source === 'x' && meme.isVideo) {
        const captionLine = meme.caption
            ? `> ${meme.caption.slice(0, 350)}\n`
            : '';

        const textContent =
            `🎬 **@${meme.username}** • \`*video\` *(klik **Meme Berikutnya** jika koneksi lambat untuk mengganti)*\n` +
            `${captionLine}` +
            `🔗 **Sumber:** <${meme.postLink}> • [Putar Video](${meme.embedVideoUrl})`;

        return {
            content: textContent,
            embeds: [],
            components: [row]
        };
    }

    if (meme.source === 'x') {
        const embed = new EmbedBuilder()
            .setColor(0x1DA1F2)
            .setAuthor({
                name: `${meme.displayName} (@${meme.username})`,
                url: `https://x.com/${meme.username}`,
                iconURL: meme.avatarUrl || undefined
            })
            .setTitle('Lihat Postingan Asli di X ↗')
            .setURL(meme.postLink)
            .setFooter({
                text: `X (Twitter) • ❤️ ${meme.likes.toLocaleString('id-ID')} • @${meme.username}`
            });

        if (meme.imageUrl) {
            embed.setImage(meme.imageUrl);
        }

        if (meme.caption) {
            embed.setDescription(meme.caption.slice(0, 1000));
        }

        return {
            content: '',
            embeds: [embed],
            components: [row]
        };
    }

    const embed = new EmbedBuilder()
        .setColor(0xFF4500)
        .setTitle(String(meme.title).slice(0, 256))
        .setURL(meme.postLink)
        .setImage(meme.imageUrl)
        .setFooter({
            text: `r/${meme.subreddit} • 👍 ${meme.ups.toLocaleString('id-ID')} • u/${meme.author}`
        });

    return {
        content: '',
        embeds: [embed],
        components: [row]
    };
}

function buildNextRow(disabled = false) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('meme_next_btn')
            .setLabel('Meme Berikutnya')
            .setEmoji('🔄')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(disabled)
    );
}

function resolveMemeRequest(input) {
    if (input && typeof input === 'object') {
        const source = input.source || 'random';
        const subreddit = sanitizeSubreddit(input.subreddit || '');
        const xAccount = normalizeXUsername(input.xAccount || '');

        if (xAccount) return { mode: 'x', target: xAccount };
        if (subreddit) return { mode: 'reddit', target: subreddit };
        return { mode: source, target: '' };
    }

    const raw = String(input || '').trim();
    if (!raw) return { mode: 'random', target: '' };

    const lower = raw.toLowerCase();
    if (lower === 'x' || lower === 'twitter') {
        return { mode: 'x', target: '' };
    }
    if (lower === 'reddit') {
        return { mode: 'reddit', target: '' };
    }

    if (
        raw.startsWith('@') ||
        /^x\//i.test(raw) ||
        /^twitter\//i.test(raw) ||
        /^https?:\/\/(www\.)?(x\.com|twitter\.com)\//i.test(raw)
    ) {
        const cleanedX = normalizeXUsername(raw.replace(/^(x|twitter)\//i, ''));
        return { mode: 'x', target: cleanedX, invalid: !cleanedX };
    }

    const cleanedSub = sanitizeSubreddit(raw);
    const isInvalid = !cleanedSub || cleanedSub.length < 2 || cleanedSub.length > 21;
    return { mode: 'reddit', target: cleanedSub, invalid: isInvalid };
}

async function fetchNextMeme(request) {
    const pickRandomSubreddit = () =>
        request.target || DEFAULT_SUBREDDITS[Math.floor(Math.random() * DEFAULT_SUBREDDITS.length)];

    if (request.mode === 'x') {
        return fetchMemeFromX(request.target);
    }

    if (request.mode === 'reddit') {
        return fetchMemeFromSubreddit(pickRandomSubreddit());
    }

    const tryXFirst = Math.random() < 0.5;
    if (tryXFirst) {
        const xMeme = await fetchMemeFromX('');
        if (xMeme) return xMeme;
        return fetchMemeFromSubreddit(pickRandomSubreddit());
    } else {
        const redditMeme = await fetchMemeFromSubreddit(pickRandomSubreddit());
        if (redditMeme) return redditMeme;
        return fetchMemeFromX('');
    }
}

async function sendMemeReply(target, rawArg, userId, isSlash = false) {
    const request = resolveMemeRequest(rawArg);

    if (request.invalid) {
        const invalidMsg =
            '⚠️ Target sumber meme tidak valid.\n' +
            '• **Reddit:** `!meme memes` atau `!meme ProgrammerHumor`\n' +
            '• **Akun X:** `!meme x` atau `!meme @HumansNoContext`';
        return isSlash ? target.reply({ content: invalidMsg, ephemeral: true }) : target.reply(invalidMsg);
    }

    if (isSlash) {
        await target.deferReply();
    } else {
        await target.channel.sendTyping();
    }

    const meme = await fetchNextMeme(request);

    if (!meme) {
        const notFoundMsg = request.mode === 'x'
            ? `❌ Tidak dapat mengambil meme dari akun X ${request.target ? `**@${request.target}**` : 'yang terdaftar'} saat ini. Coba beberapa saat lagi atau tambahkan \`rssUrl\` pada \`config/xMemeAccounts.json\`.`
            : `❌ Tidak dapat menemukan gambar meme (SFW) dari **r/${request.target || 'memes'}**. Pastikan nama subreddit benar dan bersifat publik.`;
        return isSlash ? target.editReply({ content: notFoundMsg }) : target.reply(notFoundMsg);
    }

    const payload = buildMemeMessagePayload(meme, false);

    const replyMsg = isSlash
        ? await target.editReply(payload)
        : await target.reply(payload);

    const collector = replyMsg.createMessageComponentCollector({
        componentType: ComponentType.Button,
        time: 120_000
    });

    collector.on('collect', async (btnInteraction) => {
        if (btnInteraction.customId !== 'meme_next_btn') return;

        if (btnInteraction.user.id !== userId) {
            return btnInteraction.reply({
                content: '⚠️ Hanya pengguna yang memanggil perintah ini yang bisa mengganti meme. Ketik `/meme` atau `!meme` untuk memunculkan milikmu!',
                ephemeral: true
            });
        }

        await btnInteraction.deferUpdate();

        const nextMeme = await fetchNextMeme(request);
        if (!nextMeme) return;

        await btnInteraction.editReply(buildMemeMessagePayload(nextMeme, false));
    });

    collector.on('end', () => {
        replyMsg.edit({ components: [buildNextRow(true)] }).catch(() => {});
    });
}

module.exports = {
    POPULAR_SUBREDDITS,
    getConfiguredXAccounts,
    sendMemeReply
};