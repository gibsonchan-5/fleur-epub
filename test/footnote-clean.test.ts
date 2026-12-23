// 脚注注码清洗 / 识别 / 分段测试。
// 背景：选区与旧批注引文需要剔除脚注注码，但数学书公式编号、年份括号、参考文献上标
// 都不能误伤；跨章旧批注走离线 XML 文档解析，命名空间属性识别须与实时 HTML 一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import {
	cleanTextWithFootnoteRefs,
	collectFootnoteRefsInRange,
	excludeFootnoteRectsFromRange,
	getRangeTextWithout,
	mergeAdjacentRects,
} from '../src/footnote-clean.ts';
import {
	extractFootnoteText,
	isFootnoteLink,
	isFootnoteLinkLike,
	sliceFootnoteTextByMarker,
} from '../src/footnote-core.ts';

function htmlDoc(body: string): Document {
	return new JSDOM(`<!doctype html><html><body>${body}</body></html>`).window.document;
}

function xhtmlDoc(body: string): Document {
	const html = `<?xml version="1.0" encoding="utf-8"?>`
		+ `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">`
		+ `<head><title>t</title></head><body>${body}</body></html>`;
	return new JSDOM(html, { contentType: 'application/xhtml+xml' }).window.document;
}

function rangeOver(doc: Document, startId: string, endId: string = startId): Range {
	const start = doc.getElementById(startId);
	const end = doc.getElementById(endId);
	assert.ok(start && end, `缺少测试元素 ${startId} / ${endId}`);
	const range = doc.createRange();
	range.setStart(start, 0);
	range.setEnd(end, end.childNodes.length);
	return range;
}

function fakeRect(left: number, top: number, right: number, bottom: number): DOMRect {
	return {
		left, top, right, bottom,
		width: right - left, height: bottom - top,
		x: left, y: top,
	} as DOMRect;
}

test('HTML 选区：剔除 <sup> 包裹的脚注注码，保留正文与年份', () => {
	const doc = htmlDoc(
		'<p id="p1">相传成书于某年（720）<a href="#fn1"><sup>[1]</sup></a>，后修订。</p>'
		+ '<aside id="fn1"><p>注文</p></aside>',
	);
	const range = rangeOver(doc, 'p1');
	const refs = collectFootnoteRefsInRange(range, undefined);
	assert.equal(refs.length, 1);
	assert.equal(refs[0]!.tagName.toLowerCase(), 'a');
	assert.equal(cleanTextWithFootnoteRefs(range, undefined), '相传成书于某年（720），后修订。');
});

test('跨段选区：保留段落换行且剔除注码', () => {
	const doc = htmlDoc(
		'<p id="p1">甲乙<a href="#fn1"><sup>[1]</sup></a>丙</p>'
		+ '<p id="p2">丁戊</p>'
		+ '<aside id="fn1"><p>注</p></aside>',
	);
	const cleaned = cleanTextWithFootnoteRefs(rangeOver(doc, 'p1', 'p2'), undefined);
	assert.equal(cleaned, '甲乙丙\n丁戊');
});

test('数学书：交叉引用与普通数字不当作注码', () => {
	const doc = htmlDoc(
		'<p id="p1">由式<a href="#eq1">(1)</a>可得 x=1，见<a href="#n1">1</a>。</p>'
		+ '<p id="eq1" class="equation">x=1</p>'
		+ '<p id="n1">尾注</p>',
	);
	const range = rangeOver(doc, 'p1');
	assert.equal(collectFootnoteRefsInRange(range, undefined).length, 0);
	assert.equal(cleanTextWithFootnoteRefs(range, undefined), null);
});

test('注释块内的回链不当作正文注码', () => {
	const doc = htmlDoc(
		'<p id="p1">正文<a href="#fn1">[1]</a></p>'
		+ '<aside id="fn1"><p id="np">注文。<a href="#p1">[1]</a></p></aside>',
	);
	const range = rangeOver(doc, 'np');
	assert.equal(collectFootnoteRefsInRange(range, undefined).length, 0);
	assert.equal(cleanTextWithFootnoteRefs(range, undefined), null);
});

test('仅选中注码：清洗结果为空，调用方据此拒绝创建批注', () => {
	const doc = htmlDoc(
		'<p id="p1">正文<a id="a" href="#fn1"><sup>[1]</sup></a></p>'
		+ '<aside id="fn1"><p>注</p></aside>',
	);
	const range = doc.createRange();
	range.selectNodeContents(doc.getElementById('a')!);
	assert.equal(cleanTextWithFootnoteRefs(range, undefined), null);
	const refs = collectFootnoteRefsInRange(range, undefined);
	assert.equal(getRangeTextWithout(range, refs).trim(), '');
});

test('class 兜底：复数类名 footnotes / note 目标仍识别，参考文献目标不误伤', () => {
	const doc = htmlDoc(
		'<p id="p1">文<a id="a1" href="#n1" class="footnotes">1</a></p>'
		+ '<p id="n1" class="note">注文。</p>'
		+ '<p id="p2">文<a id="a2" href="#ref1"><sup>[1]</sup></a></p>'
		+ '<p id="ref1" class="bibliography">[1] 某书</p>',
	);
	const a1 = doc.getElementById('a1')!;
	const n1 = doc.getElementById('n1')!;
	assert.equal(isFootnoteLinkLike(a1, n1), true);
	assert.equal(isFootnoteLink(a1, n1), true);
	const a2 = doc.getElementById('a2')!;
	const ref1 = doc.getElementById('ref1')!;
	assert.equal(isFootnoteLinkLike(a2, ref1), false);
	assert.equal(isFootnoteLink(a2, ref1), true);
});

test('跨章离线 XML 文档：epub:type=noteref 的纯数字锚点与非锚点都能识别', () => {
	const doc = xhtmlDoc(
		'<p id="p1">正文<a id="r1" href="#fn1" epub:type="noteref">1</a>'
		+ '与<span id="s2" epub:type="noteref">[2]</span>。</p>'
		+ '<aside id="fn1" epub:type="footnote"><p>注文</p></aside>',
	);
	const range = rangeOver(doc, 'p1');
	const refs = collectFootnoteRefsInRange(range, 'ch1.xhtml');
	assert.deepEqual(refs.map((el) => el.id).sort(), ['r1', 's2']);
	assert.equal(cleanTextWithFootnoteRefs(range, 'ch1.xhtml'), '正文与。');
});

test('跨章引用：目标不在本文档时按保守形态识别', () => {
	const doc = htmlDoc('<p id="p1">正文<a href="notes.xhtml#n1"><sup>3</sup></a>。</p>');
	assert.equal(cleanTextWithFootnoteRefs(rangeOver(doc, 'p1'), 'chapter1.xhtml'), '正文。');
});

test('脚注序号分段：年份括号不再截断注文，序号必须连续递增', () => {
	assert.equal(
		sliceFootnoteTextByMarker('（1）相传成书于某年（720），后修订。（2）乙文。', 1),
		'（1）相传成书于某年（720），后修订。',
	);
	assert.equal(
		sliceFootnoteTextByMarker('（1）相传成书于某年（720），后修订。（2）乙文。', 2),
		'（2）乙文。',
	);
	assert.equal(sliceFootnoteTextByMarker('[1]甲文[2]乙文', 2), '[2]乙文');
	assert.equal(sliceFootnoteTextByMarker('[1]甲文 [3]乙文', 1), null);
	assert.equal(sliceFootnoteTextByMarker('正文（720）无注码', 1), null);
});

test('extractFootnoteText：平铺注文按连续序号分段，年份保留', () => {
	const doc = htmlDoc('<div><p id="notes">[1] 相传成书于某年（720），后修订。[2] 第二注。</p></div>');
	const el = doc.getElementById('notes')!;
	assert.equal(extractFootnoteText(el, '[1]'), '相传成书于某年（720），后修订。');
	assert.equal(extractFootnoteText(el, '[2]'), '第二注。');
});

test('矩形合并：同一行相邻合并、跨注码留空不合并、换行不合并', () => {
	const merged = mergeAdjacentRects([
		fakeRect(0, 0, 20, 16),
		fakeRect(20, 0, 45, 16),
		fakeRect(55, 0, 80, 16),
		fakeRect(0, 18, 30, 34),
	]);
	assert.equal(merged.length, 3);
	assert.deepEqual(
		[merged[0]!.left, merged[0]!.right, merged[0]!.top, merged[0]!.bottom],
		[0, 45, 0, 16],
	);
	assert.deepEqual([merged[1]!.left, merged[1]!.right], [55, 80]);
	assert.deepEqual([merged[2]!.left, merged[2]!.right, merged[2]!.top], [0, 30, 18]);
});

test('矩形合并：竖排同一列相邻合并', () => {
	const merged = mergeAdjacentRects([
		fakeRect(10, 0, 26, 20),
		fakeRect(10, 20, 26, 45),
	]);
	assert.equal(merged.length, 1);
	assert.deepEqual(
		[merged[0]!.left, merged[0]!.top, merged[0]!.right, merged[0]!.bottom],
		[10, 0, 26, 45],
	);
});

test('excludeFootnoteRectsFromRange：剔除注码矩形，重算失败保持上次有效结果', () => {
	const dom = new JSDOM(
		'<!doctype html><html><body>'
		+ '<p id="p1">正文<a href="#fn1"><sup>[1]</sup></a>余文</p>'
		+ '<aside id="fn1"><p>注</p></aside>'
		+ '</body></html>',
	);
	const win = dom.window;
	const doc = win.document;
	const range = rangeOver(doc, 'p1');
	let failSubrange = false;
	const fakeList = (rects: DOMRect[]): DOMRectList => rects as unknown as DOMRectList;
	const fullRect = fakeRect(0, 0, 100, 10);
	// jsdom 无排版：给子 Range 按文本长度伪造矩形（合并后宽度 2 字 × 10 = 20）
	Object.defineProperty(win.Range.prototype, 'getClientRects', {
		configurable: true,
		value(this: Range) {
			if (this === range) return fakeList([fullRect]);
			if (failSubrange) throw new Error('layout unavailable');
			const len = this.toString().length;
			return fakeList(len ? [fakeRect(0, 0, len * 10, 10)] : []);
		},
	});
	const refs = collectFootnoteRefsInRange(range, undefined);
	assert.equal(refs.length, 1);
	assert.equal(excludeFootnoteRectsFromRange(range, refs), true);
	assert.equal(range.getClientRects()[0]!.width, 20);
	failSubrange = true;
	assert.equal(range.getClientRects()[0]!.width, 20);
});
