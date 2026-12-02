'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    escapeHtml,
    parseBaidu,
    parseBing,
    parseSo360,
    parsePicsum,
    buildBaiduUrl,
    buildBingUrl,
    buildSo360Url,
    buildPicsumUrl,
    pick,
    render,
} = require('../src/random-image-app');

test('escapeHtml 转义属性中的特殊字符', () => {
    assert.equal(escapeHtml('<a "x" \'y\'>'), '&lt;a &quot;x&quot; &#39;y&#39;&gt;');
});

test('parseBaidu 提取缩略图与标题并过滤空地址', () => {
    const json = {
        data: [
            { thumbURL: 'https://img.example/1.jpg', fromPageTitleEnc: '第一张' },
            { middleURL: 'https://img.example/2.jpg', fromPageTitle: '第二张' },
            { thumbURL: '' },
        ],
    };
    assert.deepEqual(parseBaidu(json), [
        { src: 'https://img.example/1.jpg', alt: '第一张' },
        { src: 'https://img.example/2.jpg', alt: '第二张' },
    ]);
});

test('parseBing 解码 m 属性并提取原图地址', () => {
    const html = '<a class="iusc" m="{&quot;murl&quot;:&quot;https://img.example/a.jpg&quot;,&quot;turl&quot;:&quot;https://t.example/a.jpg&quot;,&quot;t&quot;:&quot;标题&quot;}"></a>'
        + '<a class="iusc" m="{&quot;turl&quot;:&quot;https://t.example/b.jpg&quot;}"></a>';
    assert.deepEqual(parseBing(html), [
        { src: 'https://img.example/a.jpg', alt: '标题' },
        { src: 'https://t.example/b.jpg', alt: '' },
    ]);
});

test('parseSo360 提取 https 缩略图与标题', () => {
    const json = {
        list: [
            { thumb: 'https://p0.ssl.qhimgs1.com/a.jpg', title: '第一张' },
            { thumb_bak: 'https://p0.ssl.qhimgs1.com/b.jpg', title: '第二张' },
            { img: 'http://example.com/c.jpg' },
        ],
    };
    assert.deepEqual(parseSo360(json), [
        { src: 'https://p0.ssl.qhimgs1.com/a.jpg', alt: '第一张' },
        { src: 'https://p0.ssl.qhimgs1.com/b.jpg', alt: '第二张' },
    ]);
});

test('parsePicsum 提取随机图地址与作者', () => {
    const json = [
        { download_url: 'https://picsum.photos/id/0/5000/3333', author: 'Alejandro' },
        { download_url: '' },
    ];
    assert.deepEqual(parsePicsum(json), [
        { src: 'https://picsum.photos/id/0/5000/3333', alt: 'Alejandro' },
    ]);
});

test('buildBaiduUrl 与 buildBingUrl 使用关键词和页码', () => {
    const baidu = new URL(buildBaiduUrl('新垣结衣', 3));
    assert.equal(baidu.searchParams.get('word'), '新垣结衣');
    assert.equal(baidu.searchParams.get('pn'), '90');
    assert.equal(baidu.searchParams.get('rn'), '30');

    const bing = new URL(buildBingUrl('新垣结衣', 2));
    assert.equal(bing.searchParams.get('q'), '新垣结衣');
    assert.equal(bing.searchParams.get('first'), '41');

    const so360 = new URL(buildSo360Url('新垣结衣'));
    assert.equal(so360.searchParams.get('q'), '新垣结衣');
    assert.equal(so360.searchParams.get('pd'), '1');
    assert.equal(so360.searchParams.get('pn'), '30');

    const picsum = new URL(buildPicsumUrl(3));
    assert.equal(picsum.searchParams.get('page'), '4');
    assert.equal(picsum.searchParams.get('limit'), '30');
});

test('pick 返回指定数量且不修改原数组', () => {
    const source = [1, 2, 3, 4, 5];
    const result = pick(source, 3);
    assert.equal(result.length, 3);
    assert.equal(source.length, 5);
    result.forEach((item) => assert.ok(source.includes(item)));
});

test('render 空结果使用内联兜底图，且不带外链脚本', () => {
    const html = render([]);
    assert.match(html, /data:image\/svg\+xml/);
    assert.doesNotMatch(html, /bootcdn|jquery|masonry/i);
    assert.match(html, /@Money/);
});
