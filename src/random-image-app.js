'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

/* ================================================================= *
 * 配置
 * ================================================================= */

const PORT = Number(process.env.PORT) || 3003;
const DRAW_COUNT = 20;

const CACHE_TTL = 10 * 60 * 1000;
const MIN_FETCH_INTERVAL = 2000;
const FETCH_TIMEOUT = 8000;

const BAIDU_PAGES = 30;
const BING_PAGES = 30;
const PICSUM_PAGES = 30;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* ================================================================= *
 * 进程内状态
 * ================================================================= */

// 缓存的是关键词对应的完整图池；每次请求再抽 20 张，刷新才有变化。
const cache = new Map();
let lastFetch = 0;
let lastPool = [];
let lastPoolWord = '';

/* ================================================================= *
 * 静态资源与兜底图
 * ================================================================= */

const FAVICON = (() => {
    try {
        return fs.readFileSync(path.join(__dirname, 'favicon.ico'));
    } catch {
        return Buffer.alloc(0);
    }
})();

// 内联 SVG，避免再依赖一个会失效的图片外链。
const FALLBACK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400">
<rect width="600" height="400" fill="#f3f4f6"/>
<text x="300" y="205" text-anchor="middle" fill="#6b7280" font-family="sans-serif" font-size="24">暂无图片，换个关键词试试</text>
</svg>`;
const FALLBACK_IMAGE = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(FALLBACK_SVG)}`;

/* ================================================================= *
 * 通用工具
 * ================================================================= */

// 图片地址和标题来自外部站点，写进 HTML 属性前必须转义。
function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[char]);
}

// Bing 把元数据放在 HTML 属性里，实体解码后才能 JSON.parse。
function decodeEntities(text) {
    return String(text)
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&#x27;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

function shuffle(items) {
    const result = [...items];
    for (let i = result.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
}

function pick(items, count = DRAW_COUNT) {
    return shuffle(items).slice(0, count);
}

function randomPage(pages) {
    return Math.floor(Math.random() * pages);
}

/* ================================================================= *
 * 图源：URL 构造与响应解析
 * ================================================================= */

// 百度：返回 JSON，取缩略图和标题；页码随机，避免每次都是同一批。
function buildBaiduUrl(word, page = randomPage(BAIDU_PAGES)) {
    const params = new URLSearchParams({
        tn: 'resultjson_com',
        word,
        queryWord: word,
        pn: String(page * 30),
        rn: '30',
    });
    return `https://image.baidu.com/search/acjson?${params}`;
}

function parseBaidu(json) {
    const data = Array.isArray(json && json.data) ? json.data : [];
    return data
        .map((item) => ({
            src: item.thumbURL || item.middleURL || '',
            alt: item.fromPageTitleEnc || item.fromPageTitle || '',
        }))
        .filter((image) => /^https?:\/\//.test(image.src));
}

// Bing：图片信息藏在 <a class="iusc" m="..."> 的 JSON 字符串里。
function buildBingUrl(word, page = randomPage(BING_PAGES)) {
    const params = new URLSearchParams({
        q: word,
        first: String(1 + page * 20),
        count: '20',
        adlt: 'off',
        mmasync: '1',
    });
    return `https://www.bing.com/images/async?${params}`;
}

function parseBing(html) {
    const images = [];
    const pattern = /<a[^>]+m="([^"]+)"/g;
    for (const match of String(html).matchAll(pattern)) {
        try {
            const item = JSON.parse(decodeEntities(match[1]));
            const src = item.murl || item.turl;
            if (/^https?:\/\//.test(src)) {
                images.push({ src, alt: item.t || item.ttitle || '' });
            }
        } catch {
            // 个别条目格式异常时跳过，不影响整批结果。
        }
    }
    return images;
}

// 360：直接返回 JSON；只取 thumb 系列，原图有不少是 http，会被 https 页面拦截。
function buildSo360Url(word) {
    const params = new URLSearchParams({ q: word, pd: '1', pn: '30', correct: word });
    return `https://image.so.com/j?${params}`;
}

function parseSo360(json) {
    const list = Array.isArray(json && json.list) ? json.list : [];
    return list
        .map((item) => ({
            src: item.thumb || item.thumb_bak || '',
            alt: item.title || '',
        }))
        .filter((image) => /^https?:\/\//.test(image.src));
}

// Picsum：没有关键词时的随机图池，接口本身只提供随机照片。
function buildPicsumUrl(page = randomPage(PICSUM_PAGES)) {
    return `https://picsum.photos/v2/list?page=${page + 1}&limit=30`;
}

function parsePicsum(json) {
    const list = Array.isArray(json) ? json : [];
    return list
        .map((item) => ({ src: item.download_url || '', alt: item.author || '' }))
        .filter((image) => /^https?:\/\//.test(image.src));
}

/* ================================================================= *
 * 抓取与图池
 * ================================================================= */

// 请求头、超时、错误码统一在这里处理，图源函数只关心解析。
async function getText(url, referer) {
    const response = await fetch(url, {
        headers: {
            'User-Agent': USER_AGENT,
            'Accept': 'application/json,text/html;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9',
            'Referer': referer,
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.text();
}

async function fromBaidu(word) {
    const json = JSON.parse(await getText(buildBaiduUrl(word), 'https://image.baidu.com/'));
    return parseBaidu(json);
}

async function fromBing(word) {
    const html = await getText(buildBingUrl(word), 'https://www.bing.com/');
    return parseBing(html);
}

async function fromSo360(word) {
    const json = JSON.parse(await getText(buildSo360Url(word), 'https://image.so.com/'));
    return parseSo360(json);
}

async function fromPicsum() {
    const json = JSON.parse(await getText(buildPicsumUrl(), 'https://picsum.photos/'));
    return parsePicsum(json);
}

const SOURCES = [fromBaidu, fromBing, fromSo360];
const RANDOM_SOURCES = [fromPicsum];

async function collect(word) {
    const now = Date.now();
    const cached = cache.get(word);
    if (cached && now < cached.expires) return cached.images;

    // 空关键词表示「随便来一张」，走 Picsum；有关键词才走三家搜索引擎。
    const sources = word ? SOURCES : RANDOM_SOURCES;

    // 同一关键词 2 秒内的重复请求复用上次结果；换关键词则立即重新抓。
    if (now - lastFetch < MIN_FETCH_INTERVAL && word === lastPoolWord) return lastPool;
    lastFetch = now;

    // 一个源挂掉不影响其他源。
    const results = await Promise.allSettled(sources.map((fetchImages) => fetchImages(word)));
    const images = results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
    lastPool = images;
    lastPoolWord = word;

    if (images.length) {
        if (cache.size >= 50) cache.delete(cache.keys().next().value);
        cache.set(word, { images, expires: now + CACHE_TTL });
    }
    return images;
}

/* ================================================================= *
 * 页面渲染
 * ================================================================= */

function render(images) {
    const list = images.length ? images : [{ src: FALLBACK_IMAGE, alt: '暂无图片' }];
    const cards = list.map((image) => `
        <div class="item"><a href="${escapeHtml(image.src)}" target="_blank" rel="noreferrer">
            <img src="${escapeHtml(image.src)}" alt="${escapeHtml(image.alt || '随机图片')}" loading="lazy">
        </a></div>`).join('');

    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/favicon.ico" type="image/x-icon">
<title>随机图片</title>
<style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 16px; background: #fafafa; color: #111827; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
    .gallery { max-width: 1160px; margin: 0 auto; column-count: 2; column-gap: 12px; }
    .item { break-inside: avoid; margin: 0 0 12px; }
    .item a { display: block; }
    .item img { display: block; width: 100%; height: auto; padding: 4px; background: #fff; border: 1px solid #e5e7eb; border-radius: 6px; }
    .credit { max-width: 1160px; margin: 16px auto 0; text-align: right; color: #9ca3af; font-size: 14px; }
    @media (min-width: 768px) { .gallery { column-count: 3; } }
    @media (min-width: 1200px) { .gallery { column-count: 4; } }
</style>
</head>
<body>
<main class="gallery">${cards}
</main>
<p class="credit">@Money</p>
</body>
</html>`;
}

/* ================================================================= *
 * HTTP 服务
 * ================================================================= */

function createServer() {
    return http.createServer(async (req, res) => {
        try {
            const url = new URL(req.url || '/', 'http://localhost');
            if (url.pathname === '/favicon.ico') {
                res.writeHead(200, { 'Content-Type': 'image/x-icon' });
                res.end(FAVICON);
                return;
            }
            const word = (url.searchParams.get('w') || '').trim();
            const images = await collect(word);
            console.log(`${new Date().toLocaleString()} ${word || '随机'} -> ${images.length}`);
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(render(pick(images)));
        } catch (err) {
            console.error('[random-image] 请求处理失败:', err.message);
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('服务暂时不可用');
        }
    });
}

// 只有直接运行时才监听端口，方便测试 require。
if (require.main === module) {
    createServer().listen(PORT, () => console.log(`random-image listening on ${PORT}`));
}

module.exports = {
    createServer,
    collect,
    pick,
    render,
    escapeHtml,
    parseBaidu,
    parseBing,
    parseSo360,
    parsePicsum,
    buildBaiduUrl,
    buildBingUrl,
    buildSo360Url,
    buildPicsumUrl,
};
