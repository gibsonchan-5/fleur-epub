// 批注归属路径（合集子书 / 章节）测试。
// 覆盖：嵌套目录、平铺目录分组、正文标题兜底、目录锚点缺失、普通单本书不变、路径清理与导出分组树。
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import {
	BookLocationResolver,
	annotationLocationPath,
	cleanLocationPath,
	collectDocumentHeadings,
	flattenTocEntries,
	formatLocationPath,
	groupAnnotationsByLocation,
	groupByLocationPath,
	headingOutlineBefore,
	inferFlatTocPaths,
	locationHeadingLevel,
	normalizeLocationLabel,
	type FlatTocEntry,
	type LocationTocItem,
} from '../src/annotation-location.ts';
import { compareAnnotationCfi, sortAnnotationsForDisplay } from '../src/annotation-order.ts';

function htmlDoc(body: string): Document {
	return new JSDOM(`<!doctype html><html><body>${body}</body></html>`).window.document;
}

function xhtmlDoc(body: string): Document {
	const xml = '<?xml version="1.0" encoding="utf-8"?>'
		+ '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
		+ `<head><title>t</title></head><body>${body}</body></html>`;
	return new JSDOM(xml, { contentType: 'application/xhtml+xml' }).window.document;
}

/** 选区起点落在元素文本开头（或元素本身起点） */
function rangeAt(doc: Document, id: string): Range {
	const el = doc.getElementById(id);
	assert.ok(el, `缺少测试元素 #${id}`);
	const range = doc.createRange();
	const first = el.firstChild;
	if (first && first.nodeType === 3) range.setStart(first, 0);
	else range.setStart(el, 0);
	range.collapse(true);
	return range;
}

interface FakeBookOptions {
	toc: LocationTocItem[];
	docs: Record<string, Document>;
	files: string[];
	bookTitle?: string;
	onGetDoc?: (index: number) => void;
}

function makeBook(opts: FakeBookOptions) {
	const indexByFile = new Map(opts.files.map((file, i) => [file, i] as const));
	const book = {
		toc: opts.toc,
		metadata: { title: opts.bookTitle ?? '' },
		resolveHref(href: string) {
			if (/^[a-z]+:/i.test(href)) return null;
			const path = href.split('#')[0];
			const index = indexByFile.get(path);
			return typeof index === 'number' ? { index } : null;
		},
		sections: opts.files.map((file) => ({
			id: file,
			createDocument: () => opts.docs[file],
		})),
	};
	const resolver = new BookLocationResolver({
		book,
		bookTitle: opts.bookTitle,
		getDoc: async (index: number) => {
			opts.onGetDoc?.(index);
			return opts.docs[opts.files[index]] ?? null;
		},
	});
	return { book, resolver };
}

function flatEntries(labels: string[]): FlatTocEntry[] {
	return labels.map((label, i) => ({
		id: i,
		label,
		href: `s${i}.xhtml`,
		depth: 0,
		parentId: null,
		sectionIndex: i,
		fragment: '',
		labels: [label],
	}));
}

test('嵌套目录：合集按 Range 定位到子书 + 章节（同名章节不串书）', async () => {
	const docA = htmlDoc(
		'<h1 id="book-a">书A</h1>'
		+ '<h2 id="c1">第一章 甲</h2><p id="p1">甲内容。</p>'
		+ '<h2 id="c2">第二章 乙</h2><p id="p2">乙内容。</p>',
	);
	const docB = htmlDoc(
		'<h1 id="book-b">书B</h1>'
		+ '<h2 id="c1">第一章 丙</h2><p id="p1">丙内容。</p>',
	);
	const { resolver } = makeBook({
		files: ['s1.xhtml', 's2.xhtml'],
		docs: { 's1.xhtml': docA, 's2.xhtml': docB },
		bookTitle: '大合集',
		toc: [
			{
				label: '书A',
				href: 's1.xhtml',
				subitems: [
					{ label: '第一章 甲', href: 's1.xhtml#c1' },
					{ label: '第二章 乙', href: 's1.xhtml#c2' },
				],
			},
			{
				label: '书B',
				href: 's2.xhtml',
				subitems: [{ label: '第一章 丙', href: 's2.xhtml#c1' }],
			},
		],
	});

	assert.deepEqual(await resolver.resolve(0, rangeAt(docA, 'p1')), ['书A', '第一章 甲']);
	assert.deepEqual(await resolver.resolve(0, rangeAt(docA, 'p2')), ['书A', '第二章 乙']);
	assert.deepEqual(await resolver.resolve(1, rangeAt(docB, 'p1')), ['书B', '第一章 丙']);
	// 子书扉页（第一个章节锚点之前）：只归属到子书
	assert.deepEqual(await resolver.resolve(0, rangeAt(docA, 'book-a')), ['书A']);
});

test('嵌套目录：与整本书名相同的顶层只作冗余段去掉，普通单本书导出结构不变', async () => {
	const doc = htmlDoc('<h1>书名</h1><h2 id="c1">第一章</h2><p id="p1">内容。</p>');
	const { resolver } = makeBook({
		files: ['s1.xhtml'],
		docs: { 's1.xhtml': doc },
		bookTitle: '书名',
		toc: [{ label: '书名', href: 's1.xhtml', subitems: [{ label: '第一章', href: 's1.xhtml#c1' }] }],
	});
	assert.deepEqual(await resolver.resolve(0, rangeAt(doc, 'p1')), ['第一章']);
});

test('平铺目录：非章节项 + 章节项重复出现时推断子书分组，普通单本书不误判', async () => {
	const docs = {
		's0.xhtml': htmlDoc('<h1>书A</h1><p id="p1">作者</p>'),
		's1.xhtml': htmlDoc('<h2>第一章</h2><p id="p1">甲。</p>'),
		's2.xhtml': htmlDoc('<h2>第二章</h2><p id="p1">乙。</p>'),
		's3.xhtml': htmlDoc('<h1>书B</h1><p id="p1">作者</p>'),
		's4.xhtml': htmlDoc('<h2>第一章</h2><p id="p1">丙。</p>'),
	};
	const files = ['s0.xhtml', 's1.xhtml', 's2.xhtml', 's3.xhtml', 's4.xhtml'];
	const { resolver } = makeBook({
		files,
		docs,
		bookTitle: '大合集',
		toc: [
			{ label: '书A', href: 's0.xhtml' },
			{ label: '第一章', href: 's1.xhtml' },
			{ label: '第二章', href: 's2.xhtml' },
			{ label: '书B', href: 's3.xhtml' },
			{ label: '第一章', href: 's4.xhtml' },
		],
	});
	assert.deepEqual(await resolver.resolve(0, rangeAt(docs['s0.xhtml'], 'p1')), ['书A']);
	assert.deepEqual(await resolver.resolve(1, rangeAt(docs['s1.xhtml'], 'p1')), ['书A', '第一章']);
	assert.deepEqual(await resolver.resolve(3, rangeAt(docs['s3.xhtml'], 'p1')), ['书B']);
	assert.deepEqual(await resolver.resolve(4, rangeAt(docs['s4.xhtml'], 'p1')), ['书B', '第一章']);

	// 普通单本书：序言 + 章节 + 后记（仅一个候选组）→ 不分组；扉页 h1 与书名相同会被去冗余
	const normalDocs = {
		's0.xhtml': htmlDoc('<h1>一本书</h1><p>作者</p>'),
		's1.xhtml': htmlDoc('<h2>第一章</h2><p id="p1">正文。</p>'),
		's2.xhtml': htmlDoc('<h2>第二章</h2><p id="p1">正文。</p>'),
		's3.xhtml': htmlDoc('<h1>后记</h1><p id="p1">后记正文。</p>'),
	};
	const normalFiles = ['s0.xhtml', 's1.xhtml', 's2.xhtml', 's3.xhtml'];
	const normal = makeBook({
		files: normalFiles,
		docs: normalDocs,
		bookTitle: '一本书',
		toc: [
			{ label: '一本书', href: 's0.xhtml' },
			{ label: '第一章', href: 's1.xhtml' },
			{ label: '第二章', href: 's2.xhtml' },
			{ label: '后记', href: 's3.xhtml' },
		],
	});
	assert.deepEqual(await normal.resolver.resolve(1, rangeAt(normalDocs['s1.xhtml'], 'p1')), ['第一章']);
	assert.deepEqual(await normal.resolver.resolve(2, rangeAt(normalDocs['s2.xhtml'], 'p1')), ['第二章']);
});

test('平铺目录：卷/部为分组标题时也成立（第一卷 → 第一章）', async () => {
	const docs = {
		's0.xhtml': htmlDoc('<p>卷一扉页</p>'),
		's1.xhtml': htmlDoc('<p id="p1">甲。</p>'),
		's2.xhtml': htmlDoc('<p id="p1">乙。</p>'),
		's3.xhtml': htmlDoc('<p>卷二扉页</p>'),
		's4.xhtml': htmlDoc('<p id="p1">丙。</p>'),
	};
	const files = ['s0.xhtml', 's1.xhtml', 's2.xhtml', 's3.xhtml', 's4.xhtml'];
	const { resolver } = makeBook({
		files,
		docs,
		bookTitle: '大合集',
		toc: [
			{ label: '第一卷 甲', href: 's0.xhtml' },
			{ label: '第一章', href: 's1.xhtml' },
			{ label: '第二章', href: 's2.xhtml' },
			{ label: '第二卷 乙', href: 's3.xhtml' },
			{ label: '第一章', href: 's4.xhtml' },
		],
	});
	assert.deepEqual(await resolver.resolve(1, rangeAt(docs['s1.xhtml'], 'p1')), ['第一卷 甲', '第一章']);
	assert.deepEqual(await resolver.resolve(4, rangeAt(docs['s4.xhtml'], 'p1')), ['第二卷 乙', '第一章']);
});

test('无目录：正文标题大纲给出章节路径；跨章节短标题页补子书层', async () => {
	// 同一文档内 h1 书 → h2 章 → h3 节，同级后者替换前者
	const single = htmlDoc(
		'<h1>子书甲</h1><h2>第一章</h2><h3>第一节</h3><p id="p1">内容。</p>'
		+ '<h2>第二章</h2><h3>第一节</h3><p id="p2">内容。</p>',
	);
	const singleRes = makeBook({
		files: ['s1.xhtml'],
		docs: { 's1.xhtml': single },
		bookTitle: '大合集',
		toc: [],
	}).resolver;
	assert.deepEqual(await singleRes.resolve(0, rangeAt(single, 'p1')), ['子书甲', '第一章', '第一节']);
	assert.deepEqual(await singleRes.resolve(0, rangeAt(single, 'p2')), ['子书甲', '第二章', '第一节']);

	// 每个章节一个文件、章节只写 h2：向前回看短标题页 h1 补上子书
	const docs = {
		's0.xhtml': htmlDoc('<h1>子书乙</h1><p>作者</p>'),
		's1.xhtml': htmlDoc('<h2>第一章</h2><p id="p1">' + '正文很长。'.repeat(120) + '</p>'),
		's2.xhtml': htmlDoc('<h2>第二章</h2><p id="p1">' + '正文很长。'.repeat(120) + '</p>'),
	};
	const files = ['s0.xhtml', 's1.xhtml', 's2.xhtml'];
	const { resolver } = makeBook({ files, docs, bookTitle: '大合集', toc: [] });
	assert.deepEqual(await resolver.resolve(2, rangeAt(docs['s2.xhtml'], 'p1')), ['子书乙', '第二章']);
});

test('跨章向前找子书标题页：仅在无目录或目录章节名重复时扫描；快路径不扫描', async () => {
	const docs = {
		's0.xhtml': htmlDoc('<h1>书A</h1><p>作者</p>'),
		's1.xhtml': htmlDoc('<h2>第一章</h2><p id="p1">甲。</p>'),
		's2.xhtml': htmlDoc('<h2>第二章</h2><p id="p1">乙。</p>'),
		's3.xhtml': htmlDoc('<h1>书B</h1><p>作者</p>'),
		's4.xhtml': htmlDoc('<h2>第一章</h2><p id="p1">丙。</p>'),
		's5.xhtml': htmlDoc('<h2>第二章</h2><p id="p1">丁。</p>'),
	};
	const files = ['s0.xhtml', 's1.xhtml', 's2.xhtml', 's3.xhtml', 's4.xhtml', 's5.xhtml'];
	const fetched: number[] = [];
	const duplicated = makeBook({
		files,
		docs,
		bookTitle: '大合集',
		onGetDoc: (i) => fetched.push(i),
		toc: [
			{ label: '第一章', href: 's1.xhtml' },
			{ label: '第二章', href: 's2.xhtml' },
			{ label: '第一章', href: 's4.xhtml' },
			{ label: '第二章', href: 's5.xhtml' },
		],
	});
	// 重复章节名 → 向后找到最近的子书标题页（书B）
	assert.deepEqual(await duplicated.resolver.resolve(4, rangeAt(docs['s4.xhtml'], 'p1')), ['书B', '第一章']);
	assert.ok(fetched.includes(3));

	// 创建批注的快路径（allowPrior=false）：跳过跨章扫描，只给到单级章节
	const fastFetched: number[] = [];
	const fast = makeBook({
		files,
		docs,
		bookTitle: '大合集',
		onGetDoc: (i) => fastFetched.push(i),
		toc: [
			{ label: '第一章', href: 's1.xhtml' },
			{ label: '第二章', href: 's2.xhtml' },
			{ label: '第一章', href: 's4.xhtml' },
			{ label: '第二章', href: 's5.xhtml' },
		],
	});
	assert.deepEqual(await fast.resolver.resolve(4, rangeAt(docs['s4.xhtml'], 'p1'), false), ['第一章']);
	assert.equal(fastFetched.length, 0);

	// 普通单本书：目录章节名唯一 → 不扫标题页（不额外解析章节文档）
	const plainFetched: number[] = [];
	const plainDocs = {
		's0.xhtml': htmlDoc('<h1>一本书</h1><p>作者</p>'),
		's1.xhtml': htmlDoc('<h2>第一章</h2><p id="p1">甲。</p>'),
		's2.xhtml': htmlDoc('<h2>第二章</h2><p id="p1">乙。</p>'),
	};
	const plain = makeBook({
		files: ['s0.xhtml', 's1.xhtml', 's2.xhtml'],
		docs: plainDocs,
		bookTitle: '一本书',
		onGetDoc: (i) => plainFetched.push(i),
		toc: [
			{ label: '第一章', href: 's1.xhtml' },
			{ label: '第二章', href: 's2.xhtml' },
		],
	});
	assert.deepEqual(await plain.resolver.resolve(2, rangeAt(plainDocs['s2.xhtml'], 'p1')), ['第二章']);
	assert.equal(plainFetched.length, 0);
});

test('目录锚点缺失/位于选区之后：跳过坏锚点，仍能落到正确目录项或章节首项', async () => {
	const doc = htmlDoc('<p id="front">卷首</p><h2 id="c2">第二章 乙</h2><p id="p2">内容。</p>');
	const { resolver } = makeBook({
		files: ['s0.xhtml'],
		docs: { 's0.xhtml': doc },
		bookTitle: '大合集',
		toc: [
			{ label: '第一章 甲', href: 's0.xhtml#missing' },
			{ label: '第二章 乙', href: 's0.xhtml#c2' },
		],
	});
	// 选区在第二章内：坏锚点跳过，命中第二章
	assert.deepEqual(await resolver.resolve(0, rangeAt(doc, 'p2')), ['第二章 乙']);
	// 选区在第二章锚点之前（且首个锚点缺失）：回落到该 section 首个目录项
	assert.deepEqual(await resolver.resolve(0, rangeAt(doc, 'front')), ['第一章 甲']);
});

test('目录项 href 指向无锚点的整文件：按 section 级目录项匹配', async () => {
	const doc = htmlDoc('<p id="p1">正文。</p>');
	const { resolver } = makeBook({
		files: ['s1.xhtml', 's2.xhtml'],
		docs: { 's1.xhtml': doc },
		bookTitle: '书',
		toc: [{ label: '第一章', href: 's1.xhtml' }, { label: '第二章', href: 's2.xhtml' }],
	});
	assert.deepEqual(await resolver.resolve(0, rangeAt(doc, 'p1')), ['第一章']);
});

test('XHTML 文档：标题识别与 epub:type 容器跳过（目录/脚注不参与大纲）', () => {
	const doc = xhtmlDoc(
		'<nav epub:type="toc"><h2>目录</h2></nav>'
		+ '<h1>书A</h1><h2>第一章</h2>'
		+ '<aside epub:type="footnote"><h3>注释标题</h3></aside>'
		+ '<p id="p1">正文。</p>',
	);
	const headings = collectDocumentHeadings(doc);
	assert.deepEqual(headings.map((h) => `${h.level}:${h.label}`), ['1:书A', '2:第一章']);
	const stack = headingOutlineBefore(headings, rangeAt(doc, 'p1'));
	assert.deepEqual(stack.map((h) => h.label), ['书A', '第一章']);
});

test('inferFlatTocPaths：平铺目录分组规则（两组门槛、连续候选前缀独立）', () => {
	assert.equal(inferFlatTocPaths(flatEntries(['序言', '第一章', '第二章', '后记'])).size, 0);
	assert.equal(inferFlatTocPaths(flatEntries(['书A', '第一章', '第二章'])).size, 0);

	const flat = inferFlatTocPaths(flatEntries(['书A', '第一章', '第二章', '书B', '第一章']));
	assert.deepEqual(flat.get(0), ['书A']);
	assert.deepEqual(flat.get(1), ['书A', '第一章']);
	assert.deepEqual(flat.get(2), ['书A', '第二章']);
	assert.deepEqual(flat.get(3), ['书B']);
	assert.deepEqual(flat.get(4), ['书B', '第一章']);

	const prefixed = inferFlatTocPaths(flatEntries(['上册', '书A', '第一章', '第二章', '下册', '书B', '第一章', '第二章']));
	assert.deepEqual(prefixed.get(0), ['上册']);
	assert.deepEqual(prefixed.get(1), ['书A']);
	assert.deepEqual(prefixed.get(2), ['书A', '第一章']);
	assert.deepEqual(prefixed.get(4), ['下册']);
	assert.deepEqual(prefixed.get(5), ['书B']);
	assert.deepEqual(prefixed.get(6), ['书B', '第一章']);
});

test('flattenTocEntries：保留父链/深度，解析 href 到 section，坏链接不抛错', () => {
	const entries = flattenTocEntries(
		[
			{
				label: ' 书A ',
				href: 's1.xhtml',
				subitems: [
					{ label: '第一章', href: 's1.xhtml#c1' },
					{ label: '外部', href: 'https://example.com/x' },
				],
			},
			{ label: '', href: 's2.xhtml' },
		],
		(href) => {
			if (href.startsWith('http')) throw new Error('bad');
			const path = href.split('#')[0];
			return path === 's1.xhtml' ? { index: 0 } : path === 's2.xhtml' ? { index: 1 } : null;
		},
	);
	assert.equal(entries.length, 4);
	assert.deepEqual(entries[0].labels, ['书A']);
	assert.deepEqual(entries[1].labels, ['书A', '第一章']);
	assert.equal(entries[1].depth, 1);
	assert.equal(entries[1].fragment, 'c1');
	assert.equal(entries[1].sectionIndex, 0);
	assert.equal(entries[2].sectionIndex, -1);
	assert.deepEqual(entries[3].labels, []);
});

test('路径清理 / 展示与批注存储兼容', () => {
	assert.deepEqual(cleanLocationPath([' 书A ', '书A', '第一章', '', '第一章']), ['书A', '第一章']);
	assert.deepEqual(cleanLocationPath(['书A', '第一章'], '书A'), ['第一章']);
	assert.deepEqual(cleanLocationPath(['书A'], '书A'), ['书A']);
	assert.deepEqual(cleanLocationPath(['书A\u200b', '第一章'], '大合集'), ['书A', '第一章']);
	assert.equal(normalizeLocationLabel('  第一章\n 标题\u200b '), '第一章 标题');

	assert.deepEqual(annotationLocationPath({ tocPath: ['书A', '第一章'], chapterLabel: '旧' }), ['书A', '第一章']);
	assert.deepEqual(annotationLocationPath({ tocPath: [], chapterLabel: ' 第一章 ' }), ['第一章']);
	assert.deepEqual(annotationLocationPath({ chapterLabel: '  ' }), []);
	assert.equal(formatLocationPath(['书A', '第一章']), '书A › 第一章');
	assert.equal(formatLocationPath([], '批注'), '批注');
	assert.equal(locationHeadingLevel(0), 2);
	assert.equal(locationHeadingLevel(1), 3);
	assert.equal(locationHeadingLevel(4), 6);
	assert.equal(locationHeadingLevel(9), 6);
});

test('groupByLocationPath：按完整路径建层级树，保留首次出现顺序，空路径归入兜底组', () => {
	const entries = [
		{ path: ['书A', '第一章'], item: 'a1' },
		{ path: ['书B', '第一章'], item: 'b1' },
		{ path: ['书A', '第二章'], item: 'a2' },
		{ path: [], item: 'x' },
		{ path: ['独立章'], item: 'c1' },
	];
	const tree = groupByLocationPath(entries, '未命名章节');
	assert.deepEqual(tree.map((n) => n.label), ['书A', '书B', '未命名章节', '独立章']);
	assert.deepEqual(tree[0].children.map((n) => n.label), ['第一章', '第二章']);
	assert.deepEqual(tree[0].children[0].items, ['a1']);
	assert.deepEqual(tree[0].children[1].items, ['a2']);
	assert.deepEqual(tree[1].children[0].items, ['b1']);
	assert.deepEqual(tree[2].items, ['x']);
	assert.deepEqual(tree[3].items, ['c1']);
});

test('共享阅读器归属解析的回退契约：chapterLabel 兜底与 tocPath 优先', () => {
	// annotationLocationPath 即 reader.resolveAnnotationLocation 失败时的回退口径
	const oldAnn = { id: '1', cfi: 'epubcfi(/6/2)', chapterLabel: '第一章', createdAt: 1 };
	assert.deepEqual(annotationLocationPath(oldAnn), ['第一章']);
	const newAnn = { ...oldAnn, tocPath: ['子书A', '第一章'] };
	assert.deepEqual(annotationLocationPath(newAnn), ['子书A', '第一章']);
});

test('groupAnnotationsByLocation：完整路径作分组键（同名章节跨子书不合并），保留首次出现顺序', () => {
	const anns = [
		{ id: 'a1', cfi: 'epubcfi(/6/2!/4/2)', tocPath: ['书A', '第一章'], chapterLabel: '第一章', createdAt: 1 },
		{ id: 'b1', cfi: 'epubcfi(/6/6!/4/2)', tocPath: ['书B', '第一章'], chapterLabel: '第一章', createdAt: 2 },
		{ id: 'a2', cfi: 'epubcfi(/6/4!/4/2)', tocPath: ['书A', '第一章'], chapterLabel: '第一章', createdAt: 3 },
		{ id: 'old', cfi: 'epubcfi(/6/8!/4/2)', tocPath: [], chapterLabel: ' 旧章节 ', createdAt: 4 },
		{ id: 'none', cfi: 'epubcfi(/6/10!/4/2)', chapterLabel: '   ', createdAt: 5 },
	];
	const groups = groupAnnotationsByLocation(
		anns.map((ann) => ({ path: annotationLocationPath(ann), item: ann })),
		'未命名章节',
	);
	assert.deepEqual(groups.map((g) => g.path), [
		['书A', '第一章'],
		['书B', '第一章'],
		['旧章节'],
		['未命名章节'],
	]);
	assert.deepEqual(groups.map((g) => g.items.map((a) => a.id)), [['a1', 'a2'], ['b1'], ['old'], ['none']]);
	assert.deepEqual(groups[0].items.map((a) => a.createdAt), [1, 3]);
});

test('sortAnnotationsForDisplay：时间升序 / 行文顺序（CFI），不修改原数组', () => {
	const mk = (id: string, cfi: string, createdAt: number) => ({ id, cfi, createdAt });
	const list = [
		mk('docLast', 'epubcfi(/6/6!/4/2/1:0)', 1),
		mk('docFirst', 'epubcfi(/6/2!/4/2/1:4)', 2),
		mk('docMid', 'epubcfi(/6/4!/4/2/1:0)', 3),
	];
	assert.deepEqual(sortAnnotationsForDisplay(list, false).map((a) => a.id), ['docLast', 'docFirst', 'docMid']);
	assert.deepEqual(sortAnnotationsForDisplay(list, true).map((a) => a.id), ['docFirst', 'docMid', 'docLast']);
	assert.deepEqual(list.map((a) => a.id), ['docLast', 'docFirst', 'docMid']);
	// 同步进偏移比较；无法解析的 CFI 视为相等，保持原序
	assert.equal(compareAnnotationCfi('epubcfi(/6/2!/4/2/1:4)', 'epubcfi(/6/2!/4/2/1:10)'), -1);
	assert.equal(compareAnnotationCfi('bad-cfi', 'bad-cfi'), 0);
	const same = [mk('x', 'bad-cfi', 2), mk('y', 'bad-cfi', 1)];
	assert.deepEqual(sortAnnotationsForDisplay(same, true).map((a) => a.id), ['x', 'y']);
});
