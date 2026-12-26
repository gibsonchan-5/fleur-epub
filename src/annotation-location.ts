// 批注归属路径（合集里的子书 / 章节）解析
//
// 背景：合集 EPUB 常把多本书装进同一个文件，批注只存 cfi + 单个 chapterLabel，
// 导出/列表难以判断属于哪本子书、哪个章节（同名章节还会并到同一组）。
// 本模块按 CFI 解析「归属路径」（顶层 → 当前目录项），优先级：
//   1. 目录树（book.toc，EPUB3 nav / EPUB2 NCX 都解析为 subitems 树）：
//      按 Range 精确匹配选区起点之前最后一个目录项，取完整祖先链（子书 / 卷 → 章 → 节）；
//   2. 目录扁平或缺失：
//      · 正文标题大纲（h1→h2→…）给出层级时按标题路径；
//      · 平铺目录用分组启发式（非章节项 + 章回节项序列、至少两组）推断子书边界；
//      · 章级标题缺少上层时，向前扫描（短竖排/扉页式章节）找最近的子书标题兜底；
//   3. 全部失败回退旧 chapterLabel，保证不劣于现状。
// 解析结果存到批注的可选 tocPath 字段；老批注在导出/展示时按 CFI 动态解析并缓存。

const EPUB_OPS_NS = 'http://www.idpf.org/2007/ops';
const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6, [role="heading"]';

/** 子书标题附近常见的泛称（不是子书名，不能作为分组标题） */
const NON_GROUP_TITLE_RE = /^(?:序|序言|序章|自序|代序|译者序|译序|推荐序|前言|引言|导言|导论|楔子|引子|后记|跋|跋文|尾声|结语|结论|目录|封面|封底|扉页|版权页|版权信息|版权|附录(?:[0-9A-Za-z一二三四五六七八九十]*)?|致谢|注释|参考文献|正文|内容简介|作者简介|出版说明|题记|编者按|译者后记)(?:$|[\s:：·\-—（(])/;

/** 章节级标题：第X章/回/节/讲/课/话、Chapter N、Section N（可带 "1. " 前缀） */
const MINOR_CHAPTER_RE = /^(?:[0-9０-９]+\s*[.、．:：)]\s*)?(?:第\s*[0-9０-９零〇一二三四五六七八九十百千万两]+\s*[章回节讲课话]|(?:chapter|section)\s+[0-9ivxlcdm]+)/i;

/** 标题大纲采集时跳过的 EPUB 语义容器（目录/脚注/尾注等，不参与章节层级） */
const IGNORED_EPUB_TYPES = new Set([
	'toc', 'landmarks', 'page-list', 'footnote', 'endnote', 'rearnote', 'note', 'glossary', 'bibliography',
]);

/** 向前找子书标题时最多回看的章节数（避免超大合集一次导出扫描整本） */
const PRIOR_GROUP_SCAN_LIMIT = 40;
/** 只有文本很短的「扉页式」章节才当作子书标题页（正文章不参与） */
const PRIOR_TITLE_MAX_TEXT = 600;

export interface LocationTocItem {
	label?: string | null;
	href?: string | null;
	subitems?: readonly LocationTocItem[] | null;
}

export interface LocationBookLike {
	toc?: readonly LocationTocItem[] | null;
	resolveHref?: ((href: string) => { index?: number } | null) | null;
	metadata?: { title?: unknown } | null;
}

export interface FlatTocEntry {
	/** 在扁平目录中的序号（也是其数组下标） */
	id: number;
	label: string;
	href: string;
	depth: number;
	parentId: number | null;
	/** 解析到的 spine section 序号；-1 = 未解析/外部链接 */
	sectionIndex: number;
	/** href 的 # 后片段（原文，可能含百分号编码） */
	fragment: string;
	/** 从根到当前项的完整标签链（含自身） */
	labels: string[];
}

export interface LocationHeading {
	level: number;
	label: string;
	el: Element;
}

export interface LocationGroupNode<T> {
	label: string;
	children: LocationGroupNode<T>[];
	items: T[];
}

export interface LocationEntry<T> {
	path: readonly string[];
	item: T;
}

export interface BookLocationResolverOptions {
	book: LocationBookLike | null | undefined;
	getDoc: (index: number) => Promise<Document | null> | Document | null;
	bookTitle?: string | null;
}

/** 文本归一化：去零宽/控制空白噪声，折叠空白（标题/目录标签展示与比较共用） */
export function normalizeLocationLabel(raw: unknown): string {
	if (typeof raw !== 'string') return '';
	let stripped = '';
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		// C0 控制符 / DEL / C1 控制符（含换行/制表）统一换成空格，再由 \s+ 折叠
		stripped += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? ' ' : raw[i];
	}
	return stripped
		.replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
}

/** 归一化并清掉空段、连续重复段；开头与整本书名相同的冗余段去掉（普通单本书导出格式不变） */
export function cleanLocationPath(
	labels: readonly string[] | null | undefined,
	bookTitle?: unknown,
): string[] {
	const out: string[] = [];
	for (const raw of labels ?? []) {
		const label = normalizeLocationLabel(raw);
		if (!label) continue;
		if (out.length && out[out.length - 1] === label) continue;
		out.push(label);
	}
	const title = normalizeLocationLabel(typeof bookTitle === 'string' ? bookTitle : '');
	if (title && out.length > 1 && out[0].toLowerCase() === title.toLowerCase()) out.shift();
	return out;
}

/** 批注存储里的归属路径（tocPath 优先；老数据/解析失败回退 chapterLabel） */
export function annotationLocationPath(ann: {
	tocPath?: unknown;
	chapterLabel?: unknown;
} | null | undefined): string[] {
	if (!ann) return [];
	if (Array.isArray(ann.tocPath)) {
		const stored = cleanLocationPath(
			ann.tocPath.filter((x): x is string => typeof x === 'string'),
		);
		if (stored.length) return stored;
	}
	const fallback = normalizeLocationLabel(ann.chapterLabel);
	return fallback ? [fallback] : [];
}

/** 归属路径的人读形式（层级用 › 连接） */
export function formatLocationPath(
	path: readonly string[] | null | undefined,
	fallback = '',
): string {
	const clean = cleanLocationPath(path ?? []);
	return clean.length ? clean.join(' › ') : fallback;
}

export function isMinorChapterLabel(label: string): boolean {
	const normalized = normalizeLocationLabel(label);
	return !!normalized && MINOR_CHAPTER_RE.test(normalized);
}

export function isNonGroupTitle(label: string): boolean {
	const normalized = normalizeLocationLabel(label);
	return !!normalized && NON_GROUP_TITLE_RE.test(normalized);
}

/** 能否充当子书/分卷标题：非章节编号项、非「序言/目录」等泛称 */
export function isGroupTitleCandidate(label: string): boolean {
	const normalized = normalizeLocationLabel(label);
	return !!normalized && !isMinorChapterLabel(normalized) && !isNonGroupTitle(normalized);
}

/** 把 foliate 的嵌套 TOC 拍平为带父链的条目（保留目录层级与 href 片段） */
export function flattenTocEntries(
	toc: readonly LocationTocItem[] | null | undefined,
	resolveHref?: ((href: string) => { index?: number } | null) | null,
): FlatTocEntry[] {
	const out: FlatTocEntry[] = [];
	const walk = (
		items: readonly LocationTocItem[] | null | undefined,
		depth: number,
		parentId: number | null,
		ancestors: readonly string[],
	): void => {
		if (!items || typeof items.length !== 'number') return;
		for (const raw of items) {
			if (!raw || typeof raw !== 'object') continue;
			const label = normalizeLocationLabel(raw.label);
			const href = typeof raw.href === 'string' ? raw.href.trim() : '';
			const labels = label ? [...ancestors, label] : [...ancestors];
			const id = out.length;
			let sectionIndex = -1;
			if (href && typeof resolveHref === 'function') {
				try {
					const resolved = resolveHref(href);
					const idx = resolved?.index;
					if (typeof idx === 'number' && Number.isFinite(idx) && idx >= 0) sectionIndex = idx;
				} catch {
					sectionIndex = -1;
				}
			}
			const hashAt = href.indexOf('#');
			const fragment = hashAt >= 0 ? href.slice(hashAt + 1) : '';
			out.push({ id, label, href, depth, parentId, sectionIndex, fragment, labels });
			walk(raw.subitems, depth + 1, id, labels);
		}
	};
	walk(toc, 0, null, []);
	return out;
}

/**
 * 平铺目录（所有项 depth=0）的子书分组启发式。
 *
 * 仅识别「分组标题 + 章回节项」重复出现的合集式目录，例如：
 *   [书A, 第一章, 第二章, 书B, 第一章] → 书A/书B 为分组；
 *   [序言, 第一章, 第二章, 后记]（普通单本书，只有一个候选组）→ 不分组，保持原样。
 * 要求至少两组候选（避免把普通书的前言/后记误判成子书）；
 * 连续非章节项（如「上册 / 第一编」）合并取最贴近章节的那个作分组标题。
 */
export function inferFlatTocPaths(entries: readonly FlatTocEntry[]): Map<number, string[]> {
	const paths = new Map<number, string[]>();
	if (entries.length < 3) return paths;
	if (entries.some((e) => e.depth > 0)) return paths;
	const n = entries.length;
	const minor = entries.map((e) => isMinorChapterLabel(e.label));
	const potential: boolean[] = [];
	for (let i = 0; i < n; i++) potential.push(false);
	for (let i = 0; i < n; i++) {
		const label = entries[i].label;
		if (!label || minor[i] || isNonGroupTitle(label)) continue;
		const nextMinor = i + 1 < n && minor[i + 1];
		const nextNextMinor = i + 2 < n && !minor[i + 1] && minor[i + 2];
		if (nextMinor || nextNextMinor) potential[i] = true;
	}
	const blocks: Array<{ start: number; end: number }> = [];
	for (let i = 0; i < n; i++) {
		if (!potential[i]) continue;
		let end = i;
		while (end + 1 < n && potential[end + 1]) end++;
		// 连续候选（如「上册 / 第一编」）合并成一组，取紧贴章节的最后一项作分组标题；
		// 同组前缀作为独立顶层，避免被挂到上一本子书下面
		blocks.push({ start: i, end });
		i = end;
	}
	if (blocks.length < 2) return paths;
	let currentGroup: string | null = null;
	let blockIdx = 0;
	for (let i = 0; i < n; i++) {
		const label = entries[i].label;
		const block = blockIdx < blocks.length ? blocks[blockIdx] : null;
		if (block && i >= block.start && i <= block.end) {
			if (label) paths.set(i, [label]);
			if (i === block.end) {
				currentGroup = label || null;
				blockIdx++;
			}
			continue;
		}
		if (!label || !currentGroup) continue;
		paths.set(i, currentGroup !== label ? [currentGroup, label] : [currentGroup]);
	}
	return paths;
}

function epubTypeTokens(el: Element): string[] {
	let raw = '';
	try {
		raw += ' ' + (el.getAttribute('epub:type') ?? '');
	} catch {
		/* ignore */
	}
	try {
		raw += ' ' + (el.getAttributeNS(EPUB_OPS_NS, 'type') ?? '');
	} catch {
		/* ignore */
	}
	return raw.toLowerCase().split(/\s+/).filter(Boolean);
}

function isIgnoredHeadingContainer(el: Element): boolean {
	let cur: Element | null = el;
	while (cur) {
		const name = (cur.localName || cur.tagName || '').toLowerCase();
		if (name === 'nav') return true;
		if (cur.hasAttribute('hidden')) return true;
		if ((cur.getAttribute('aria-hidden') ?? '').toLowerCase() === 'true') return true;
		// 段落对照译文是阅读器注入的临时 DOM，不算原文标题
		if (cur.classList?.contains('fleur-translation')) return true;
		for (const token of epubTypeTokens(cur)) {
			if (IGNORED_EPUB_TYPES.has(token)) return true;
		}
		cur = cur.parentElement;
	}
	return false;
}

function headingLevelOf(el: Element): number {
	const name = (el.localName || el.tagName || '').toLowerCase();
	const match = /^h([1-6])$/.exec(name);
	if (match) return Number(match[1]);
	const aria = Number.parseInt(el.getAttribute('aria-level') ?? '', 10);
	return Number.isFinite(aria) ? Math.min(6, Math.max(1, aria)) : 2;
}

/** 采集文档内语义标题（跳过导航/脚注容器与隐藏节点） */
export function collectDocumentHeadings(doc: Document): LocationHeading[] {
	const out: LocationHeading[] = [];
	let nodes: NodeListOf<Element>;
	try {
		nodes = doc.querySelectorAll(HEADING_SELECTOR);
	} catch {
		return out;
	}
	for (const el of Array.from(nodes)) {
		if (isIgnoredHeadingContainer(el)) continue;
		const level = headingLevelOf(el);
		const label = normalizeLocationLabel(el.textContent ?? '');
		if (!label || label.length > 200) continue;
		out.push({ level, label, el });
	}
	return out;
}

/** el 是否位于 range 起点之前（或包含起点）——用于按标题/目录锚点定位 */
function isBeforeRangeStart(el: Element, range: Range): boolean {
	const start: Node | null = range.startContainer;
	if (!start) return false;
	try {
		if (el === start || el.contains(start)) return true;
		if (typeof range.comparePoint === 'function') return range.comparePoint(el, 0) < 0;
	} catch {
		/* comparePoint 在跨文档/老旧实现上不可用 → 退回 DOM 位置比较 */
	}
	try {
		const pos = el.compareDocumentPosition(start);
		if (pos & 16) return true; // DOCUMENT_POSITION_CONTAINED_BY：起点在 el 内
		if (pos & 4) return true; // DOCUMENT_POSITION_FOLLOWING：el 在起点之前
	} catch {
		/* ignore */
	}
	return false;
}

/** 选区起点之前的标题大纲栈（h1→h2→h3 层级路径，同级后者替换前者） */
export function headingOutlineBefore(
	headings: readonly LocationHeading[],
	range: Range,
): Array<{ level: number; label: string }> {
	const stack: Array<{ level: number; label: string }> = [];
	for (const heading of headings) {
		if (!isBeforeRangeStart(heading.el, range)) break;
		while (stack.length && stack[stack.length - 1].level >= heading.level) stack.pop();
		stack.push({ level: heading.level, label: heading.label });
	}
	return stack;
}

function findAnchorByFragment(doc: Document, fragment: string): Element | null {
	if (!fragment) return null;
	const candidates = [fragment];
	try {
		const decoded = decodeURIComponent(fragment);
		if (decoded !== fragment) candidates.push(decoded);
	} catch {
		/* 非法转义保持原样 */
	}
	for (const id of candidates) {
		const byId = doc.getElementById(id);
		if (byId) return byId;
		const byName = typeof doc.getElementsByName === 'function' ? doc.getElementsByName(id) : null;
		if (byName && byName.length > 0) return byName[0] ?? null;
	}
	for (const id of candidates) {
		try {
			const escaped = id.replace(/["\\]/g, '\\$&');
			const found = doc.querySelector(`[name="${escaped}"]`);
			if (found) return found;
		} catch {
			/* ignore */
		}
	}
	return null;
}

function documentBodyTextLength(doc: Document): number {
	const body = doc.body ?? doc.getElementsByTagName('body')[0] ?? doc.documentElement ?? null;
	if (!body) return 0;
	return (body.textContent ?? '').replace(/\s+/g, ' ').trim().length;
}

function metadataTitleText(raw: unknown): string {
	if (typeof raw === 'string') return raw;
	if (raw && typeof raw === 'object') {
		for (const v of Object.values(raw as Record<string, unknown>)) {
			if (typeof v === 'string' && v.trim()) return v;
		}
	}
	return '';
}

interface SectionHeadingStat {
	level: number;
	label: string;
}

/** 章节标题缓存只留轻量文本（不持有 Element/Document，避免大合集导出时长期占用内存） */
interface SectionHeadingsInfo {
	headings: SectionHeadingStat[];
	textLength: number;
}

/** 单本书的归属解析器（随切书重建；内部缓存目录表与各章标题，按需解析离线文档） */
export class BookLocationResolver {
	private readonly bookTitle: string;
	private tocEntries: FlatTocEntry[] | null = null;
	private flatPaths: Map<number, string[]> | null = null;
	private readonly sectionHeadings = new Map<number, SectionHeadingsInfo | null>();
	private readonly priorTitleCache = new Map<number, string | null>();

	constructor(private readonly options: BookLocationResolverOptions) {
		this.bookTitle = normalizeLocationLabel(
			options.bookTitle ?? metadataTitleText(options.book?.metadata?.title),
		);
	}

	private entries(): FlatTocEntry[] {
		if (!this.tocEntries) {
			const book = this.options.book;
			this.tocEntries = flattenTocEntries(book?.toc ?? [], (href) => {
				if (typeof book?.resolveHref !== 'function') return null;
				try {
					return book.resolveHref(href) ?? null;
				} catch {
					return null;
				}
			});
		}
		return this.tocEntries;
	}

	private flatInferredPaths(): Map<number, string[]> {
		if (!this.flatPaths) this.flatPaths = inferFlatTocPaths(this.entries());
		return this.flatPaths;
	}

	private async loadSectionHeadings(index: number): Promise<SectionHeadingsInfo | null> {
		if (this.sectionHeadings.has(index)) return this.sectionHeadings.get(index) ?? null;
		let doc: Document | null = null;
		try {
			doc = await this.options.getDoc(index);
		} catch {
			doc = null;
		}
		if (!doc) {
			this.sectionHeadings.set(index, null);
			return null;
		}
		const info: SectionHeadingsInfo = {
			headings: collectDocumentHeadings(doc).map((h) => ({ level: h.level, label: h.label })),
			textLength: documentBodyTextLength(doc),
		};
		this.sectionHeadings.set(index, info);
		return info;
	}

	/** 向前找最近的「子书标题页」式一级标题（短章节、无章回节标题、非泛称 h1） */
	private async findPriorGroupTitle(index: number): Promise<string | null> {
		if (this.priorTitleCache.has(index)) return this.priorTitleCache.get(index) ?? null;
		let found: string | null = null;
		const min = Math.max(0, index - PRIOR_GROUP_SCAN_LIMIT);
		for (let i = index - 1; i >= min; i--) {
			const info = await this.loadSectionHeadings(i);
			if (!info) continue;
			if (info.textLength > PRIOR_TITLE_MAX_TEXT) continue;
			if (info.headings.some((h) => isMinorChapterLabel(h.label))) continue;
			for (let k = info.headings.length - 1; k >= 0; k--) {
				const heading = info.headings[k];
				if (heading.level === 1 && isGroupTitleCandidate(heading.label)) {
					found = heading.label;
					break;
				}
			}
			if (found) break;
		}
		this.priorTitleCache.set(index, found);
		return found;
	}

	private tocEntryApplies(entry: FlatTocEntry, doc: Document, range: Range): boolean {
		if (!entry.fragment) return true;
		const anchor = findAnchorByFragment(doc, entry.fragment);
		if (!anchor) return false;
		return isBeforeRangeStart(anchor, range);
	}

	/**
	 * 是否值得向前扫描子书标题页：无目录时标题是唯一线索；有目录时只有
	 * 「章节项跨子书重复」（如两段目录里都出现「第一章」）才扫，避免普通
	 * 单本书为找书名页把几十个章节文档全解析一遍（移动端整章解析很贵）。
	 */
	private shouldScanPrior(entries: readonly FlatTocEntry[]): boolean {
		if (entries.length === 0) return true;
		const seen = new Set<string>();
		for (const entry of entries) {
			if (entry.depth !== 0 || !isMinorChapterLabel(entry.label)) continue;
			if (seen.has(entry.label)) return true;
			seen.add(entry.label);
		}
		return false;
	}

	/**
	 * 解析批注（所在 section 序号 + Range）的归属路径。
	 * allowPrior=false：跳过跨章节向前扫描（创建批注时走快路径，不阻塞高亮落盘）。
	 */
	async resolve(index: number, range: Range, allowPrior = true): Promise<string[]> {
		const doc: Document | null = range.startContainer?.ownerDocument ?? null;
		if (!doc) return [];
		const entries = this.entries();
		const sectionEntries = entries.filter((e) => e.sectionIndex === index);

		let matched: FlatTocEntry | null = null;
		for (const entry of sectionEntries) {
			if (this.tocEntryApplies(entry, doc, range)) matched = entry;
		}
		if (!matched && sectionEntries.length > 0) matched = sectionEntries[0];
		if (!matched) {
			for (let i = entries.length - 1; i >= 0; i--) {
				const entry = entries[i];
				if (entry.sectionIndex >= 0 && entry.sectionIndex < index) {
					matched = entry;
					break;
				}
			}
		}

		const tocNested = entries.some((e) => e.depth > 0);
		const tocPath = matched ? cleanLocationPath(matched.labels) : [];
		let flatInferred: string[] | null = null;
		if (matched && !tocNested) {
			const inferred = this.flatInferredPaths().get(matched.id);
			if (inferred && inferred.length) flatInferred = cleanLocationPath(inferred);
		}

		const liveHeadings = collectDocumentHeadings(doc);
		if (!this.sectionHeadings.has(index)) {
			this.sectionHeadings.set(index, {
				headings: liveHeadings.map((h) => ({ level: h.level, label: h.label })),
				textLength: documentBodyTextLength(doc),
			});
		}
		const stack = headingOutlineBefore(liveHeadings, range);
		const headingPath = cleanLocationPath(stack.map((h) => h.label));
		const inSectionGroupHeading = stack.some(
			(h) => h.level === 1 && isGroupTitleCandidate(h.label),
		);

		let path: string[] = [];
		if (tocPath.length >= 2) {
			path = tocPath;
		} else if (flatInferred && flatInferred.length >= 2) {
			path = flatInferred;
		} else if (headingPath.length >= 2) {
			path = headingPath;
		} else if (flatInferred && flatInferred.length === 1) {
			// 平铺目录已把这个目录项本身识别为分组标题（如子书扉页）：不再向前找，避免叠上一本
			path = flatInferred;
		} else {
			const single = tocPath[0] ?? flatInferred?.[0] ?? headingPath[0] ?? '';
			if (single) path = [single];
			const topLevelToc = tocNested && matched && matched.depth === 0;
			if (
				allowPrior
				&& !inSectionGroupHeading
				&& !topLevelToc
				&& this.shouldScanPrior(entries)
			) {
				const prior = await this.findPriorGroupTitle(index);
				if (prior && prior !== single) path = [prior, ...path];
			}
		}
		return cleanLocationPath(path, this.bookTitle);
	}
}

function normalizedPathLabels(
	path: readonly string[] | null | undefined,
	fallbackLabel: string,
): string[] {
	const labels: string[] = [];
	for (const raw of path ?? []) {
		const label = normalizeLocationLabel(raw);
		if (!label) continue;
		if (labels.length && labels[labels.length - 1] === label) continue;
		labels.push(label);
	}
	if (labels.length === 0) labels.push(normalizeLocationLabel(fallbackLabel) || '未命名章节');
	return labels;
}

/** 导出笔记用层级树：按完整路径插入，保留首次出现顺序；同名不同路径天然分组 */
export function groupByLocationPath<T>(
	entries: ReadonlyArray<LocationEntry<T>>,
	fallbackLabel = '未命名章节',
): LocationGroupNode<T>[] {
	const roots: LocationGroupNode<T>[] = [];
	for (const { path, item } of entries) {
		const labels = normalizedPathLabels(path, fallbackLabel);
		let siblings = roots;
		let node: LocationGroupNode<T> | undefined;
		for (const label of labels) {
			node = siblings.find((n) => n.label === label);
			if (!node) {
				node = { label, children: [], items: [] };
				siblings.push(node);
			}
			siblings = node.children;
		}
		if (node) node.items.push(item);
	}
	return roots;
}

/** 侧栏 / 移动端列表用扁平分组：与导出共用完整路径口径（组序 = 首条出现顺序） */
export function groupAnnotationsByLocation<T>(
	entries: ReadonlyArray<LocationEntry<T>>,
	fallbackLabel = '未命名章节',
): Array<{ path: string[]; items: T[] }> {
	const groups = new Map<string, { path: string[]; items: T[] }>();
	for (const { path, item } of entries) {
		const labels = normalizedPathLabels(path, fallbackLabel);
		const key = labels.join('\u0000');
		let group = groups.get(key);
		if (!group) {
			group = { path: labels, items: [] };
			groups.set(key, group);
		}
		group.items.push(item);
	}
	return [...groups.values()];
}

/** 归属路径第 depth 层对应的 Markdown 标题级别（顶层 ##，最深 ######） */
export function locationHeadingLevel(depth: number): number {
	return Math.max(2, Math.min(6, Math.floor(depth) + 2));
}
