// 批注文本清洗 / Markdown 识别测试。
// 背景：AI 写入的批注是完整 Markdown，展示层按 hasMarkdownSyntax 分流——
// 有结构就富文本渲染，纯文本原样显示。这里钉住两侧边界：
//   · AI 批注必须被识别出来（否则又退化成源码外泄）；
//   · 普通手写批注不能被误判（否则换行被 Markdown 合并、星号被吃掉）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import {
	blockRemoteImagesInDom,
	cleanAnnotationText,
	csvEscapeCell,
	escapeHtmlText,
	hasMarkdownSyntax,
	isSafeCustomBgUri,
	sanitizeCssFontStack,
	sanitizeExportFileName,
	sanitizeVaultFolder,
	stripMarkdown,
	stripRemoteMarkdownImages,
} from '../src/text-utils.ts';

/** 虚构样本（不取自任何真实笔记）：标题 + 加粗 + 引用 + 列表 + 表格 + 分割线 */
const AI_COMMENT = [
	'## 示例概念：日常收纳的分层方法',
	'',
	'### 一、概念内涵',
	'',
	'**分层收纳** 指的是按使用频率安排存放位置。',
	'',
	'> 把常用的东西放在抬手就能拿到的地方。',
	'',
	'- 常用物品放外层',
	'- 换季物品放高处',
	'',
	'| 维度 | 说明 |',
	'|------|------|',
	'| 频率 | 高者易取 |',
	'',
	'---',
].join('\n');

test('AI 批注（标题/引用/列表/表格）被识别为 Markdown', () => {
	assert.equal(hasMarkdownSyntax(AI_COMMENT), true);
});

test('单行加粗也会被识别', () => {
	assert.equal(hasMarkdownSyntax('结论：**分层收纳**适合小房间。'), true);
});

test('手写纯文本批注不误判（含换行、冒号、书名号）', () => {
	const handwritten = [
		'周末整理行李，按清单逐项勾选。',
		'这里的说法很直白：先重后轻。',
		'（1）先看天气预报，2 再看路线。',
	].join('\n');
	assert.equal(hasMarkdownSyntax(handwritten), false);
});

test('空批注不算 Markdown', () => {
	assert.equal(hasMarkdownSyntax(''), false);
	assert.equal(hasMarkdownSyntax('   \n  '), false);
});

test('stripMarkdown 把块级标记全部压平，不残留源码符号', () => {
	const flat = stripMarkdown(AI_COMMENT);
	assert.ok(!/^[ \t]{0,3}>/m.test(flat), '不应残留引用符 >');
	assert.ok(!/^[ \t]{0,3}#{1,6}[ \t]/m.test(flat), '不应残留标题符 #');
	assert.ok(!/^[ \t]{0,3}[-*+][ \t]/m.test(flat), '不应残留列表符 -');
	assert.ok(!/\|/.test(flat), '不应残留表格竖线');
	assert.ok(!/\*\*/.test(flat), '不应残留加粗符 **');
	assert.ok(!/^[ \t]{0,3}-{3,}[ \t]*$/m.test(flat), '不应残留分割线');
	// 内容本身要留下
	assert.ok(flat.includes('分层收纳'));
	assert.ok(flat.includes('常用物品放外层'));
});

test('cleanAnnotationText 仍会去掉「批注：×××」标题行', () => {
	assert.equal(cleanAnnotationText('**批注：示例释义**\n正文内容'), '正文内容');
});

test('escapeHtmlText：导出笔记前转义标签/属性/引号', () => {
	const out = escapeHtmlText('<img src=x onerror="alert(1)"> & \'q\'');
	assert.equal(out, '&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;q&#39;');
	assert.ok(!out.includes('<'));
});

test('sanitizeExportFileName：剥离路径穿越、控制字符与保留字符', () => {
	assert.equal(sanitizeExportFileName('../../etc/passwd'), 'etc passwd');
	assert.equal(sanitizeExportFileName('a/b\\c:d*e?f"g<h>i|j'), 'a b c d e f g h i j');
	assert.equal(sanitizeExportFileName('  ..  '), '未命名');
	assert.equal(sanitizeExportFileName(''), '未命名');
	assert.equal(sanitizeExportFileName('书名\u0000\u001b\u202e - 批注笔记'), '书名 - 批注笔记');
	assert.ok(sanitizeExportFileName('x'.repeat(200)).length <= 80);
	assert.equal(sanitizeExportFileName('正常书名 - 批注笔记'), '正常书名 - 批注笔记');
});

test('sanitizeVaultFolder：只保留 vault 内相对路径段', () => {
	assert.equal(sanitizeVaultFolder('FleurEpub/notes'), 'FleurEpub/notes');
	assert.equal(sanitizeVaultFolder('../../outside'), 'outside');
	assert.equal(sanitizeVaultFolder('/abs/path'), 'abs/path');
	assert.equal(sanitizeVaultFolder('C:\\temp\\x'), 'temp/x');
	assert.equal(sanitizeVaultFolder('a//./b/../c'), 'a/b/c');
	assert.equal(sanitizeVaultFolder('  '), '');
});


test('isSafeCustomBgUri：仅认可光栅图 base64 data URI，阻断 CSS 注入载荷', () => {
	assert.equal(isSafeCustomBgUri('data:image/jpeg;base64,/9j/4AAQSkZJRg=='), true);
	assert.equal(isSafeCustomBgUri('data:image/png;base64,iVBORw0KGgo='), true);
	assert.equal(isSafeCustomBgUri('data:image/svg+xml;base64,PHN2Zz4='), false);
	assert.equal(isSafeCustomBgUri('data:image/jpeg;base64,abc");} body{display:none}'), false);
	assert.equal(isSafeCustomBgUri('https://evil.example/bg.jpg'), false);
	assert.equal(isSafeCustomBgUri(''), false);
});

test('sanitizeCssFontStack：阻断声明/规则逃逸，保留合法字体栈', () => {
	assert.equal(sanitizeCssFontStack('"Songti SC", "STSong", serif'), '"Songti SC", "STSong", serif');
	assert.ok(!sanitizeCssFontStack('"A";} body{display:none}').includes(';'));
	assert.ok(!sanitizeCssFontStack('"A"}; body{color:red').includes('}'));
	assert.ok(!sanitizeCssFontStack('url(https://evil.example/x)').includes('('));
	assert.equal(sanitizeCssFontStack(''), '"Songti SC", "STSong", "SimSun", serif');
});

test('stripRemoteMarkdownImages：降级远程图片语法，保留本地与普通链接', () => {
	const md = '图 ![封面](https://evil.example/p.png) 与 ![本地](data:image/png;base64,abc) 与 [链接](https://example.com)';
	const out = stripRemoteMarkdownImages(md);
	assert.ok(out.includes('[已拦截远程图片：封面]'));
	assert.ok(!out.includes('evil.example/p.png'));
	assert.ok(out.includes('![本地](data:image/png;base64,abc)'));
	assert.ok(out.includes('[链接](https://example.com)'));
});

test('blockRemoteImagesInDom：远程 <img> 替换为占位文本，本地图片保留', () => {
	const dom = new JSDOM('<!doctype html><body><div id="r"><img src="https://evil.example/x.png" alt="追踪"><img src="data:image/png;base64,abc"></div></body>');
	const doc = dom.window.document;
	const root = doc.getElementById('r') as unknown as HTMLElement;
	blockRemoteImagesInDom(root);
	const imgs = root.querySelectorAll('img');
	assert.equal(imgs.length, 1);
	assert.equal(imgs[0].getAttribute('src'), 'data:image/png;base64,abc');
	assert.ok(root.textContent?.includes('[已拦截远程图片：追踪]'));
});

test('csvEscapeCell：防公式注入并正确转义引号/逗号', () => {
	assert.equal(csvEscapeCell('=cmd|calc'), "'=cmd|calc");
	assert.equal(csvEscapeCell('+1'), "'+1");
	assert.equal(csvEscapeCell('@x'), "'@x");
	assert.equal(csvEscapeCell('a,b'), '"a,b"');
	assert.equal(csvEscapeCell('a"b'), '"a""b"');
	assert.equal(csvEscapeCell('普通释义'), '普通释义');
});
