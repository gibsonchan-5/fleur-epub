// 脚注识别 / 提取 / 序号分段的唯一实现：reader-view 的书内链接弹卡
// 与 footnote-clean 的选区清洗共用，避免两套启发式各自漂移。
//
// 职责边界：
//   · 本模块只看元素结构（标记语义 / class / 目标块形态），不依赖布局与 Range；
//   · footnote-clean 负责把 Range 内命中的候选元素交给这里判定。

/** 纯序号形态：「(1)」「[2]」「*」「①」等 */
const MARKER_ONLY_RE = /^[(（[]?[0-9*†‡§①-⑳]{1,4}[)）\].。]?$/;
/** 方括号序号：「[12]」「［12］」 */
const SQUARE_BRACKET_RE = /^[[［]\s*\d{1,4}\s*[\]］]$/;
/**
 * 脚注类 class 词：footnote / noteref / endnote / sidenote / fnote / annotation。
 * 不要求词尾边界：footnotes / footnote-ref / annotations 等复数与连字符变体同样命中
 * （与 reader-view 原有识别保持一致，避免清洗层漏掉复数类名）。
 */
const FOOTNOTE_CLASS_RE = /(^|[\s_-])(footnote|noteref|endnote|sidenote|fnote|annotation)/i;
/** 注释容器 class（noteref 只描述引用本身，不算容器） */
const NOTE_CONTAINER_CLASS_RE = /(^|[\s_-])(footnote|endnote|sidenote|fnote|annotation)/i;
/**
 * 公式 / 图表 / 目录 / 参考文献类目标：弱启发式下不作为脚注目标。
 * 参考文献条目常与脚注同样用上标序号，选中正文里的引用标记时不应被当作注码剔除。
 */
const NON_NOTE_TARGET_CLASS_RE = /(^|[\s_-])(equation|formula|math|figure|table|toc|reference|bibliography|citation)/i;
const EPUB_OPS_NS = 'http://www.idpf.org/2007/ops';
const ELEMENT_NODE = 1;

function classOf(x: Element | null | undefined): string {
	return x?.getAttribute?.('class') ?? '';
}

/** epub:type / role 标记文本（XML 文档里命名空间属性用 getAttributeNS 兜底） */
export function markOf(x: Element | null | undefined): string {
	if (!x) return '';
	let epubType = x.getAttribute?.('epub:type') ?? '';
	if (!epubType) {
		try {
			epubType = x.getAttributeNS?.(EPUB_OPS_NS, 'type') ?? '';
		} catch {
			epubType = '';
		}
	}
	const role = x.getAttribute?.('role') ?? '';
	return `${epubType} ${role}`;
}

export function hasFootnoteClass(x: Element | null | undefined): boolean {
	return FOOTNOTE_CLASS_RE.test(classOf(x));
}

/** 含普通 note 类（p.note / aside.note）；仅用于容器与目标判定 */
export function hasNoteClass(x: Element | null | undefined): boolean {
	if (hasFootnoteClass(x)) return true;
	return classOf(x).split(/\s+/).some((t) => t.toLowerCase() === 'note');
}

function hasNoteContainerClass(x: Element | null | undefined): boolean {
	if (NOTE_CONTAINER_CLASS_RE.test(classOf(x))) return true;
	return classOf(x).split(/\s+/).some((t) => t.toLowerCase() === 'note');
}

/** 纯序号文本：「(1)」「[2]」「*」「①」等——说明锚点落在词典 dt / 独立标记节点上 */
export function isMarkerOnlyText(t: string): boolean {
	return MARKER_ONLY_RE.test(t.replace(/\s+/g, ''));
}

/**
 * 元素是否位于注释块（aside、footnote/note 语义或 class、KindleGen 注释块）内。
 * 只检查祖先：元素自身的 footnote/noteref 语义属于「引用」或「单条注文」，
 * 不能据此把它当成容器（否则 <a class="footnote"> 会被误判为回链而漏剔）。
 */
export function inNoteContainer(el: Element | null | undefined): boolean {
	for (let cur: Element | null = el?.parentElement ?? null; cur; cur = cur.parentElement) {
		const tag = cur.tagName?.toLowerCase() ?? '';
		if (tag === 'body') return false;
		if (tag === 'aside') return true;
		if (/footnote|endnote|sidenote|\bnote\b/i.test(markOf(cur))) return true;
		if (hasNoteContainerClass(cur)) return true;
		if (isKindleNoteBlock(cur)) return true;
	}
	return false;
}

/** KindleGen 注释块（无 epub 标记）：<span id=fileposY></span> + <p><a href="#fileposX">[5]</a> 注释……</p> */
export function isKindleNoteBlock(block: Element | null | undefined): boolean {
	if (!block || !/^(p|li|dd|dt|blockquote)$/i.test(block.tagName ?? '')) return false;
	const prev = block.previousElementSibling;
	if (!prev || !prev.id) return false;
	if ((prev.textContent ?? '').trim() !== '') return false;
	if (!/^(span|a)$/i.test(prev.tagName)) return false;
	const first = block.firstElementChild;
	if (!first || first.tagName?.toLowerCase() !== 'a') return false;
	const t = (first.textContent ?? '').trim();
	return t.length > 0 && t.length <= 8 && isMarkerOnlyText(t);
}

/** 从元素向后找第一个块级兄弟（KindleGen 的注释锚 → 注释块） */
export function nextBlockOf(el: Element | null | undefined): Element | null {
	let n: Element | null = el?.nextElementSibling ?? null;
	while (n) {
		if (/^(p|li|dd|dt|blockquote|aside)$/i.test(n.tagName)) return n;
		n = n.nextElementSibling;
	}
	return null;
}

/**
 * 目标锚归一化：空锚 / 仅含序号的内联锚提升到所在块。
 * 只对 a / span / sup 这类标记壳生效——div.equation 等块级目标本身可能是公式块
 * （简短数字文本），提升到 nextElementSibling 会误把后面的注释块当目标。
 */
export function normalizeFootnoteTarget(el: Element): Element {
	const tag = el.tagName?.toLowerCase() ?? '';
	if (tag !== 'a' && tag !== 'span' && tag !== 'sup') return el;
	const text = (el.textContent ?? '').trim();
	if (text.length === 0 || (text.length <= 4 && /[\d*†‡§①-⑳]/.test(text))) {
		let block: Element | null = el.closest?.('p, li, dd, dt, blockquote, aside') ?? null;
		if (!block || /^body$|^html$/i.test(block.tagName)) block = nextBlockOf(el);
		if (block && !/^h[1-6]$/i.test(block.tagName)) return block;
	}
	return el;
}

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

/**
 * 回链（注释 → 正文）识别：命中即不是正文注码。
 *   ① 链接本身落在目标块内部（注释内锚点，弹卡只会弹自己）；
 *   ② 链接位于脚注/尾注容器里（aside、epub:type=footnote…）；
 *   ③ 互指：链接自身没有 id 而它所在块被目标块里的链接指回来。
 */
export function isBackReference(a: Element | null | undefined, target: Element): boolean {
	if (!a) return false;
	if (target.contains(a)) return true;
	if (inNoteContainer(a)) return true;
	// 注码自身通常带 id（目标里的回链指向它），所以只对「无 id 的链接」做互指反查
	const aId = (a as HTMLElement).id || a.getAttribute('id');
	if (aId) return false;
	const host = a.closest?.('[id]');
	const refId = (host as HTMLElement | null)?.id || host?.getAttribute('id') || '';
	if (!refId) return false;
	for (const x of Array.from(target.querySelectorAll('a[href]'))) {
		if (fragmentOf(x.getAttribute('href') ?? '') === refId) return true;
	}
	return false;
}

/** 标准标记 / class 兜底（引用侧 noteref、目标侧 footnote/note/aside 等） */
function isFootnoteStructure(a: Element | null | undefined, el: Element | null | undefined): boolean {
	if (!a || !el) return false;
	if (/noteref/i.test(markOf(a))) return true;
	if (/footnote|sidenote|endnote|\bnote\b|noteref/i.test(markOf(el))) return true;
	if (el.tagName?.toLowerCase() === 'aside') return true;
	if (hasFootnoteClass(a) || hasNoteClass(el)) return true;
	return false;
}

/**
 * 分级识别脚注链接（书内链接弹卡用，允许更宽的数字启发式）：
 * ① 标准标记：引用侧 epub:type/role=noteref；目标侧 footnote/note、doc-footnote、aside
 * ② class 兜底：footnote / noteref / endnote / sidenote / fnote / annotation
 * ③ 结构启发式：短文本标记（上标 / 数字 / 符号序号）指向小块元素 → 视为脚注
 */
export function isFootnoteLink(a: Element | null | undefined, el: Element | null | undefined): boolean {
	if (!a || !el) return false;
	if (isFootnoteStructure(a, el)) return true;
	const refText = (a.textContent ?? '').trim();
	const elText = (el.textContent ?? '').trim();
	const markerLike = !!a.querySelector?.('sup')
		|| a.parentElement?.tagName?.toLowerCase() === 'sup'
		|| /[\d*\u2020\u2021\u00a7\u2460-\u2473\u3251-\u325f\u32b1-\u32bf]/.test(refText);
	const shortRef = refText.length > 0 && refText.length <= 8;
	// 上限 1200：目标多为「提升后的注释父块」，长注释（如长篇注疏数百字）不应被误杀
	const smallTarget = elText.length > 0 && elText.length <= 1200 && !/^h[1-6]$/i.test(el?.tagName ?? '');
	return !!(markerLike && shortRef && smallTarget);
}

/**
 * 与 isFootnoteLink 同源、但更保守的脚注判定（选区 / 批注清洗用）：
 * 弱启发式只认可上标或方括号序号，且拒绝公式 / 图表 / 目录 / 参考文献类目标，
 * 避免数学书里的普通数字、交叉引用「式 (1)」和上标引文被当成注码剔除。
 */
export function isFootnoteLinkLike(a: Element | null | undefined, target: Element | null | undefined): boolean {
	if (!a || !target) return false;
	if (isFootnoteStructure(a, target)) return true;
	const refText = (a.textContent ?? '').trim();
	if (!refText || refText.length > 8) return false;
	const hasSup = !!a.querySelector('sup') || a.parentElement?.tagName?.toLowerCase() === 'sup';
	const square = SQUARE_BRACKET_RE.test(refText.replace(/\s+/g, ''));
	if (!hasSup && !square) return false;
	const targetText = (target.textContent ?? '').trim();
	if (!targetText || targetText.length > 1200) return false;
	if (/^h[1-6]$/i.test(target.tagName ?? '')) return false;
	if (target.querySelector?.('math')) return false;
	if (NON_NOTE_TARGET_CLASS_RE.test(classOf(target))) return false;
	return true;
}

/**
 * 序号分段：提取结果含多条脚注（无 id 平铺容器）时，按引用序号切出对应条目。
 *
 * 两条防误判规则（缺一即会把注释正文里的年份括号当成下一条注码）：
 *   ① 注码必须位于开头、空白或标点之后（方括号序号 [1] 允许紧贴正文）；
 *   ② 序号必须严格连续递增（允许章节局部从任意序号开始），
 *      混入的年份 / 页码等偶然数字会打断连续性 → 整段不切，回调原文。
 */
export function sliceFootnoteTextByMarker(full: string, want: number): string | null {
	const re = /[(（[]?(\d{1,3})[)）\].、．]/g;
	const ms: Array<{ index: number; num: number }> = [];
	for (const m of full.matchAll(re)) {
		const index = m.index ?? 0;
		const prev = index > 0 ? full[index - 1] : '';
		const raw = m[0];
		// 前一字符是数字：开括号可选时「（2016）」会切出假标记「016）」
		if (prev && /\d/.test(prev)) continue;
		const atBoundary = index === 0 || /[\s。，、；：！？.!?;:）)】\]」』”"'…—]/.test(prev);
		const squareBracket = /^[[［]/.test(raw);
		if (!atBoundary && !squareBracket) continue;
		ms.push({ index, num: parseInt(m[1], 10) });
	}
	if (ms.length < 2) return null;
	const nums = ms.map((x) => x.num);
	const idx = nums.indexOf(want);
	if (idx < 0) return null;
	for (let i = 1; i < nums.length; i++) {
		if (nums[i] !== nums[i - 1] + 1) return null;
	}
	const start = ms[idx].index;
	const end = idx + 1 < ms.length ? ms[idx + 1].index : full.length;
	return full.slice(start, end).trim() || null;
}

/** 提取脚注纯文本：按块级元素分段；剥掉回链小链接（↩ / 返回 / ↑ 等）避免噪声 */
export function extractFootnoteText(el: Element, refText = ''): string {
	const collect = (node: Element): string => {
		const clone = node.cloneNode(true) as Element;
		// KindleGen 形态：块首的回链（<p><a href=…>[1]</a> 注释…</p>）剥整条，
		// 否则卡片正文以「[1] 」开头；普通链接保文字去壳，不丢内容
		const first = clone.firstElementChild;
		if (first?.tagName?.toLowerCase() === 'a' && isMarkerOnlyText(first.textContent ?? '')) {
			first.remove();
		}
		clone.querySelectorAll('a[href]').forEach((x) => {
			const t = (x.textContent ?? '').trim();
			// 仅剥回链符号（↩ ↑ ← 返回 等）；普通链接（哪怕短）保文字去壳，不丢内容
			if (!t || /^[↩↑←⟲⌂🔙\s]+$/u.test(t) || t === '返回') x.remove();
			else x.replaceWith(...Array.from(x.childNodes));
		});
		// 嵌套脚注容器（<div id=n2>(2)…<div id=n3>…</div>…）：截掉带 id 的后续子块，只留本条
		const idKids = Array.from(clone.children).filter((c) => c.hasAttribute('id') || c.hasAttribute('name'));
		if (idKids.length >= 2) {
			const cut = Array.prototype.indexOf.call(clone.children, idKids[1]);
			if (cut > 0) while (clone.children.length > cut) clone.children[clone.children.length - 1].remove();
		}
		const blocks = Array.from(clone.querySelectorAll('p, li, blockquote, dd, dt, h1, h2, h3, h4, h5, h6'));
		const lines = blocks.length
			? blocks.map((b) => (b.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean)
			: [(clone.textContent ?? '').replace(/\s+/g, ' ').trim()];
		// 相邻去重：嵌套块（aside > ol > li > p）会让父块与子块各收一遍同一文字
		//（掌阅系 aside[id] 内 li[id] 即此形态），表现为卡片正文重复两遍
		return lines.filter((l, i) => i === 0 || l !== lines[i - 1]).join('\n');
	};
	// 同一父级内、锚点之后直到下一个带 id 元素（下一条标记）之间的内容 = 本条正文
	const collectTail = (node: Element): string => {
		let out = '';
		let n: Node | null = node.nextSibling;
		while (n) {
			if (n.nodeType === ELEMENT_NODE) {
				const e = n as Element;
				if (e.hasAttribute('id') || e.hasAttribute('name')) break;
				// 内联壳（span/sup 等）：剥回链符号后并入
				out += (e.textContent ?? '').replace(/[↩↑←⟲⌂🔙]/gu, '');
			} else {
				out += n.textContent ?? '';
			}
			n = n.nextSibling;
		}
		return out.replace(/\s+/g, ' ').trim();
	};
	let text = collect(el).trim();
	if (text && isMarkerOnlyText(text)) {
		// ① 本条正文是同一父级内、锚点之后的节点（p.fnote：<a id>(2)</a> 诗注正文：…）——
		//    nextElementSibling 会跳过文本节点误取下一条，必须先沿 nextSibling 收集
		const tail = collectTail(el);
		if (tail && !isMarkerOnlyText(tail)) {
			return `${text}\n${tail}`;
		}
		// ② 正文在相邻元素（dd / 下一段 / 下一个 li）——向后找最多 3 个兄弟
		let sib = el.nextElementSibling;
		for (let i = 0; sib && i < 3; i++) {
			const t = collect(sib).trim();
			if (t && !isMarkerOnlyText(t)) {
				text = `${text}\n${t}`;
				return text;
			}
			sib = sib.nextElementSibling;
		}
		// ③ 兜底：el 是包裹层的子标记（如 <li><sup id>…</sup></li>），从父层的下一个兄弟找
		const parent = el.parentElement;
		if (parent && parent !== el.ownerDocument?.body) {
			let psib = parent.nextElementSibling;
			for (let i = 0; psib && i < 3; i++) {
				const t = collect(psib).trim();
				if (t && !isMarkerOnlyText(t)) {
					text = `${text}\n${t}`;
					return text;
				}
				psib = psib.nextElementSibling;
			}
		}
	}
	// 引用侧带数字且提取文本包含多条递增序号 → 只保留对应条目
	if (text) {
		const refNum = refText.match(/\d{1,3}/);
		if (refNum) {
			const seg = sliceFootnoteTextByMarker(text, parseInt(refNum[0], 10));
			if (seg && seg.length < text.length) text = seg;
		}
	}
	// 引用序号与提取文本开头的标记重复（目标提升到父块后，注释文本常自带「[1] 」前缀）→ 剥掉
	if (text && refText) {
		const esc = refText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const stripped = text.replace(new RegExp(`^\\s*${esc}\\s*`), '').trim();
		if (stripped) text = stripped;
	}
	return text;
}
