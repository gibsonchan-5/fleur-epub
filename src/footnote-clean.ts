// 选区/批注的脚注清洗：按 DOM 结构识别脚注引用，只剔除注码节点。
//
// 为什么不做「去数字」：数学书里公式数字、题号、年份都是正文内容。这里只把
// 被判定为「脚注引用」的节点（正文注码 <a href="…#note"><sup>[2]</sup></a>、
// 带 noteref 语义的节点）从引文文本与高亮矩形里剔除；MathML、普通文本数字、
// 交叉引用（如式 (1)）一律不动。
//
// 元素级识别规则统一放在 footnote-core.ts（与 reader-view 的链接弹卡共用）：
//   ① 注释块内的回链（p.note 里的 [1]、KindleGen 注释块首的回链）不是注码；
//   ② 弱启发式只认可上标或方括号序号，且目标不像公式/图表/目录/参考文献，避免误伤数学书。

import {
	hasFootnoteClass,
	inNoteContainer,
	isBackReference,
	isFootnoteLinkLike,
	markOf,
	normalizeFootnoteTarget,
} from './footnote-core';

/** 方括号序号：「[12]」「［12］」 */
const SQUARE_BRACKET_RE = /^[[［]\s*\d{1,4}\s*[\]］]$/;

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const SHOW_ELEMENT = 1;
const SHOW_TEXT = 4;
const FILTER_ACCEPT = 1;
const FILTER_REJECT = 2;
const FILTER_SKIP = 3;
/** 同一行/列相邻矩形合并的容差（px） */
const RECT_EPS = 1;
/** 同一行/列矩形之间允许合并的最大间隙（px）：仅吸收内联节点边界的亚像素缝，不跨过被剔除的注码 */
const RECT_MAX_GAP = 1;

/** Range.getClientRects 已打补丁的 Range，避免重复包装（重绘时再次进来） */
const patchedRanges = new WeakSet<Range>();

/** 按 id / name 找目标元素：离线 XHTML 文档是 XML 解析，getElementById 可能失效，用 querySelector 兜底 */
function findAnchorTarget(doc: Document, frag: string): Element | null {
	if (!frag) return null;
	try {
		const byId = doc.getElementById(frag);
		if (byId) return byId;
	} catch { /* 忽略 */ }
	try {
		const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
			? CSS.escape(frag)
			: frag.replace(/["\\]/g, '\\$&');
		return doc.querySelector(`[id="${esc}"]`) ?? doc.querySelector(`[name="${esc}"]`);
	} catch {
		return null;
	}
}

/** 取 href 的片段 id（解码失败时用原文） */
function fragmentOf(href: string): string | null {
	const i = href.indexOf('#');
	if (i < 0) return null;
	const raw = href.slice(i + 1);
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

/** href 路径部分是否是当前章节（按文件名比较；空或只写 #frag 视为同文档） */
function isSameDocumentHref(href: string, currentHref?: string): boolean {
	const i = href.indexOf('#');
	if (i < 0) return false;
	const filePart = href.slice(0, i).split('?')[0] ?? '';
	if (!filePart) return true;
	if (!currentHref) return false;
	const base = (p: string) => {
		const decoded = (() => {
			try {
				return decodeURIComponent(p);
			} catch {
				return p;
			}
		})();
		return decoded.replace(/^\.?\//, '').split('/').pop() ?? decoded;
	};
	return base(filePart) === base(currentHref);
}

/** 跨章尾注等拿不到目标文档时的保守形态判断 */
function isMarkerLikeAnchor(a: Element): boolean {
	const refText = (a.textContent ?? '').trim();
	if (!refText || refText.length > 8) return false;
	const hasSup = !!a.querySelector('sup') || a.parentElement?.tagName?.toLowerCase() === 'sup';
	if (hasSup) return true;
	const t = refText.replace(/\s+/g, '');
	if (SQUARE_BRACKET_RE.test(t)) return true;
	// 纯符号注码（† ‡ § * 或圈码）
	return /^[†‡§*¹²³⁴⁵⁶⁷⁸⁹⁰]+$/.test(t) || /^[①-⑳]$/.test(t);
}

/** 单个元素是否脚注引用（结构化识别；不依赖文本正则去数字） */
function isFootnoteReferenceElement(el: Element, currentHref?: string): boolean {
	const tag = el.tagName?.toLowerCase() ?? '';
	const anchor = tag === 'a' ? (el as HTMLAnchorElement) : null;
	const explicitMark = /noteref/i.test(markOf(el));
	if (inNoteContainer(el)) return false;
	if (!anchor) {
		// 非锚点但显式 noteref 语义（如 <span epub:type="noteref">[2]</span>）
		return explicitMark;
	}
	const href = anchor.getAttribute('href') ?? '';
	if (!href.includes('#')) return false;
	if (explicitMark || hasFootnoteClass(anchor)) return true;

	const frag = fragmentOf(href);
	const doc = anchor.ownerDocument;
	if (isSameDocumentHref(href, currentHref) && frag && doc) {
		let target: Element | null = findAnchorTarget(doc, frag);
		if (target) {
			target = normalizeFootnoteTarget(target);
			if (isBackReference(anchor, target)) return false;
			return isFootnoteLinkLike(anchor, target);
		}
	}
	// 目标在别的文档（跨章尾注），或当前文档里找不到 id：保守形态判断
	return isMarkerLikeAnchor(anchor);
}

function sortInDocumentOrder(els: Element[]): Element[] {
	const uniq = Array.from(new Set(els));
	uniq.sort((a, b) => {
		if (a === b) return 0;
		const pos = a.compareDocumentPosition(b);
		return pos & 4 /* DOCUMENT_POSITION_FOLLOWING */ ? -1 : 1;
	});
	// 去掉被外层已选元素包裹的内层元素（嵌套 noteref）
	return uniq.filter((el, i) => !uniq.slice(0, i).some((prev) => prev.contains(el)));
}

/**
 * 收集与 Range 相交的脚注引用节点（按文档顺序）。
 * currentHref 为当前章节的 href（book.sections[index].id，foliate 中即章节 href），用于判断同文档链接。
 */
export function collectFootnoteRefsInRange(range: Range, currentHref?: string): Element[] {
	const doc = range.startContainer?.ownerDocument;
	if (!doc) return [];
	const common = range.commonAncestorContainer;
	let rootEl: Element | null = null;
	if (common.nodeType === ELEMENT_NODE) rootEl = common as Element;
	else if (common.nodeType === TEXT_NODE) rootEl = (common as Text).parentElement;
	if (!rootEl) return [];

	const candidates = new Set<Element>();
	const addMatches = (selector: string): boolean => {
		try {
			if (rootEl.matches?.(selector)) candidates.add(rootEl);
			rootEl.querySelectorAll(selector).forEach((el) => candidates.add(el));
			return true;
		} catch {
			return false;
		}
	};
	const selector = 'a[href], [role], [epub\\:type]';
	if (!addMatches(selector)) {
		if (!addMatches('a[href], [role]')) return [];
	}
	// XML 解析的离线文档（application/xhtml+xml）里 epub:type 是命名空间属性，
	// [epub\:type] 属性选择器匹配不到；用遍历补齐显式 noteref 的元素（含非锚点）。
	const isXmlDoc = !!doc.contentType && doc.contentType !== 'text/html';
	if (isXmlDoc) {
		try {
			const walker = doc.createTreeWalker(rootEl, SHOW_ELEMENT, {
				acceptNode(node: Node) {
					return /noteref/i.test(markOf(node as Element)) ? FILTER_ACCEPT : FILTER_SKIP;
				},
			});
			let node: Node | null = walker.nextNode();
			while (node) {
				candidates.add(node as Element);
				node = walker.nextNode();
			}
		} catch { /* 忽略：XML 补齐失败时仍保留 a[href]/[role] 候选 */ }
	}

	const refs: Element[] = [];
	for (const el of Array.from(candidates)) {
		try {
			if (!range.intersectsNode(el)) continue;
		} catch {
			continue;
		}
		if (isFootnoteReferenceElement(el, currentHref)) refs.push(el);
	}
	return sortInDocumentOrder(refs);
}

/** 最近块级祖先：用于多段落选区补换行（对齐 selection.toString 的段落分隔） */
function nearestBlock(el: Element | null): Element | null {
	return el?.closest?.('p, li, dd, dt, blockquote, h1, h2, h3, h4, h5, h6, div, section, article, aside, td, th, pre') ?? null;
}

/** 遍历 Range 内的文本片段，跳过 excluded 子树（text 已按 Range 起止偏移裁剪） */
function forEachTextSlice(
	range: Range,
	excluded: Element[],
	cb: (text: string, node: Text, start: number, end: number) => void,
): void {
	const doc = range.startContainer?.ownerDocument;
	if (!doc) return;
	const common = range.commonAncestorContainer;
	if (common.nodeType === TEXT_NODE) {
		const t = common as Text;
		const start = t === range.startContainer ? range.startOffset : 0;
		const end = t === range.endContainer ? range.endOffset : t.data.length;
		if (end > start) cb(t.data.slice(start, end), t, start, end);
		return;
	}
	const root = common;
	const exSet = new Set<Node>(excluded);
	if (exSet.has(root)) return; // 整段都在注码内 → 不产出任何文本/矩形（调用方回退原样）
	const walker = doc.createTreeWalker(root, SHOW_TEXT, {
		acceptNode(node: Node) {
			let p: Node | null = node.parentNode;
			while (p && p !== root) {
				if (exSet.has(p)) return FILTER_REJECT;
				p = p.parentNode;
			}
			return FILTER_ACCEPT;
		},
	});
	let node: Node | null = walker.nextNode();
	while (node) {
		const text = node as Text;
		let start = 0;
		let end = text.data.length;
		if (text === range.startContainer) start = range.startOffset;
		if (text === range.endContainer) end = range.endOffset;
		if (end > start) {
			let intersects = false;
			try {
				intersects = range.intersectsNode(text);
			} catch {
				intersects = true;
			}
			if (intersects) cb(text.data.slice(start, end), text, start, end);
		}
		node = walker.nextNode();
	}
}

/** 剔除注码节点后的选区文本（保留段落间换行） */
export function getRangeTextWithout(range: Range, excluded: Element[]): string {
	if (!excluded.length) return range.toString();
	let out = '';
	let prevBlock: Element | null = null;
	forEachTextSlice(range, excluded, (text, node) => {
		const block = nearestBlock(node.parentElement);
		// 段落切换补换行；源文档里段落间的空白文本节点本身可能已带换行，避免叠成两个
		if (out && block && prevBlock && block !== prevBlock && !/\n$/.test(out)) out += '\n';
		out += text;
		if (block) prevBlock = block;
	});
	return out;
}

function makeRect(left: number, top: number, right: number, bottom: number): DOMRect {
	const width = Math.max(0, right - left);
	const height = Math.max(0, bottom - top);
	return {
		left, top, right, bottom, width, height, x: left, y: top,
		toJSON() { return this; },
	};
}

/**
 * 合并同一行（横排）或同一列（竖排）上紧邻的矩形：
 * 按文本节点分段取矩形会把一行切成多段，波浪线会在每个内联节点边界重新起相位；
 * 只合并间隙 ≤ 1px 的相邻矩形——被剔除注码留下的空隙远超此阈值，不会被重新盖住。
 */
export function mergeAdjacentRects(rects: DOMRect[]): DOMRect[] {
	const out: DOMRect[] = [];
	for (const r of rects) {
		if (r.width <= 0 && r.height <= 0) continue;
		let merged = false;
		for (let i = out.length - 1; i >= 0; i--) {
			const m = out[i];
			// 横排同一行：上下边对齐且水平紧邻
			const sameLine = Math.abs(m.top - r.top) <= RECT_EPS && Math.abs(m.bottom - r.bottom) <= RECT_EPS;
			const gapX = Math.max(r.left - m.right, m.left - r.right);
			if (sameLine && gapX <= RECT_MAX_GAP) {
				out[i] = makeRect(Math.min(m.left, r.left), Math.min(m.top, r.top), Math.max(m.right, r.right), Math.max(m.bottom, r.bottom));
				merged = true;
				break;
			}
			// 竖排同一列：左右边对齐且垂直紧邻
			const sameColumn = Math.abs(m.left - r.left) <= RECT_EPS && Math.abs(m.right - r.right) <= RECT_EPS;
			const gapY = Math.max(r.top - m.bottom, m.top - r.bottom);
			if (sameColumn && gapY <= RECT_MAX_GAP) {
				out[i] = makeRect(Math.min(m.left, r.left), Math.min(m.top, r.top), Math.max(m.right, r.right), Math.max(m.bottom, r.bottom));
				merged = true;
				break;
			}
		}
		if (!merged) out.push(r);
	}
	return out;
}

/** 剔除注码节点后的选区矩形（高亮 / 划线 / 波浪线绘制与命中判定共用） */
export function getRangeRectsWithout(range: Range, excluded: Element[]): DOMRect[] {
	const rects: DOMRect[] = [];
	const doc = range.startContainer?.ownerDocument;
	if (!doc) return rects;
	forEachTextSlice(range, excluded, (_text, node, start, end) => {
		try {
			const r = doc.createRange();
			r.setStart(node, start);
			r.setEnd(node, end);
			for (const rect of Array.from(r.getClientRects())) {
				if (rect.width > 0 || rect.height > 0) rects.push(rect);
			}
		} catch {
			/* 单片段失败忽略，其余片段继续 */
		}
	});
	return mergeAdjacentRects(rects);
}

/**
 * 把 Range 的 getClientRects 换成「剔除注码后」的版本（Overlayer 绘制与 hitTest 都走它）。
 * 若剔除后没有任何矩形（例如只选了注码本身），返回 false，调用方保持原样，避免不可见标注。
 */
export function excludeFootnoteRectsFromRange(range: Range, excluded: Element[]): boolean {
	if (!excluded.length || patchedRanges.has(range)) return false;
	let first: DOMRect[];
	try {
		first = getRangeRectsWithout(range, excluded);
	} catch {
		return false;
	}
	if (!first.length) return false;
	// 重绘时若暂时算不出矩形，回退上一次有效结果（绝不回退原 Range，否则注码会重新被覆盖）
	let lastGood = first;
	const filtered = (): DOMRectList => {
		try {
			const rects = getRangeRectsWithout(range, excluded);
			if (rects.length) {
				lastGood = rects;
				return rects as unknown as DOMRectList;
			}
		} catch { /* 使用上一次有效矩形 */ }
		return lastGood as unknown as DOMRectList;
	};
	try {
		Object.defineProperty(range, 'getClientRects', { value: filtered, configurable: true });
		patchedRanges.add(range);
		return true;
	} catch {
		return false;
	}
}

/** 剔除注码后的干净文本；没有任何注码或结果为空时返回 null（调用方用原文兜底） */
export function cleanTextWithFootnoteRefs(range: Range, currentHref?: string): string | null {
	try {
		const refs = collectFootnoteRefsInRange(range, currentHref);
		if (!refs.length) return null;
		const text = getRangeTextWithout(range, refs).trim();
		return text || null;
	} catch {
		return null;
	}
}
