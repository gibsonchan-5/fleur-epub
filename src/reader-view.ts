// EPUB 阅读器视图：foliate-view 自定义元素嵌入 Obsidian leaf。
// 阅读体验对齐微信读书 / Apple Books：
//   - 排版：衬线正文 + 完整标题层级，setStyles 注入（foliate 每章加载后自动重注入）
//   - 双模式：滚动 / 翻页（paginator 的 flow 属性，可随时切换）
//   - 翻页模式：右击下一页、左击上一页（点按区域，不干扰选段），支持方向键
// 继承 FileView：registerExtensions 接管 .epub 后，Obsidian 打开文件时回调 onLoadFile。

import { EventRef, Events, FileView, Menu, Notice, Platform, setIcon, TFile, WorkspaceLeaf } from 'obsidian';
import type FleurEpubPlugin from './main';
import { computeFingerprint, liveAnnotations, isAnnotationDeleted, type BookData, type BookMeta, type EpubAnnotation, type AnnotationKind, type SaveOutcome, type SaveScope } from './store';
import { Overlayer } from '../vendor/foliate-js/overlayer.js';
import { AIChatPanel } from './ai-chat-modal';
import { exportAnnotationsToNote } from './annotation-export';
import { cleanAnnotationText } from './text-utils';
import { appendCustomBgDeleteIcon, appendCustomBgPlusIcon } from './custom-bg-icons';
import { isMarkdownComment, renderAnnotationContent } from './annotation-render';
import { TranslationEngine, findParagraphEl, collectParagraphs } from './translator';
import type { PageTurnStyle, ReaderTheme } from './settings';
import { isMobileUI } from './platform';
import { BAR_HIDE_DELAY, isReaderFocusActive, shouldHideBarAfterLeave, toggleReaderFocus } from './focus';
import { outerGapAttrs } from './outer-gap';
import { spacingCss, LETTER_SPACING_DEFAULT, LETTER_SPACING_MAX, WORD_SPACING_DEFAULT, WORD_SPACING_MIN, WORD_SPACING_MAX } from './spacing';
import { isSafeCustomBgUri, sanitizeCssFontStack } from './text-utils';
import { MobileChrome } from './mobile-chrome';
import { matchCatalogFont, FONT_CATALOG } from './font-library';
import { getFleurDictBridge, isDictWord, type FleurDictBridge } from './dict-bridge';
import { StandaloneDictPopup } from './standalone-dict';
import { Wordwise } from './wordwise';
import { ReaderTTS } from './tts';
import { TTSPlayerModal } from './tts-player';
import { cleanTextWithFootnoteRefs, collectFootnoteRefsInRange, excludeFootnoteRectsFromRange, getRangeTextWithout } from './footnote-clean';
import { extractFootnoteText, isBackReference, isFootnoteLink, normalizeFootnoteTarget } from './footnote-core';
import { BookLocationResolver, annotationLocationPath, cleanLocationPath, type LocationBookLike } from './annotation-location';
import '../vendor/foliate-js/view.js';

export const VIEW_TYPE_EPUB = 'fleur-epub-view';

/** 左右点按翻页的区域宽度占比（与微信读书一致的左右各 ~38%） */
const ZONE_RATIO = 0.38;

/** 进度环几何：SVG viewBox 36×36，进度用 dashoffset 表达 */
const RING_RADIUS = 15.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** 滚动模式跨章·新手势间隔：滚轮事件间隔超过该毫秒数视为「松手后再滚」，立即翻章 */
const SCROLL_GESTURE_GAP = 250;
/** 滚动模式跨章·章缘累计门槛：停到章顶/章底后，继续推过该像素量（约 1/3 屏）即翻章 */
const EDGE_CHAIN_ACC = 300;
/** 跨章冷却：翻章后短暂冷却，防止短章节落位前被二次触发连翻两章 */
const CHAIN_COOL = 400;

/**
 * 翻页动画时长（ms，分页模式下点按/键盘/滚轮的程序翻页与手势松手 snap）。
 * 桌面用指针与键盘连翻，调短保证跟手；移动端此前 400ms + ease-in-out 起步慢，
 * 快速连点还会被锁排队，体感迟滞——降到 220ms 并改 easeOutCubic（起手即响应）。
 * 值经 `page-turn-ms` 属性下发给 paginator（见 applyFlow / paginator #scrollTo）。
 */
const PAGE_TURN_MS_DESKTOP = 250;
const PAGE_TURN_MS_MOBILE = 220;

/**
 * TTS 跟读的句级切分字符集。
 * 切点规则（与旧写法 `split(/(?<=[。！？!?…]["」』”’)]?)/)` 等价，但不用 lookbehind
 * —— lookbehind 在 iOS < 16.4 的正则解析期直接抛 SyntaxError，整个 main.js 会失效）：
 * 在「句读符号之后」与「紧跟句读符号的收尾符号之后」切开。
 */
const SENTENCE_PUNCT = '。！？!?…';
/**
 * 收尾符号。注意**不含 `]`**：旧写法 `["」』”’)]?` 里那个 `]` 被正则引擎当作
 * 「类结束 + 字面量 `]` + 可选量词」，而不是类成员，所以 `]` 从来没起过收尾作用
 * （实测 `a。]b` 不会在 `]` 后切开）。这里按实测行为取集合，保持逐例等价。
 */
const CLOSING_MARK = '"」』”’)';

/** 标注颜色（键持久化到书数据；值用于 overlayer 绘制） */
export const HIGHLIGHT_COLORS: Record<string, string> = {
	yellow: '#f2c14e',
	green: '#7bc47f',
	blue: '#64a6e8',
	pink: '#ef8a8a',
	purple: '#ab8de8',
	/** 移动端三色里的「红」（朱红，与暖黄/豆绿同饱和度区间，压在纸面上不刺眼） */
	red: '#dd6a58',
	/** 直线默认色：橙红（较深），划在纸面上醒目但不刺眼（设置页「直线默认颜色」可改） */
	orangered: '#c0492f',
};

/** 桌面端选区工具条：原五色（黄 · 绿 · 蓝 · 粉 · 紫），鼠标点选精度高，色多无妨 */
export const HIGHLIGHT_COLOR_KEYS = ['yellow', 'green', 'blue', 'pink', 'purple'] as const;

/** 移动端选区工具条：黄 · 红 · 绿 三色（触屏上色块越多越难选准，对齐微信读书的做法） */
export const MOBILE_HIGHLIGHT_COLOR_KEYS = ['yellow', 'red', 'green'] as const;

/**
 * 标注颜色解析：颜色键（旧数据 / 工具条色点）与 hex 值（设置页调色盘存的都是 hex）统一转成可用色值。
 * 未知值回落黄色（与历史行为一致）。
 */
export function resolveAnnotationColor(color: string | undefined): string {
	if (color) {
		const keyed = HIGHLIGHT_COLORS[color];
		if (keyed) return keyed;
		if (/^#[0-9a-fA-F]{3,8}$/.test(color)) return color;
	}
	return HIGHLIGHT_COLORS.yellow;
}

/** 阅读主题色板：章节文档（setStyles 注入）与宿主侧（CSS 变量）共用同一套值 */
export const READER_THEMES: Record<ReaderTheme, {
	label: string; bg: string; text: string; muted: string; border: string;
	link: string; hover: string; selection: string; codeBg: string; chrome: string;
}> = {
	light: {
		label: '浅色', bg: '#fcfbf7', text: '#262421', muted: '#6b686a',
		border: 'rgba(0,0,0,.13)', link: '#3a6ea5', hover: 'rgba(0,0,0,.045)',
		selection: 'rgba(90,140,200,.22)', codeBg: 'rgba(0,0,0,.05)', chrome: '#fffdf9',
	},
	dark: {
		label: '深色', bg: '#191817', text: '#c9c7c2', muted: '#9b9891',
		border: 'rgba(255,255,255,.14)', link: '#7aa7d8', hover: 'rgba(255,255,255,.07)',
		selection: 'rgba(90,140,200,.35)', codeBg: 'rgba(255,255,255,.07)', chrome: '#1e1d1c',
	},
	sepia: {
		label: '暖黄', bg: '#f6ecd7', text: '#463c2c', muted: '#8a7c60',
		border: 'rgba(120,90,40,.22)', link: '#9a6b1f', hover: 'rgba(120,90,40,.08)',
		selection: 'rgba(180,120,40,.25)', codeBg: 'rgba(120,90,40,.08)', chrome: '#f4e9d2',
	},
	green: {
		label: '豆绿', bg: '#e7efe4', text: '#2e3b2e', muted: '#6d7f6c',
		border: 'rgba(60,90,60,.22)', link: '#3f7050', hover: 'rgba(0,0,0,.05)',
		selection: 'rgba(70,130,80,.25)', codeBg: 'rgba(60,90,60,.08)', chrome: '#e3ece0',
	},
	// 自定义背景图：色板派生自浅色（纸张类浅色图上墨字可读性最佳）。
	// bg 仅作图片加载前的兜底底色；真正铺图由 buildTypographyCss 注入 html::before。
	custom: {
		label: '自定义', bg: '#fcfbf7', text: '#262421', muted: '#6b686a',
		border: 'rgba(0,0,0,.13)', link: '#3a6ea5', hover: 'rgba(0,0,0,.045)',
		selection: 'rgba(90,140,200,.22)', codeBg: 'rgba(0,0,0,.05)', chrome: '#fffdf9',
	},
};

/** 预置字体（macOS 系统自带为主，值为完整 CSS font-family 栈；'' = 跟随 Obsidian 全局文本字体） */
const PRESET_FONTS: Array<{ label: string; stack: string }> = [
	{ label: '默认 · 跟随 Obsidian', stack: '' },
	{ label: '宋体 — Songti SC', stack: '"Songti SC", "STSong", "SimSun", serif' },
	{ label: '苹方 — PingFang SC', stack: '"PingFang SC", "Helvetica Neue", sans-serif' },
	{ label: '楷体 — Kaiti SC', stack: '"Kaiti SC", "STKaiti", "KaiTi", serif' },
	{ label: '仿宋 — STFangsong', stack: '"STFangsong", "FangSong", serif' },
	{ label: '黑体 — Heiti SC', stack: '"Heiti SC", "STHeiti", "SimHei", sans-serif' },
	{ label: '圆体 — Yuanti SC', stack: '"Yuanti SC", "HYYaKu", sans-serif' },
	{ label: '兰亭黑 — Lantinghei SC', stack: '"Lantinghei SC", "PingFang SC", sans-serif' },
	{ label: '手札体 — Hannotate SC', stack: '"Hannotate SC", "Kaiti SC", cursive' },
	{ label: '行楷 — Xingkai SC', stack: '"Xingkai SC", "Kaiti SC", cursive' },
	{ label: '等宽 — Menlo', stack: 'Menlo, "SF Mono", monospace' },
	{ label: 'Georgia', stack: 'Georgia, "Times New Roman", serif' },
	{ label: 'Helvetica Neue', stack: '"Helvetica Neue", Arial, sans-serif' },
	{ label: 'Times New Roman', stack: '"Times New Roman", Times, serif' },
];

/** 本机字体扫描结果缓存（本次会话内有效） */
let scannedFonts: string[] = [];

/**
 * 在元素内定位一段（空白归一化后的）文本，返回覆盖它的文本节点区间。
 * TTS 跟读高亮用：句子文本来自 innerText 归一化，需映射回真实 DOM 节点
 * （跨 <em>/<strong> 等内联元素的句子也能整体覆盖）。
 */
function findTextInElement(
	el: HTMLElement,
	text: string,
): Array<{ node: Text; start: number; end: number }> {
	const ownerDoc = el.ownerDocument;
	if (!ownerDoc) return [];
	const target = text.replace(/\s+/g, ' ').trim();
	if (!target) return [];

	const tw = ownerDoc.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
		acceptNode: (n) => {
			const tag = n.parentElement?.tagName;
			return tag === 'SCRIPT' || tag === 'STYLE'
				? NodeFilter.FILTER_REJECT
				: NodeFilter.FILTER_ACCEPT;
		},
	});
	const nodes: Text[] = [];
	let n = tw.nextNode() as Text | null;
	while (n) {
		nodes.push(n);
		n = tw.nextNode() as Text | null;
	}
	if (!nodes.length) return [];

	// 拼接原文并建立「归一化索引 → (节点, 原始偏移)」映射：
	// 连续空白折叠为一个空格，只映射到该空白段的第一个字符
	let seq = '';
	const idxMap: Array<{ node: Text; off: number }> = [];
	for (const node of nodes) {
		const data = node.data;
		for (let i = 0; i < data.length; i++) {
			if (/\s/.test(data[i])) {
				if (seq.length && seq[seq.length - 1] !== ' ') {
					seq += ' ';
					idxMap.push({ node, off: i });
				}
				while (i + 1 < data.length && /\s/.test(data[i + 1])) i++;
			} else {
				seq += data[i];
				idxMap.push({ node, off: i });
			}
		}
	}
	const start = seq.indexOf(target);
	if (start < 0) return [];
	const end = start + target.length;

	// 逐归一化字符回溯来源坐标，同节点相邻区间合并
	const ranges: Array<{ node: Text; start: number; end: number }> = [];
	for (let i = start; i < end; i++) {
		const m = idxMap[i];
		if (!m) continue;
		const last = ranges[ranges.length - 1];
		if (last && last.node === m.node && last.end === m.off) last.end = m.off + 1;
		else ranges.push({ node: m.node, start: m.off, end: m.off + 1 });
	}
	return ranges;
}

export class EpubReaderView extends FileView {
	private foliateView: any = null;
	private bookData: BookData | null = null;
	private fingerprint = '';
	private saveTimer: number | null = null;
	/** 标注重挂就绪轮询计时（foliate load 事件早于 overlayer 创建，需延迟挂载） */
	private annMountTimer: number | null = null;
	/** 顶栏进度环：环形进度条 + 中心百分数（滚动/翻页两种模式通用） */
	private progressEl!: HTMLElement;
	private progressArcEl!: SVGCircleElement;
	private progressNumEl!: HTMLElement;
	private titleEl!: HTMLElement;
	private readerEl!: HTMLElement;
	private modeBtnScroll!: HTMLElement;
	private modeBtnPage!: HTMLElement;
	private loadedPath: string | null = null;
	// ── 标注引擎状态 ──
	private lastMouseHost = { x: 0, y: 0 };
	/** 移动端选区稳定判定定时器（selectionchange 防抖） */
	private selChangeTimer: number | null = null;
	/** 选段工具条最近一次弹出时间：collapse 事件的宽限期判定用 */
	private selBarShownAt = 0;
	/** 侧边栏「定位标注」进行中：移动端抑制 show-annotation 弹 action sheet */
	private locating = false;
	private selToolbar: HTMLElement | null = null;
	private annPopup: HTMLElement | null = null;
	/** 批注卡片的全局关闭监听清理函数（外点 / Esc） */
	private annPopupClose: (() => void) | null = null;
	/** 批注弹窗最近一次弹出时间：relocate 宽限期判定用（键盘弹出/字体加载的浮动重排不得闪掉弹窗） */
	private annPopupShownAt = 0;
	/** 弹窗锚点（宿主坐标）：键盘弹出/收起后按可见带重新落位，避免被键盘盖住 */
	private annPopupAnchor: { x: number; y: number } | null = null;
	/** 移动端 · 可见带同步（软键盘）清理函数 */
	private vvCleanup: (() => void) | null = null;
	/** 移动端 · 可见带同步的 rAF 节流句柄 */
	private vvRaf: number | null = null;
	/** 打开 AI 面板时捕获的选区锚点（供「写入批注」延迟落点，选区塌缩后仍可写入） */
	private aiAnnotSeed: { cfi: string; text: string } | null = null;
	/** 上一次 relocate 的全书比例：判定位置是否真的变化（snap 校正等未变时不得关浮层） */
	private lastRelocateFrac: number | null = null;
	private currentSelDoc: Document | null = null;
	/** 选区原始文本（复制用，保留注码） */
	private selSnapshot = '';
	/** 选区清洗后文本（剔除脚注注码；AI 解释 / 翻译 / 查词用） */
	private selSnapshotClean = '';
	/** 旧批注引文展示文本缓存（按 CFI 动态剔除注码，不改存储、不影响同步） */
	private annQuoteCache = new Map<string, { sig: string; text: string }>();
	/** 批注归属路径解析器与缓存（按书懒建；resetBookScopedState 清空） */
	private locationResolver: BookLocationResolver | null = null;
	private annLocationCache = new Map<string, { sig: string; path: string[] }>();
	/** 书籍代际：切书/卸载时递增，旧的异步解析结果不得写回新书的缓存或界面 */
	private bookEpoch = 0;
	/**
	 * 当前章节文档（load 事件更新，与选区生命周期无关）。
	 * 不能用 currentSelDoc 兼任：它会被 hideSelectionToolbar 无条件清空——
	 * 点「译」弹查词窗后 currentSelDoc 即为 null，此时点「注」开关会因
	 * 拿不到 doc 而无法挂载注释（表现为「开注后注释不出现」）。
	 */
	private chapterDoc: Document | null = null;
	// ── 段落对照翻译 ──
	private translator: TranslationEngine | null = null;
	private translateBtn: HTMLElement | null = null;
	// ── WordWise 生词注释（惰性创建：成员初始化早于 plugin 参数属性赋值） ──
	private wordwiseBtn: HTMLElement | null = null;
	private _wordwise: Wordwise | null = null;
	private get wordwise(): Wordwise {
		if (!this._wordwise) {
			// chapterDoc 在每次章节 load 时更新 = 当前章节文档（选区无关）；
			// foliate Paginator 是 closed shadow root，无法从 renderer 拿 doc。
			// currentSelDoc 仅作兜底（load 前就有选区的极端时序）。
			this._wordwise = new Wordwise(this.plugin, () => this.chapterDoc ?? this.currentSelDoc);
		}
		return this._wordwise;
	}
	// ── 移动端 chrome（底部工具栏 + 显隐状态机；桌面端为 null）──
	private chrome: MobileChrome | null = null;
	/** 移动端「听」（Web Speech API 朗读；桌面端为 null） */
	private tts: ReaderTTS | null = null;
	private ttsBtn: HTMLElement | null = null;
	/** TTS 跟读高亮的 span 列表（朗读推进/停止时恢复原状） */
	private ttsHighlightSpans: HTMLSpanElement[] = [];
	/** TTS 状态订阅取消函数（onClose 时解绑） */
	private ttsUnsub: (() => void) | null = null;
	/** 沉浸全屏状态 + 顶栏按钮 + 自动退出订阅 */
	private immersive = false;
	private fsBtn: HTMLElement | null = null;
	private leafChangeRef: EventRef | null = null;
	// ── 桌面全屏：顶栏自动隐藏（悬停顶部唤出）──
	private barEl: HTMLElement | null = null;
	private barShown = false;
	private barHideTimer: number | null = null;
	/** 桌面端听书播放器 Modal（关闭仅收起面板，朗读继续） */
	private ttsModal: TTSPlayerModal | null = null;

	constructor(leaf: WorkspaceLeaf, public plugin: FleurEpubPlugin) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_EPUB;
	}
	getDisplayText(): string {
		return this.file ? this.file.basename : 'FleurEPUB';
	}
	getIcon(): string {
		return 'book-open';
	}

	async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass('fleur-epub-root');

		// 顶栏：书名 · 居中；右侧：模式切换 + 进度
		const bar = createDiv('fleur-epub-bar');
		// 桌面全屏：左侧红绿灯区留一条真实拖窗条。drag 区域会吞掉指针事件，
		// 不能把整条顶栏设为 drag（自动隐藏需要 hover/leave 事件），故单独成元素。
		if (!isMobileUI(this.plugin)) bar.appendChild(createDiv('fleur-epub-bar-drag'));
		// 移动端：顶栏左侧「返回书架」（微信读书式 chevron）；桌面不渲染
		if (isMobileUI(this.plugin)) {
			const backBtn = createSpan('fleur-epub-bar-btn fleur-epub-bar-back');
			setIcon(backBtn, 'chevron-left');
			backBtn.setAttribute('aria-label', '返回书架');
			backBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				void this.plugin.openShelf();
			});
			bar.appendChild(backBtn);
		}
		this.titleEl = createSpan('fleur-epub-title');
		const right = createDiv('fleur-epub-bar-right');

		const seg = createDiv('fleur-epub-mode-seg');
		this.modeBtnScroll = createSpan('fleur-epub-mode-btn');
		this.modeBtnScroll.setText('滚动');
		this.modeBtnPage = createSpan('fleur-epub-mode-btn');
		this.modeBtnPage.setText('翻页');
		this.modeBtnScroll.addEventListener('click', () => this.setFlow('scrolled'));
		this.modeBtnPage.addEventListener('click', () => this.setFlow('paginated'));
		seg.appendChild(this.modeBtnScroll);
		seg.appendChild(this.modeBtnPage);

		// 对照翻译开关（与 Aa 并置）：外语→现代中文 / 文言→白话，AI 自动识别语言
		const trBtn = createSpan('fleur-epub-bar-btn fleur-epub-bar-btn-translate');
		trBtn.setText('译');
		// 不设 aria-label：Obsidian 会把它渲染成悬浮 tooltip，干扰顶栏观感
		trBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			void this.toggleChapterTranslation();
		});
		this.translateBtn = trBtn;

		// 顶栏「听」：微信读书式听书。
		// 移动端恒显示（安卓 WebView 无系统语音，但可走在线引擎，按钮必须可点）；
		// 桌面端仅在系统语音可用时显示，与旧版一致。
		if (ReaderTTS.buttonVisible(this.plugin)) {
			this.tts = new ReaderTTS(this);
			// 播放状态 → 顶栏「听」点亮/熄灭（暂停时半亮，由 CSS 处理）
			this.ttsUnsub = this.tts.onStateChange((s) => {
				this.ttsBtn?.toggleClass('is-active', s.active && !s.paused);
				this.ttsBtn?.toggleClass('is-paused', s.active && s.paused);
			});
			const ttsBtn = createSpan('fleur-epub-bar-btn fleur-epub-bar-btn-tts');
			ttsBtn.setText('听');
			ttsBtn.setAttribute('aria-label', '听书播放器');
			ttsBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				if (this.chrome) {
					// 移动端：bottom sheet 播放器
					this.chrome.openTTSPlayer();
				} else {
					// 桌面端：居中 Modal 播放器（关闭仅收起，朗读继续）
					const tts = this.tts;
					if (!tts) return;
					if (!tts.isActive()) tts.start();
					this.ttsModal?.close();
					this.ttsModal = new TTSPlayerModal(this.app, this);
					this.ttsModal.open();
				}
			});
			this.ttsBtn = ttsBtn;
		}

		// Aa 阅读外观按钮：仅桌面顶栏保留（移动端入口在底部工具栏「排版」，避免重复）
		if (!isMobileUI(this.plugin)) {
			const aaBtn = createSpan('fleur-epub-bar-btn');
			aaBtn.setText('Aa');
			aaBtn.setAttribute('aria-label', '阅读外观');
			aaBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				this.toggleAppearancePanel(aaBtn);
			});
			right.appendChild(aaBtn);
		}

		right.appendChild(trBtn);

		// WordWise 生词注释开关：开启后在正文生词上方绘制简要注释（Kindle 式）
		const wwBtn = createSpan('fleur-epub-bar-btn fleur-epub-bar-btn-wordwise');
		wwBtn.setText('注');
		wwBtn.toggleClass('is-active', this.plugin.settings.wordwiseEnabled === true);
		wwBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			const on = this.plugin.settings.wordwiseEnabled !== true;
			this.plugin.settings.wordwiseEnabled = on;
			void this.plugin.saveSettings();
			wwBtn.toggleClass('is-active', on);
			this.wordwise.setEnabled(on);
			// 行距联动：WordWise 开启时排版 CSS 会对行距做最低保障（给注释留行间空间），
			// 关闭时还原用户行距——必须重注入才生效（内部自带 scheduleRescan）
			this.applyReaderStyles();
		});
		this.wordwiseBtn = wwBtn;
		right.appendChild(wwBtn);
		if (this.ttsBtn) right.appendChild(this.ttsBtn);

		// 全屏：移动端走 fixed 沉浸，桌面端隐藏宿主 chrome（见 focus.ts）
		if (isMobileUI(this.plugin)) right.appendChild(this.createFullscreenButton());

		right.appendChild(seg);
		// 进度环紧靠模式切换右侧并置（微信读书式：一个环看全书进度），
		// 滚动 / 翻页两种模式都常驻可见；间距由 CSS 收紧，视觉上成一组。
		right.appendChild(this.buildProgressRing());
		if (!isMobileUI(this.plugin)) right.appendChild(this.createFullscreenButton());
		bar.appendChild(this.titleEl);
		bar.appendChild(right);

		this.readerEl = createDiv('fleur-epub-reader');
		this.barEl = bar;
		this.contentEl.appendChild(bar);
		this.contentEl.appendChild(this.readerEl);
		// 桌面全屏：顶栏默认隐藏，指针移到窗口顶部才出现（移动端走沉浸 chrome）
		if (!isMobileUI(this.plugin)) this.setupFocusBarAutoHide();

		// 宿主侧键盘翻页（焦点在宿主时生效；iframe 内的由 bindDocEvents 覆盖）
		this.contentEl.addEventListener('keydown', (e: KeyboardEvent) => {
			this.handleKey(e);
		});

		// 宿主侧滚轮：短章节时 iframe 高度只有内容高（可能不足一屏），
		// iframe 下方空白区的滚轮不会进入 iframe 文档，若不在此接住就会「卡住滚不动」。
		// iframe 内的滚轮不会冒泡出 iframe，两侧监听天然互补、不会重复触发。
		this.registerDomEvent(
			this.readerEl,
			'wheel',
			(e: WheelEvent) => this.onReaderWheel(e),
			{ passive: false },
		);

		// Obsidian 全局字体 / 主题变化 → 重新注入排版（默认字体跟随 --font-text，需重取值）
		this.registerEvent(
			this.app.workspace.on('css-change', () => {
				if (this.foliateView) this.applyReaderStyles();
			}),
		);

		// 独立生词本加词广播 → WordWise 立即重扫（注已开时新词注释马上出现，
		// 不等 3s 指纹轮询；注未开时 scheduleRescan 内部直接跳过）。
		// 自定义事件名不在 Workspace.on 的类型重载里，转基础 Events 类型（运行时同一实现）
		this.registerEvent(
			(this.app.workspace as unknown as Events).on('fleur-epub:wordbook-changed', () => {
				this.wordwise.scheduleRescan();
			}),
		);

		// 回到本书（桌面切 tab / 移动端切视图）→ 重扫补画：WordWise 在隐藏页
		// 跳过绘制（见 wordwise 隐藏守卫），且隐藏期间 foliate 可能已重排，
		// 可见后需要按新布局重画一次（scheduleRescan 内部自判开关状态，开销可忽略）
		this.registerEvent(
			this.app.workspace.on('active-leaf-change', () => {
				if (this.app.workspace.getActiveViewOfType(EpubReaderView) === this) {
					this.wordwise.scheduleRescan();
				}
			}),
		);

		// 移动端：创建底部工具栏并让 chrome 初始隐藏（沉浸开局，中央点按呼出）。
		// 桌面端不实例化，此后的所有移动分支均以 this.chrome 是否存在为判断。
		if (isMobileUI(this.plugin)) {
			this.chrome = new MobileChrome(this);
			this.contentEl.appendChild(this.chrome.toolbarEl);
			this.contentEl.addClass('is-chrome-hidden');
			// 软键盘自适应：宿主（Obsidian）弹出键盘时会为输入预留一块等高空白，
			// 阅读区被压成一条、下方露出宿主白底（表现为「批注窗口出现后背景变白」）。
			this.setupMobileViewportSync();
		}

		// 全屏自动退出（移动端沉浸 / 桌面专注共用）：切到其它视图时恢复宿主 chrome，
		// 避免标签栏、侧栏、状态栏被一直藏住。
		this.leafChangeRef = this.app.workspace.on('active-leaf-change', () => {
			if (this.app.workspace.getActiveViewOfType(EpubReaderView) === this) return;
			if (this.immersive) this.setImmersive(false);
			this.setReaderFocus(false);
		});
	}

	/**
	 * 移动端软键盘自适应。
	 *
	 * 背景：Obsidian 移动端在软键盘弹出时会预留一块与键盘等高的空白（把内容顶出键盘），
	 * 而阅读根元素（即 view-content）是 height:100% —— 于是阅读区只剩很窄一条，
	 * 下方的预留区露出宿主白底。批注编辑框聚焦必然弹键盘，所以症状表现为
	 * 「批注窗口出现后背景变白」。
	 *
	 * 做法：监听可见视口（visualViewport）变化，把阅读根元素撑满「可见带」
	 * （顶到键盘上沿），并清掉宿主注入的底部留白。桌面端不注册任何监听。
	 */
	private setupMobileViewportSync(): void {
		const vv = window.visualViewport;
		const schedule = () => {
			if (this.vvRaf !== null) return;
			this.vvRaf = window.requestAnimationFrame(() => {
				this.vvRaf = null;
				this.syncReaderViewport();
				this.reflowAnnPopup();
			});
		};
		vv?.addEventListener('resize', schedule);
		vv?.addEventListener('scroll', schedule);
		window.addEventListener('resize', schedule);
		this.vvCleanup = () => {
			vv?.removeEventListener('resize', schedule);
			vv?.removeEventListener('scroll', schedule);
			window.removeEventListener('resize', schedule);
			if (this.vvRaf !== null) {
				window.cancelAnimationFrame(this.vvRaf);
				this.vvRaf = null;
			}
			this.contentEl.style.removeProperty('height');
			this.contentEl.style.removeProperty('padding-bottom');
		};
		this.syncReaderViewport();
	}

	/** 可见带底部（软键盘弹出时即键盘上沿，宿主坐标） */
	private visibleBandBottom(): number {
		const vv = window.visualViewport;
		return (vv?.offsetTop ?? 0) + (vv?.height ?? window.innerHeight);
	}

	/** 把阅读根元素撑满可见带：宿主为键盘预留的空白（无论落在根元素自身还是父级）都不再露出白底 */
	private syncReaderViewport(): void {
		const root = this.contentEl;
		if (!root?.isConnected) return;
		if (this.immersive) {
			// 沉浸全屏：根元素 fixed inset-0 自适应视口（含软键盘挤压后的视口收缩），
			// 不需要也不允许内联高度——内联 height 会压过 CSS 的 height:auto，
			// 残留非沉浸时按「可见带」算出的偏小值，表现为底部一大截宿主白底。
			if (root.style.height) root.style.removeProperty('height');
			if (root.style.paddingBottom) root.style.removeProperty('padding-bottom');
			return;
		}
		let rect = root.getBoundingClientRect();
		const band = this.visibleBandBottom() - rect.top;
		if (band <= 40) return;
		const cs = getComputedStyle(root);
		const padTop = Number.parseFloat(cs.paddingTop) || 0;
		const padBottom = Number.parseFloat(cs.paddingBottom) || 0;
		// ① 宿主把留白注在根元素自身（padding-bottom + border-box）→ 阅读区被压成一条，清掉它。
		//    注意 clientHeight 含内边距，测不准，必须按内容盒高度判断。
		if (padBottom > 8 && band - (rect.height - padTop - padBottom) > 8) {
			root.setCssStyles({ paddingBottom: '0px' });
			rect = root.getBoundingClientRect();
		}
		// ② 宿主把留白注在父级（子元素撑不过去）→ 显式指定高度铺到可见带底部
		if (band - rect.height > 24) {
			root.setCssStyles({ height: `${Math.round(band)}px` });
		} else if (root.style.height && rect.height - band > 24) {
			// 可见带变大（键盘收起 / 转屏）→ 交回 CSS，避免残留固定高度
			root.style.removeProperty('height');
		}
	}

	/** 可见带变化（键盘弹出/收起）后，把已打开的弹窗重新落位——贴锚点优先，放不下则贴键盘上沿 */
	private reflowAnnPopup(): void {
		const pop = this.annPopup;
		if (!pop || !this.annPopupAnchor) return;
		// 正在输入且弹窗已完整落在可见带内 → 不打扰（键盘动画期间 vv 事件很密集）
		const rect = pop.getBoundingClientRect();
		const bandTop = Math.max(8, (window.visualViewport?.offsetTop ?? 0) + 8);
		const bandBottom = this.visibleBandBottom() - 8;
		const inside = rect.top >= bandTop - 1 && rect.bottom <= bandBottom + 1;
		if (inside && pop.contains(document.activeElement)) return;
		this.placeAnnPopup(pop, this.annPopupAnchor.x, this.annPopupAnchor.y);
	}

	/** 沉浸全屏：隐藏 Obsidian 移动端顶部导航（navbar / tab 头 / view 头），阅读区铺满 */
	setImmersive(on: boolean): void {
		this.immersive = on;
		document.body.toggleClass('fleur-epub-immersive', on);
		this.renderFullscreenState(on);
		if (on) {
			// 进入沉浸：清掉可见带同步写入的内联高度。隐藏导航是纯 CSS 操作，
			// 不会触发 vv/resize，残留的内联 height（按非沉浸时的可见带计算，
			// 比全屏矮约一个 chrome 高度）会压过 fixed inset-0 的 height:auto，
			// 表现为底部留出一大截宿主白底。清掉后根元素随 inset-0 变高，
			// 尺寸变化沿 reader → foliate-view → 分页器传导，RO 自动重排。
			this.contentEl.style.removeProperty('height');
			this.contentEl.style.removeProperty('padding-bottom');
		} else {
			// 退出沉浸：立即重算可见带高度（回到普通布局，根元素重新撑满可用区；
			// 高度变化同样触发分页器重排）
			this.syncReaderViewport();
		}
	}

	/** 顶栏全屏按钮：移动端与桌面共用，图标在 maximize / minimize 间切换 */
	private createFullscreenButton(): HTMLElement {
		const btn = createSpan('fleur-epub-bar-btn fleur-epub-bar-btn-fs');
		setIcon(btn.createSpan('fleur-epub-bar-btn-icon'), 'maximize');
		this.fsBtn = btn;
		this.renderFullscreenState(
			isMobileUI(this.plugin) ? this.immersive : isReaderFocusActive(this.contentEl.ownerDocument),
		);
		btn.addEventListener('click', (e) => {
			e.stopPropagation();
			if (isMobileUI(this.plugin)) {
				this.setImmersive(!this.immersive);
			} else {
				this.setReaderFocus(!isReaderFocusActive(this.contentEl.ownerDocument));
			}
		});
		return btn;
	}

	/** 刷新全屏按钮的图标 / 高亮 / 提示 */
	private renderFullscreenState(active: boolean): void {
		this.fsBtn?.toggleClass('is-active', active);
		this.fsBtn?.setAttribute('aria-label', active ? '退出全屏' : '全屏');
		const icon = this.fsBtn?.querySelector('.fleur-epub-bar-btn-icon');
		if (icon instanceof HTMLElement) setIcon(icon, active ? 'minimize' : 'maximize');
	}

	/**
	 * 桌面全屏下的顶栏自动隐藏：默认收起，指针移到窗口顶部唤醒。
	 *
	 * 唤醒带必须是独立元素：正文在 foliate 的 iframe 里，指针事件不会冒泡到宿主，
	 * 只靠根元素监听会在阅读区上失效。顶栏在唤醒带之上（z-index 更高），
	 * 显示后由顶栏自己接管 hover，离开顶栏（且不在顶部带内）再延迟收起。
	 */
	private setupFocusBarAutoHide(): void {
		const bar = this.barEl;
		if (!bar) return;
		const zone = createDiv('fleur-epub-edge-reveal');
		this.contentEl.appendChild(zone);
		this.registerDomEvent(zone, 'mouseenter', () => this.revealFocusBar());
		this.registerDomEvent(zone, 'mousemove', () => this.revealFocusBar());
		this.registerDomEvent(bar, 'mouseenter', () => {
			if (this.barShown) this.cancelBarHide();
		});
		this.registerDomEvent(bar, 'mouseleave', (e: MouseEvent) => {
			if (!this.barShown) return;
			if (!isReaderFocusActive(this.contentEl.ownerDocument)) return;
			// 指针仍在顶部唤醒带内 → 收起后会立刻被同一指针唤醒，保持显示
			if (!shouldHideBarAfterLeave(e.clientY)) return;
			this.scheduleFocusBarHide();
		});
	}

	private revealFocusBar(): void {
		if (!isReaderFocusActive(this.contentEl.ownerDocument)) return;
		this.setFocusBarShown(true);
	}

	private setFocusBarShown(shown: boolean): void {
		this.barShown = shown;
		this.contentEl.toggleClass('is-bar-shown', shown);
		if (shown) this.cancelBarHide();
	}

	private scheduleFocusBarHide(): void {
		this.cancelBarHide();
		this.barHideTimer = window.setTimeout(() => {
			this.barHideTimer = null;
			if (!isReaderFocusActive(this.contentEl.ownerDocument)) return;
			// 延迟期间指针又回到顶栏 → 不收起
			if (this.barEl?.matches(':hover')) return;
			this.setFocusBarShown(false);
		}, BAR_HIDE_DELAY);
	}

	/** 正文内指针移动＝已离开顶栏；iframe 事件不冒泡，需在章节文档里单独接住 */
	private noteReaderPointerMoved(): void {
		if (!this.barShown) return;
		if (!isReaderFocusActive(this.contentEl.ownerDocument)) return;
		this.scheduleFocusBarHide();
	}

	private cancelBarHide(): void {
		if (this.barHideTimer === null) return;
		window.clearTimeout(this.barHideTimer);
		this.barHideTimer = null;
	}

	/** 桌面全屏：按目标状态进入 / 退出，幂等 */
	private setReaderFocus(on: boolean): void {
		const doc = this.contentEl.ownerDocument;
		if (isReaderFocusActive(doc) === on) {
			this.renderFullscreenState(on);
			if (!on) this.setFocusBarShown(false);
			return;
		}
		this.renderFullscreenState(toggleReaderFocus(doc, this.app.workspace));
		if (on) {
			// 从顶栏按钮进入时指针正压在顶栏上，保持可见；其余入口直接收起
			this.setFocusBarShown(this.barEl?.matches(':hover') === true);
		} else {
			this.setFocusBarShown(false);
		}
	}

	/** 顶栏进度环：细描边环 + 中心百分数（紧靠「滚动 / 翻页」分段控件右侧，两种模式通用） */
	private buildProgressRing(): HTMLElement {
		const wrap = createDiv('fleur-epub-progress');
		wrap.setAttribute('role', 'img');
		wrap.setAttribute('aria-label', '阅读进度');
		const NS = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(NS, 'svg');
		svg.setAttribute('viewBox', '0 0 36 36');
		svg.setAttribute('aria-hidden', 'true');
		const mkCircle = (cls: string): SVGCircleElement => {
			const c = document.createElementNS(NS, 'circle') as SVGCircleElement;
			c.setAttribute('class', cls);
			c.setAttribute('cx', '18');
			c.setAttribute('cy', '18');
			c.setAttribute('r', String(RING_RADIUS));
			return c;
		};
		const track = mkCircle('fleur-epub-progress-track');
		const arc = mkCircle('fleur-epub-progress-arc');
		arc.setAttribute('stroke-dasharray', String(RING_CIRCUMFERENCE));
		arc.setAttribute('stroke-dashoffset', String(RING_CIRCUMFERENCE));
		svg.appendChild(track);
		svg.appendChild(arc);
		wrap.appendChild(svg);
		this.progressNumEl = createSpan('fleur-epub-progress-num');
		this.progressNumEl.setText('0');
		wrap.appendChild(this.progressNumEl);
		this.progressArcEl = arc;
		this.progressEl = wrap;
		return wrap;
	}

	/** 刷新进度环（percent：0–100；首次收到位置后才显形，避免开书瞬间闪 0） */
	private setProgress(percent: number): void {
		const p = Math.max(0, Math.min(100, Math.round(percent)));
		if (this.progressArcEl) {
			this.progressArcEl.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - p / 100));
		}
		this.progressNumEl?.setText(String(p));
		this.progressEl?.setAttribute('aria-label', `阅读进度 ${p}%`);
		this.progressEl?.addClass('is-ready');
	}

	/** Obsidian 打开 .epub 文件时的入口 */
	async onLoadFile(file: TFile): Promise<void> {
		// 同一文件已加载则跳过（leaf 复用 / 重渲染场景）
		if (this.loadedPath === file.path && this.foliateView) return;
		await this.teardownBook();
		this.readerEl.empty();
		await this.loadBook(file);
	}

	async onUnloadFile(_file: TFile): Promise<void> {
		// 切走文件前把进度落盘
		if (this.saveTimer !== null) {
			window.clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		this.closeAppearancePanel();
		if (this.bookData) this.notifyCorrupt(await this.plugin.bookStore.save(this.bookData));
	}

	private async loadBook(file: TFile): Promise<void> {
		// 新书代际：清空上一本书的离线章节文档与引文缓存，在途异步结果按 epoch 丢弃
		this.resetBookScopedState();
		// 开书诊断链（①读取 → ②解析 → ③章节 iframe → ④可阅读）：原为「移动端调试模式」
		// 下的 Notice 诊断，随该开关一并移除，现仅 console.debug（审核规则允许 debug 级）。
		const stage = (msg: string) => console.debug(`[FleurEPUB] ${msg}`);
		try {
			const bytes = await this.app.vault.readBinary(file);
			// foliate-js makeBook 直接接受 File 对象（内部走 vendor/zip.js 解压）
			const fileObj = new File([bytes], file.name, { type: 'application/epub+zip' });
			stage('① EPUB 数据已读取');

			this.readerEl.empty();

			const view = this.foliateView = document.createElement('foliate-view') as any;

			view.addEventListener('relocate', (e: CustomEvent) => {
				const d = e.detail ?? {};
				const percent = typeof d.fraction === 'number' ? Math.round(d.fraction * 100) : undefined;
				if (percent !== undefined) this.setProgress(percent);
				this.scheduleSaveProgress(d.cfi, percent);
			});

			// 每章文档加载完成：绑定 iframe 内交互 + 重新挂载全部标注
			//（foliate 只在 overlayer 上持有当前章节的标注，翻章即失效，需每次重挂；
			//  addAnnotation 内部解析 CFI，非当前章节自动跳过，全部重挂开销可忽略）
			view.addEventListener('load', (e: CustomEvent) => {
				// 翻章 = 阅读位置变了，停止朗读避免与画面脱节
				this.tts?.stop();
				this.ttsBtn?.removeClass('is-active');
				const doc = e.detail?.doc as Document | undefined;
				if (doc) {
					this.chapterDoc = doc;
					// 古籍注码图标修复（外科版）：抢救书内「图片尺寸类」CSS 后再绑交互。
					// 异步、内部全兜底，失败时静默降级为回滚前的现状
					void this.inlineBookImageSizeCss(doc);
					this.bindDocEvents(doc);
					// 清掉书内自带的 title 属性：许多 EPUB 在正文节点上带
					// pagenumber 之类的 title，悬停会弹原生灰条提示，干扰阅读
					doc.querySelectorAll('[title]').forEach((el) => el.removeAttribute('title'));
					// WordWise 生词注释：新章节渲染后扫描绘制（内部幂等，开关关闭时直接跳过）
					this.wordwise.attach(doc);
				// 对照翻译开启时：新章节按「视口优先」续翻（最大单元仍是本章）
				if (this.translator?.isActive() && doc.body?.textContent?.trim()) {
					this.translator.scheduleFocus(doc);
				}
				}
				if (this.bookData) {
					// 注意时序：foliate 的 load 事件在 create-overlayer / #view 切换之前派发，
					// 此时立即 addAnnotation 会因 #getOverlayer 查不到 overlayer 被静默丢弃
					//（重开书、跨章节时标注全部消失的根因）——延迟到 overlayer 就绪后再重挂
					this.remountAnnotationsWhenReady(view, typeof e.detail?.index === 'number' ? e.detail.index : null);
				}
			});

			// 标注绘制：按 kind 分发到 overlayer 的三种画法（对齐 fleur-pdf 高亮/划线/波浪线）
			// 绘制前剔除选区内的脚注注码：高亮 / 划线矩形在注码处留空，注码不再被覆盖
			//（顺带让移动端点按注码命中的是链接而不是高亮标注）。
			view.addEventListener('draw-annotation', (e: CustomEvent) => {
				const { draw, annotation, range } = e.detail ?? {};
				const a = annotation as EpubAnnotation & { value: string };
				const color = resolveAnnotationColor(a?.color);
				if (range) {
					try {
						const r = range as Range;
						const refs = collectFootnoteRefsInRange(r, this.sectionHrefForDoc(r.startContainer?.ownerDocument));
						if (refs.length) excludeFootnoteRectsFromRange(r, refs);
					} catch (err) {
						console.warn('[FleurEPUB] 剔除脚注注码失败', err);
					}
				}
				if (a?.kind === 'underline') draw(Overlayer.underline, { color, width: 2 });
				else if (a?.kind === 'wavy') draw(Overlayer.squiggly, { color, width: 1.4 });
				else draw(Overlayer.highlight, { color });
			});

			// 点击 / 侧边栏定位标注 → 批注卡片（优先用标注 range 定位，避免依赖陈旧鼠标坐标）
			// 桌面端仅展示有批注内容的标注：纯高亮/划线点击不弹窗（清除走右键菜单与侧边栏）；
			// 移动端纯高亮/划线点按 → 清除动作卡（见 showAnnotationActionSheet）
			view.addEventListener('show-annotation', (e: CustomEvent) => {
				const { value, range } = e.detail ?? {};
				const ann = this.findLiveAnnotation((x) => x.cfi === value);
				// 旧批注存储的引文可能仍带注码：展示时按当前 range 动态清洗（不改存储、不影响同步）
				const quoteText = ann ? this.annotationQuoteText(ann, range) : undefined;
				// 移动端：点按标注 → action sheet（查看 / 编辑 / 清除），替代桌面右键清除菜单语义；
				// 侧边栏「定位标注」触发的 show-annotation 只闪位置，不弹 sheet
				if (isMobileUI(this.plugin)) {
					if (ann && !this.locating) this.showAnnotationActionSheet(ann, this.annHostFromRange(range), quoteText);
					return;
				}
				if (!ann?.comment) return;
				const dhost = this.annHostFromRange(range);
				this.showAnnotationViewer(ann, dhost.x, dhost.y, quoteText);
			});

			// 书内链接接管（微信读书式脚注弹卡）——先 preventDefault 拿下控制权，
			// 再异步分级（脚注/尾注 → 内容卡片弹窗；其余链接自行 goTo 保持跳转）。
			// 不能放行默认跳转再异步弹卡，否则脚注会「跳转 + 弹卡」双触发。
			// 移动端始终接管；桌面端按设置开关（footnotePopupOnDesktop，默认开）：
			// 关闭时不接管，放行后由 foliate 自己 goTo(href)，
			// 即原有的定向锚点跳转（滚动 / 翻页两种模式表现一致）。
			view.addEventListener('link', (e: CustomEvent) => {
				if (!isMobileUI(this.plugin) && !this.plugin.settings.footnotePopupOnDesktop) return;
				e.preventDefault();
				void this.handleBookLink(e.detail?.a, e.detail?.href);
			});

			// 翻页 / 滚动时收起全部浮层，并按新视口重排翻译优先级（节流）
			view.addEventListener('relocate', (e: CustomEvent) => {
				// 位置未变的 relocate 不得关闭浮层：移动端每次 touchend 都会触发 snap 校正，
				// 即便无位移也会派发 relocate——点按标注/按钮刚弹出的浮层会在同帧被关掉（表现为闪退）
				const frac = typeof e.detail?.fraction === 'number' ? e.detail.fraction : null;
				const moved = frac === null || this.lastRelocateFrac === null
					|| Math.abs(frac - this.lastRelocateFrac) > 1e-9;
				this.lastRelocateFrac = frac;
				if (!moved) return;
				// 宽限期：批注弹窗刚弹出（<600ms）后的浮动重排（键盘弹出/字体加载 expand）不闪掉弹窗
				// 编辑弹窗（含 textarea）永不因 relocate 自动关闭：平板上编辑时软键盘弹出 →
				// 视口 resize → 重排 relocate，若此刻拆掉编辑窗，表现为「编辑时闪退」。
				// 编辑窗只通过 ✕ / 取消 / 保存 / 点击外部 关闭。
				const isEditor = !!this.annPopup?.querySelector('textarea');
				if (!isEditor && (!this.annPopup || Date.now() - this.annPopupShownAt >= 600)) this.hideAnnPopup();
				// 选区仍活动 → 保留选段工具条：选段本身可能触发布局微调型 relocate；
				// 真翻页时选区塌缩，下轮 selectionchange 自然收起
				const sel = this.currentSelDoc?.getSelection();
				const selAlive = !!(sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.toString().trim());
				if (!selAlive) this.hideSelectionToolbar();
				// 移动端：翻页 / 跳转后自动收起 chrome（sheet 打开时保持，供进度 slider 连续拖动）
				this.chrome?.onRelocate();
				this.translator?.scheduleFocus();
			});

			this.readerEl.appendChild(view);
			await view.open(fileObj);
			stage('② EPUB 格式解析完成');

			// 首个章节 load 事件（诊断链 ③）；渲染看门狗已随调试模式移除
			view.addEventListener('load', () => {
				stage('③ 章节 iframe 已加载');
			}, { once: true });

			// 阅读模式与翻页动画
			this.applyFlow();

			// 排版：衬线正文 + 标题层级 + 段落节奏（微信读书 / Apple Books 风格）
			this.applyReaderStyles();

			// 段落对照翻译引擎（章节粒度 + 缓存，详见 translator.ts）
			this.initTranslator();

			// 元信息 → 书指纹 → 恢复进度
			const meta: BookMeta = {
				title: view.book?.metadata?.title,
				creator: view.book?.metadata?.author ?? view.book?.metadata?.creator,
				language: view.book?.metadata?.language,
				identifier: view.book?.metadata?.identifier,
			};
			this.fingerprint = computeFingerprint(meta);
			this.bookData =
				(await this.plugin.bookStore.load(this.fingerprint)) ?? {
					fingerprint: this.fingerprint,
					book: meta,
					progress: {},
					annotations: [],
				};
			this.bookData.book = meta;

			this.titleEl.setText(meta.title ?? file.basename);

			// 进度环立即显形：用已存进度先画一次，避免依赖首次 relocate 才有环
			//（ relocate 未带 fraction 时环会一直 opacity:0，表现为「进度环不见了」）
			this.setProgress(this.bookData.progress?.percent ?? 0);

			const cfi = this.bookData.progress?.cfi;
			if (cfi) {
				try {
					await view.goTo(cfi);
				} catch {
					new Notice('上次阅读位置无法恢复，已回到开头', 3000);
					await view.init({ lastLocation: undefined });
				}
			} else {
				await view.init({ lastLocation: undefined });
			}
			stage('④ 渲染完成，可以阅读');

			this.loadedPath = file.path;
			this.plugin.events.trigger('fleur-epub:book-opened');
			// console.debug：审核规则只允许 warn / error / debug（console.log 会被判为多余日志）
			console.debug(`[FleurEPUB] 已打开（指纹 ${this.fingerprint}）`);
		} catch (err) {
			console.error('[FleurEPUB] 打开 EPUB 失败', err);
			// 移动端无控制台：直接浮出错误信息（诊断用）
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`EPUB 打开失败：${msg}`, 8000);
			this.readerEl.empty();
			this.readerEl
				.createDiv('fleur-epub-error')
				.setText('无法打开此 EPUB 文件。可能文件损坏或格式不受支持。');
		}
	}

	// ════════ 段落对照翻译（微信读书式，视口优先 + 渐进推进 + 缓存） ════════

	private initTranslator(): void {
		this.translator = new TranslationEngine(this.plugin, {
			getData: () => this.bookData,
			save: () => this.saveBookData('translations'),
			onNotice: (msg, timeout) => new Notice(msg, timeout ?? 2400),
		});
		this.translator.docsProvider = () =>
			(this.foliateView?.renderer?.getContents?.() ?? [])
				.map((c: { doc?: Document }) => c.doc)
				.filter((d: Document | undefined): d is Document => !!d && !!d.body);
		this.translator.currentDocProvider = () => this.currentChapterDoc();
		// 阅读视口 = paginator 元素的矩形（宿主坐标），用于判定「当前正在读的那一屏」
		this.translator.viewportProvider = () => {
			const el = this.foliateView?.renderer as HTMLElement | undefined;
			const r = el?.getBoundingClientRect?.();
			if (!r || !r.height) return null;
			return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
		};
		this.renderTranslateState();
	}

	/** 当前章节文档（foliate 预载的相邻章节不算） */
	private currentChapterDoc(): Document | null {
		const view = this.foliateView as any;
		const contents = view?.renderer?.getContents?.() ?? [];
		const index = view?.lastLocation?.index;
		if (typeof index === 'number') {
			const hit = contents.find((c: { index?: number }) => c.index === index);
			if (hit?.doc) return hit.doc as Document;
		}
		return (contents[0]?.doc as Document | undefined) ?? null;
	}

	/**
	 * 对照翻译的进度反馈策略：完全静默。
	 * 译文逐段出现本身就是进度；开启/失败/整章跳过走 Notice。
	 * （原常驻进度胶囊在连续滚动时会反复弹收、闪烁干扰阅读，已移除。）
	 */

	/** 顶栏「译」：对照翻译开关（当前页优先嵌入，其余后台逐章续翻） */
	private async toggleChapterTranslation(): Promise<void> {
		if (!this.foliateView) {
			new Notice('请先打开一本 EPUB', 1800);
			return;
		}
		if (!this.translator) this.initTranslator();
		const engine = this.translator;
		if (!engine) return;

		if (engine.isActive()) {
			engine.setActive(false);
			// 译文随即从正文消失、「译」按钮态同步变化 → 不再弹提示
			this.renderTranslateState();
			return;
		}

		// AI 引擎需要密钥；微软机翻免密钥（无 Key 的用户也可用对照翻译）
		const useMt = (this.plugin.settings.translationEngine ?? 'ai') === 'microsoft';
		if (!useMt && !this.plugin.settings.apiKey) {
			new Notice('当前引擎为 AI 翻译，请先在设置中配置 API Key，或切换为微软机翻', 3600);
			return;
		}

		const doc = this.currentChapterDoc();
		if (!doc || !collectParagraphs(doc).length) {
			new Notice('本章没有需要对照翻译的段落（翻到下一章会自动续翻）', 2600);
			return;
		}

		engine.setActive(true);
		this.renderTranslateState();
		engine.focus(doc);
		new Notice(
			useMt
				? '已开启对照翻译（微软机翻）：当前页优先，其余后台续翻；机翻不支持文言文→白话'
				: '已开启对照翻译：当前页优先，其余后台续翻',
			2600,
		);
	}

	/** 同步「译」按钮的开启态 */
	private renderTranslateState(): void {
		const active = this.translator?.isActive() ?? false;
		if (!this.translateBtn) return;
		this.translateBtn.toggleClass('is-active', active);
		this.translateBtn.removeAttribute('aria-label');
	}

	/** 选区工具条「译」：翻译选区所在段落（整段对照，命中缓存零消耗） */
	private translateSelectionParagraph(doc: Document): void {
		const sel = doc.getSelection();
		if (!sel || sel.rangeCount === 0) return;
		const range = sel.getRangeAt(0);
		const startEl = range.startContainer instanceof Element
			? range.startContainer
			: range.startContainer.parentElement;
		const p = findParagraphEl(startEl ?? null);
		if (!p) {
			new Notice('未找到可翻译的段落', 1800);
			return;
		}
		if (!this.translator) this.initTranslator();
		const engine = this.translator;
		if (!engine) return;
		// AI 引擎需要密钥；微软机翻免密钥
		const useMt = (this.plugin.settings.translationEngine ?? 'ai') === 'microsoft';
		if (!useMt && !this.plugin.settings.apiKey) {
			new Notice('当前引擎为 AI 翻译，请先在设置中配置 API Key，或切换为微软机翻', 3600);
			return;
		}
		void engine.translateParagraphEl(p).then((r) => {
			// 成功时译文直接出现在该段下方，不弹提示；失败/无需翻译才需要说明
			if (r === 'fail') new Notice(`翻译失败：${engine.getLastError() ?? '请检查 AI 设置与网络'}`, 4000);
			else if (r !== 'ok') new Notice('该段无需翻译（已是中文或与原文本相同）', 2000);
		});
	}

	// ════════ FleurDict 查词桥接（详见 dict-bridge.ts） ════════

	/**
	 * 查词：调 FleurDict 在选区旁弹查词窗（词典释义 + AI 详解 + 加入生词本）。
	 * 词与上下文在点击的同步段先行捕获——工具条随即收起，异步段里选区快照可能已被清理。
	 */
	private async dictLookup(bridge: FleurDictBridge, host: { x: number; y: number }): Promise<void> {
		const snapshot = this.selSnapshotClean || this.selSnapshot;
		const word = snapshot.trim();
		if (!word) return;
		const context = snapshot;
		// 查词来源由 fleur-epub 设置固定指定（不跟随 FleurDict 设置，因部分用户未装 FleurDict）
		const source = this.plugin.settings.dictSource;
		const shown = await bridge.lookupWordAt(word.toLowerCase(), host.x, host.y, {
			source,
			onAddToWordbook: () => void this.addWordToWordbook(bridge, word, context),
		});
		if (!shown) new Notice('FleurDict 查询失败，请确认其已启用且网络可用', 3000);
	}

	/**
	 * 内置独立查词（FleurDict 不在场时的降级路径）：有道 / Free Dictionary 直连。
	 * 弹窗交互与 FleurDict 查词窗对齐（拖拽/缩放/记忆/AI 详解/生词本），
	 * 释义复用弹窗查询结果，不二次请求。
	 */
	private standaloneLookup(host: { x: number; y: number }): void {
		const snapshot = this.selSnapshotClean || this.selSnapshot;
		const word = snapshot.trim();
		if (!word) return;
		const context = snapshot;
		let prefetched = { meaning: '', phonetic: '' };
		new StandaloneDictPopup(this.plugin, {
			x: host.x,
			y: host.y,
			word,
			source: this.plugin.settings.dictSource,
			// 弹窗查询完成后回填释义，供「＋ 生词本」落词时复用
			onQueryResult: (entry) => {
				if (!entry) return;
				prefetched = {
					meaning: entry.meanings
						.map((m) => {
							const defs = m.definitions.map((d) => d.definition).join('；');
							return m.partOfSpeech && defs ? `${m.partOfSpeech} ${defs}` : defs;
						})
						.filter(Boolean)
						.join('；'),
					phonetic: entry.phonetics.find((p) => p.text)?.text ?? '',
				};
			},
			// AI 详解：与工具条「AI」同管线（浮动面板、多轮追问），但不注入批注回调
			onAIDetail: () => {
				this.aiAnnotSeed = null;
				new AIChatPanel(this.plugin, word, 'explain').open(host.x, host.y);
			},
			onAddToWordbook: () => {
				// 独立查词的落词永远进本地词库（FleurDict 不在场，无从同步）
				void this.plugin.addLocalWordbookEntry(word, context, null, prefetched);
			},
		}).open().catch(() => undefined);
	}

	/** 加入生词本：同步开 → FleurDict 全管线（含欧路同步）；同步关 → 独立生词本 */
	private async addWordToWordbook(bridge: FleurDictBridge, word: string, context: string): Promise<void> {
		try {
			if (this.plugin.settings.dictSyncWordbook) {
				await bridge.addToWordbook(word, context);
			} else {
				await this.plugin.addLocalWordbookEntry(word, context, bridge);
			}
		} finally {
			// 加词后立即重扫：新注释马上出现在当前页（词库轮询是 3s 兜底，这里要即时）
			this.wordwise.scheduleRescan();
		}
	}

	/** 应用阅读模式（滚动 / 翻页）：设置 renderer 属性并刷新分段控件状态 */
	private applyFlow(): void {
		const flow = this.plugin.settings.flow;
		const renderer = this.foliateView?.renderer;
		if (renderer) {
			renderer.setAttribute('flow', flow);
			// 翻页模式启用平滑翻页动画
			if (flow === 'paginated') renderer.setAttribute('animated', '');
			else renderer.removeAttribute('animated');
			// 程序翻页（点按 / 键盘 / 滚轮）的动画时长按平台下发：桌面调短（指针连翻更跟手），
			// 移动端保留柔顺时长。手势松手的 snap 动画不受此值影响。
			renderer.setAttribute(
				'page-turn-ms',
				String(isMobileUI(this.plugin) ? PAGE_TURN_MS_MOBILE : PAGE_TURN_MS_DESKTOP),
			);
			this.applyPageTurnStyle();
			this.applyColumnLayout();
			// flow 切换是纯重排，foliate 不重派 load 事件 → wordwise 的 SVG 还留着
			// 旧布局的 viewBox（翻页 = 多列总宽），必须显式重扫重画，否则注释被
			// max-width 钳制等比缩小且坐标全错
			this.wordwise.scheduleRescan();
		}
		this.modeBtnScroll.toggleClass('is-active', flow === 'scrolled');
		this.modeBtnPage.toggleClass('is-active', flow === 'paginated');
	}

	/** 应用翻页效果（分页模式）：属性 page-turn-style 由 paginator 的合成动画读取 */
	private applyPageTurnStyle(): void {
		const renderer = this.foliateView?.renderer;
		if (!renderer) return;
		const raw = this.plugin.settings.pageTurnStyle;
		const style: PageTurnStyle = raw === 'fade' || raw === 'zoom' || raw === 'none' ? raw : 'slide';
		renderer.setAttribute('page-turn-style', style);
	}

	/** 应用分栏设置（翻页模式）：max-column-count 1 = 单栏 2 = 双栏；设置页变更时即时调用 */
	applyColumnLayout(): void {
		const renderer = this.foliateView?.renderer;
		if (!renderer) return;
		const count = this.plugin.settings.flow === 'paginated' ? this.plugin.settings.columns : 1;
		renderer.setAttribute('max-column-count', String(count));
		// 单栏 / 双栏对外侧留白的处理不同（双栏不可放宽行宽上限，否则会塌成单栏）
		this.applyOuterGap();
	}

	/** 切换阅读模式（顶栏分段控件） */
	private setFlow(flow: 'scrolled' | 'paginated'): void {
		if (this.plugin.settings.flow === flow) return;
		this.plugin.settings.flow = flow;
		void this.plugin.saveSettings();
		this.applyFlow();
	}

	/** 播放器/移动端交互取用 TTS 实例 */
	getTTS(): ReaderTTS | null {
		return this.tts;
	}

	/**
	 * 终止听书后退出播放器：桌面关 Modal、移动端收 bottom sheet。
	 * 只由「终止」按钮调用；面板右上角 × 仍走各自的「仅收起、朗读继续」。
	 */
	dismissTTSPlayer(): void {
		const modal = this.ttsModal;
		this.ttsModal = null;
		modal?.close();
		this.chrome?.closeTTSPlayer();
	}

	/** TTS 素材：当前章节按块级元素切段（段落边界即自然停顿）+ 文档语言；无内容返回 null */
	/** 当前章节语言（声源列表排序用，轻量不扫正文） */
	getTTSChapterLang(): string {
		const view = this.foliateView;
		const renderer = view?.renderer;
		const contents: Array<{ doc: Document; index: number }> = renderer?.getContents?.() ?? [];
		const doc = contents[0]?.doc;
		return (
			doc?.documentElement?.getAttribute('lang') ||
			String((view?.book?.metadata as any)?.language ?? '')
		);
	}

	/** TTS 朗读单元：句子文本 + 所在段落元素（用于跟读高亮定位） */
	getTTSChapter(): { items: Array<{ el: HTMLElement; text: string }>; lang: string } | null {
		const view = this.foliateView;
		const renderer = view?.renderer;
		const contents: Array<{ doc: Document; index: number }> = renderer?.getContents?.() ?? [];
		if (!contents.length) return null;
		const cur = typeof renderer?.index === 'number' ? renderer.index : contents[0].index;
		const entry = contents.find((c) => c.index === cur) ?? contents[0];
		const doc = entry.doc;
		const lang =
			doc?.documentElement?.getAttribute('lang') ||
			String((view?.book?.metadata as any)?.language ?? '');
		const blocks = Array.from(
			doc.body?.querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, blockquote, dd, dt') ?? [],
		) as HTMLElement[];
		const items: Array<{ el: HTMLElement; text: string }> = [];
		for (const el of blocks) {
			const t = el.innerText?.replace(/\s+/g, ' ').trim();
			if (!t) continue;
			// 句级切分：按中英句读断句，跟读高亮粒度与微信读书对齐。
			// 不能用零宽 lookbehind 切分——lookbehind 在 iOS < 16.4 的正则解析期直接抛
			// SyntaxError，整个 main.js 都会失效。这里改成等价的逐字符扫描：
			// 切点在「句读符号之后」与「紧跟句读符号的收尾符号之后」，与原写法
			// split(/(?<=[。！？!?…]["」』”’)]?)/) 逐步一致（已用差分测试逐例核对）。
			// 收尾符号是单独成片（长度 1）的——下游「过短碎片并入前一句」正是靠这个把
			// 「。」+「」」重新接回一句，不能在这里提前合并，否则断句粒度会变。
			const parts: string[] = [];
			let cut = 0;
			for (let i = 0; i < t.length; i++) {
				const ch = t[i];
				if (SENTENCE_PUNCT.includes(ch) || (i > 0 && CLOSING_MARK.includes(ch) && SENTENCE_PUNCT.includes(t[i - 1]))) {
					parts.push(t.slice(cut, i + 1));
					cut = i + 1;
				}
			}
			// 尾部残片无条件入列（可能为空串）：与 split 的行为对齐，空串由下面 filter 掉
			parts.push(t.slice(cut));
			const sentences = parts.map((s) => s.trim()).filter(Boolean);
			for (const s of sentences) {
				// 过短碎片（如引号残留）并入前一句，避免朗读碎片化
				if (items.length && s.length < 2) {
					items[items.length - 1].text += s;
				} else {
					items.push({ el, text: s });
				}
			}
		}
		return items.length ? { items, lang } : null;
	}

	/** TTS 跟读：清除上一句高亮，在段落原文中定位本句并加灰底高亮 */
	highlightTTSSentence(el: HTMLElement, text: string): void {
		try {
			const doc = el.ownerDocument;
			if (!doc) return;
			this.clearTTSHighlight();
			// 首次注入高亮样式到 iframe 文档（每次章节加载是新 doc，幂等）
			if (!doc.getElementById('fleur-epub-tts-style')) {
				const style = doc.createElement('style');
				style.id = 'fleur-epub-tts-style';
				style.textContent =
					'.fleur-epub-tts-hl{background:rgba(127,127,127,.28);border-radius:2px;'+
					'-webkit-box-decoration-break:clone;box-decoration-break:clone;}';
				(doc.head ?? doc.documentElement).appendChild(style);
			}
			const ranges = findTextInElement(el, text);
			// 从后往前包裹，避免 splitText 使先前捕获的引用失效
			for (let i = ranges.length - 1; i >= 0; i--) {
				const { node, start, end } = ranges[i];
				if (end <= start) continue;
				let target = node;
				if (end < target.length) target.splitText(end);
				if (start > 0) target = target.splitText(start);
				const span = doc.createElement('span');
				span.className = 'fleur-epub-tts-hl';
				target.parentNode?.insertBefore(span, target);
				span.appendChild(target);
				this.ttsHighlightSpans.push(span);
			}
			// 跟读翻页：滚动模式平滑滚动居中；翻页模式目标句不在当前页时自动翻页
			const span = this.ttsHighlightSpans[0];
			if (!span) return;
			if (this.plugin.settings.flow !== 'paginated') {
				span.scrollIntoView({ block: 'center', behavior: 'smooth' });
			} else {
				const renderer = this.foliateView?.renderer as any;
				if (renderer?.scrollToAnchor) {
					// 分页模式：iframe 视口横跨全部列（翻页靠外层容器横向滚动），
					// client rects 相对 iframe 视口，无法用视口判可见性；
					// 直接交给 foliate scrollToAnchor：同页时 scrollLeft 未变 = 无操作，跨页 = 翻页
					void renderer.scrollToAnchor(span);
				} else {
					span.scrollIntoView({ block: 'center', behavior: 'smooth' });
				}
			}
		} catch {
			/* 高亮是锦上添花，任何异常都不打断朗读 */
		}
	}

	/** 清除全部 TTS 跟读高亮（恢复为普通文本节点） */
	clearTTSHighlight(): void {
		for (const span of this.ttsHighlightSpans) {
			const parent = span.parentNode;
			if (!parent) continue;
			parent.insertBefore(span.ownerDocument.createTextNode(span.textContent ?? ''), span);
			span.remove();
			parent.normalize();
		}
		this.ttsHighlightSpans = [];
	}

	/** 移动端背景 sheet：当前主题 key */
	getReaderTheme(): string {
		return this.plugin.settings.theme;
	}

	/** 移动端背景 sheet：切换主题（持久化 + 重应用样式；Aa 面板下次打开同步） */
	async setReaderTheme(theme: ReaderTheme): Promise<void> {
		if (this.plugin.settings.theme === theme) return;
		this.plugin.settings.theme = theme;
		await this.plugin.saveSettings();
		this.applyReaderStyles();
	}

	/** 当前激活槽位的自定义背景图（data URI；'' = 未上传/空槽） */
	getCustomBg(): string {
		return this.getCustomBgAt(this.plugin.settings.customBgIdx);
	}

	/** 指定槽位的自定义背景图（data URI；'' = 空槽/非法值） */
	getCustomBgAt(slot: number): string {
		const raw = this.plugin.settings.customBgs[slot] ?? '';
		return isSafeCustomBgUri(raw) ? raw : '';
	}

	/** 当前激活的自定义背景槽位（0 / 1） */
	getActiveCustomSlot(): number {
		return this.plugin.settings.customBgIdx;
	}

	/** 切换激活槽位（theme 保持/切为 custom；用于点击已上传槽位的缩略图） */
	async activateCustomBg(slot: number): Promise<void> {
		if (!this.getCustomBgAt(slot)) return;
		this.plugin.settings.customBgIdx = slot;
		this.plugin.settings.theme = 'custom';
		await this.plugin.saveSettings();
		this.applyReaderStyles();
	}

	/**
	 * 自定义背景图上传入口（桌面 swatch / 移动端 sheet 共用）：
	 * 文件选择 → canvas 压缩 → 写入指定槽位并激活 → 热生效。
	 * 取消或解码失败返回 false（不改动任何状态）。
	 */
	async chooseCustomBg(slot: number): Promise<boolean> {
		const dataUri = await this.pickAndCompressCustomBg();
		if (!dataUri) return false;
		this.plugin.settings.customBgs[slot] = dataUri;
		this.plugin.settings.customBgIdx = slot;
		this.plugin.settings.theme = 'custom';
		await this.plugin.saveSettings();
		this.applyReaderStyles();
		return true;
	}

	/** 删除指定槽位背景图；若删除的是激活槽则回退浅色主题（空位重新显示「+」） */
	async deleteCustomBg(slot: number): Promise<void> {
		this.plugin.settings.customBgs[slot] = '';
		if (this.plugin.settings.theme === 'custom' && this.plugin.settings.customBgIdx === slot) {
			this.plugin.settings.theme = 'light';
		}
		await this.plugin.saveSettings();
		this.applyReaderStyles();
	}

	/** 唤起系统文件选择器，选中图片后压缩为 data URI；取消/失败返回 null */
	private pickAndCompressCustomBg(): Promise<string | null> {
		return new Promise((resolve) => {
			const input = document.createElement('input');
			input.type = 'file';
			input.accept = 'image/*';
			input.addEventListener('change', () => {
				const file = input.files?.[0];
				if (!file) {
					resolve(null);
					return;
				}
				this.compressCustomBg(file)
					.then(resolve)
					.catch((err) => {
						console.warn('[FleurEpub] 背景图处理失败', err);
						resolve(null);
					});
			});
			// 用户在系统对话框点取消：部分平台不发 change，走 cancel（Chromium 支持）
			input.addEventListener('cancel', () => resolve(null));
			input.click();
		});
	}

	/**
	 * 背景图压缩：最长边压到 ≤1600px、JPEG 质量 0.8（典型纸张照片 → 100–300KB，
	 * base64 后约 130–400KB，settings.json 可承受）。透明 PNG 先铺白底再画，
	 * 避免透明区转 JPEG 变黑。结果超 800KB 时降档重试一次（0.7 倍尺寸 / 质量 0.7）。
	 */
	private async compressCustomBg(file: File): Promise<string> {
		const url = URL.createObjectURL(file);
		try {
			const img = await new Promise<HTMLImageElement>((res, rej) => {
				const im = new Image();
				im.onload = () => res(im);
				im.onerror = () => rej(new Error('图片解码失败'));
				im.src = url;
			});
			const draw = (scale: number, quality: number): string => {
				const w = Math.max(1, Math.round(img.naturalWidth * scale));
				const h = Math.max(1, Math.round(img.naturalHeight * scale));
				const canvas = document.createElement('canvas');
				canvas.width = w;
				canvas.height = h;
				const ctx = canvas.getContext('2d');
				if (!ctx) throw new Error('canvas 2d 上下文不可用');
				ctx.fillStyle = '#fcfbf7';
				ctx.fillRect(0, 0, w, h);
				ctx.drawImage(img, 0, 0, w, h);
				return canvas.toDataURL('image/jpeg', quality);
			};
			const maxEdge = 1600;
			const first = draw(Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight)), 0.8);
			if (first.length <= 800_000) return first;
			return draw(Math.min(1, (maxEdge * 0.7) / Math.max(img.naturalWidth, img.naturalHeight)), 0.7);
		} finally {
			URL.revokeObjectURL(url);
		}
	}

	/**
	 * 默认正文字体：跟随 Obsidian 全局文本字体（body 上的 --font-text）。
	 * 章节文档是独立 iframe，拿不到宿主 CSS 变量，故在宿主侧取值后写入注入样式。
	 * 取值顺序：override 变量（Obsidian 外观设置 / Custom Font Loader 均写这里）
	 * → --font-text → --font-default → 宋体栈。
	 */
	private resolveDefaultFont(): string {
		const cs = getComputedStyle(document.body);
		const read = (name: string) => cs.getPropertyValue(name).replace(/\s+/g, ' ').trim();
		const stack = read('--font-text-override') || read('--font-text') || read('--font-default');
		if (stack && !stack.startsWith('var(')) return stack;
		return '"Songti SC", "STSong", "SimSun", "Noto Serif CJK SC", Georgia, "Times New Roman", serif';
	}

	/**
	 * 收集字体栈中字体名对应的宿主 @font-face 规则（含 base64 数据，Custom Font Loader
	 * 等插件通过它跨平台提供字体）。书籍 iframe 是独立文档，宿主注册的 @font-face 不可见，
	 * 不注入的话「跟随 Obsidian」只能拿到字体名却没有字体本体，静默回退宋体。
	 * 同时遍历 document.styleSheets 与 adoptedStyleSheets（新版插件用 constructable sheets）。
	 */
	private collectFontFaceCss(fontStack: string): string {
		const names = new Set<string>();
		for (const m of fontStack.matchAll(/"([^"]+)"|'([^']+)'|([^,]+)(?=,|$)/g)) {
			const name = (m[1] ?? m[2] ?? m[3])?.trim().replace(/^["']|["']$/g, '');
			if (name && !/^(serif|sans-serif|monospace|cursive|fantasy|ui-[\w-]+)$/i.test(name))
				names.add(name.toLowerCase());
		}
		const sheets: Array<CSSStyleSheet> = [];
		for (let i = 0; i < document.styleSheets.length; i++) sheets.push(document.styleSheets[i]);
		for (const sheet of (document as Document & { adoptedStyleSheets?: CSSStyleSheet[] }).adoptedStyleSheets ?? [])
			sheets.push(sheet);
		const faces: string[] = [];
		for (const sheet of sheets) {
			let rules: ArrayLike<CSSRule>;
			try {
				rules = sheet.cssRules;
			} catch {
				continue; // 跨域样式表不可枚举，跳过
			}
			for (const rule of Array.from(rules)) {
				if (!(rule instanceof CSSFontFaceRule)) continue;
				const family = rule.style.getPropertyValue('font-family').replace(/["']/g, '').trim().toLowerCase();
				if (family && names.has(family)) faces.push(rule.cssText);
			}
		}
		return faces.join('\n');
	}

	/** 排版样式：注入章节文档（foliate 在每次章节加载后自动重注入 setStyles） */
	applyReaderStyles(): void {
		// 宿主侧顶栏 / 阅读区底色随主题联动
		this.contentEl.setAttribute('data-reader-theme', this.plugin.settings.theme);
		const renderer = this.foliateView?.renderer;
		if (renderer?.setStyles) renderer.setStyles(this.buildTypographyCss());
		// 页边距基准：foliate observed attribute（滚动/翻页两种 flow 均生效，设置即重排）
		if (renderer) {
			renderer.setAttribute('margin', `${this.plugin.settings.pageMargin}px`);
			// 左右边距（独立调节）：在对称页边距基础上给 renderer 加额外 padding。
			// paginator 内部有 ResizeObserver 监听自身尺寸，padding 变化自动触发重排；
			// 不侵入 foliate 分栏/翻页数学，滚动与翻页两种 flow 均适用。
			renderer.style.paddingLeft = `${this.plugin.settings.marginLeft ?? 0}px`;
			renderer.style.paddingRight = `${this.plugin.settings.marginRight ?? 0}px`;
			// 上下边距：同理加在渲染器内边距上。paginator 的宿主是 border-box +
			// overflow:hidden，上下内边距会直接压缩内容区高度（翻页时该页行数变少），
			// 滚动模式下则是上下各留出一条不随内容滚动的白边。
			renderer.style.paddingTop = `${this.plugin.settings.marginTop ?? 0}px`;
			renderer.style.paddingBottom = `${this.plugin.settings.marginBottom ?? 0}px`;
			// 左右外侧留白：foliate 内建的那圈白边（面板里任何一项都压不掉）的解法
			this.applyOuterGap(renderer);
		}
		// 排版变化（字号/字重/行距/边距）→ 布局坐标全变：rAF 后重扫描注释
		//（foliate setStyles 的重排可能在下一帧完成，同步读 rect 会拿到旧布局）
		this.wordwise.scheduleRescan();
	}

	/** 上次写入渲染器的外侧留白三元组：值未变则不重复 render（滑块 input 很密） */
	private outerGapApplied: { gap: string; maxInline: string; columns: number } | null = null;

	/**
	 * 应用「外侧留白」（0–7%，默认 7 = 现状）。取值映射见 src/outer-gap.ts。
	 *
	 * 默认值 7 时两项属性输出与 foliate 原生默认严格一致 → 老用户升级后逐像素不变。
	 */
	applyOuterGap(renderer?: { setAttribute(n: string, v: string): void; render?(): void }): void {
		const r = renderer ?? (this.foliateView?.renderer as unknown as typeof renderer);
		if (!r?.setAttribute) return;
		const s = this.plugin.settings;
		const { gap, maxInline, columns } = outerGapAttrs(s.outerGap, {
			flow: s.flow,
			columns: s.columns,
		});

		// 先写属性再判断是否重复：setAttribute 写入相同值不触发回调，代价可忽略；
		// 但渲染器元素可能是重建的（重开书）→ 元素上没有旧属性，必须每次都写。
		r.setAttribute('gap', gap);
		r.setAttribute('max-inline-size', maxInline);

		const prev = this.outerGapApplied;
		if (prev && prev.gap === gap && prev.maxInline === maxInline && prev.columns === columns) return;
		this.outerGapApplied = { gap, maxInline, columns };

		// `gap` 的 attributeChangedCallback 分支只写自定义属性、不触发重排
		// （只有 flow / max-inline-size 会），滚动模式下 html padding 靠 render 才刷新。
		// max-inline-size 分支内部已 render 一次，这里再调一次是幂等的。
		r.render?.();
	}

	/**
	 * 古籍注码图标修复（外科版）。
	 *
	 * 背景：Obsidian 桌面端 CSP 的 style-src 不含 blob:，foliate 把书内
	 * <link rel=stylesheet> 改写为 blob: URL 后整体被拦——duokan 系古籍的
	 * 注码 / 生僻字 / 行内公式是行内 PNG，尺寸全靠书内 CSS（如
	 * `.cn_rarefont { height: 1em }`）钉住，拦截后按图片原始像素渲染，
	 * 一个图标盖半页。
	 *
	 * 整表内联不可行（已实测回滚）：书内的字体 / 缩进类规则会以类选择器
	 * 压过用户排版（书内字体覆盖正文）。故这里只「抢救」图片尺寸
	 * 规则：提取声明了 width/height/max/min 维度或 vertical-align、且选择器
	 * 命中元素全部为替换型媒体元素（img/svg/video/embed/object）的规则
	 * 内联，其余书内样式维持被拦现状，用户排版基线逐像素不变。
	 */
	private async inlineBookImageSizeCss(doc: Document): Promise<void> {
		try {
			if (doc.querySelector('style[data-fleur-book-img]')) return; // 幂等
			const links = Array.from(doc.querySelectorAll('link[rel~="stylesheet"][href]'));
			if (!links.length) return;
			const texts = await Promise.all(links.map(async (link) => {
				const href = link.getAttribute('href') || '';
				if (!href.startsWith('blob:')) return null; // 外链样式不碰
				try {
					const res = await fetch(href);
					return res.ok ? await res.text() : null;
				} catch {
					return null; // 取不到就维持现状（图标表现与修复前一致）
				}
			}));
			const snippets = texts
				.filter((t): t is string => !!t)
				.map((t) => this.extractImageSizeRules(t, doc))
				.filter((t) => t.trim());
			if (!snippets.length) return;
			const style = doc.createElement('style');
			style.setAttribute('data-fleur-book-img', '');
			style.textContent = snippets.join('\n');
			doc.head.appendChild(style);
			// 图片尺寸变化影响分页：重算页数（expand 内有空文档守卫，幂等）
			(this.foliateView?.renderer as any)?.expand?.();
		} catch {
			// 任何异常都静默降级为「不修复」，绝不影响阅读主流程
		}
	}

	/**
	 * 从书内 CSS 文本提取「图片尺寸类规则」。
	 * 只认声明了 width/height/max/min 维度或 vertical-align 的规则，并要求选择器
	 * 命中的元素全部为替换型媒体元素（用 querySelectorAll 实测，不靠选择器
	 * 文本猜——duokan 用的正是 .cn_rarefont 这种不含 img 字样的类名）。
	 * 支持 @media / @supports 内层规则（忽略条件本身，尺寸规则下基本等价）。
	 */
	private extractImageSizeRules(cssText: string, doc: Document): string {
		const DIM_PROP = /^\s*(?:max-|min-)?(?:width|height)\s*:|^\s*vertical-align\s*:/;
		// 只保留尺寸/对齐声明本身：同规则块里的其它声明（background:url(...)、position 等）
		// 可能触发外链请求或改变布局，一律不带走
		const safeDecls = (body: string): string[] => body
			.split(';')
			.map((d) => d.trim())
			.filter((d) => d.length > 0 && d.length <= 120 && DIM_PROP.test(d)
				&& !/url\s*\(|expression\s*\(|@import|javascript:|[<>{}]/i.test(d));
		const hasDim = (body: string) => safeDecls(body).length > 0;
		const isMediaOnlySelector = (sel: string): boolean => {
			try {
				const els = doc.querySelectorAll(sel);
				if (!els.length) return false;
				const win = doc.defaultView;
				if (!win) return false;
				return Array.from(els).every((el) =>
					el instanceof win.HTMLImageElement
					|| el instanceof win.SVGSVGElement
					|| el instanceof win.HTMLVideoElement
					|| el instanceof win.HTMLEmbedElement
					|| el instanceof win.HTMLObjectElement);
			} catch {
				return false; // 非法选择器一律不收
			}
		};

		const walk = (css: string, out: string[]): void => {
			const src = css.replace(/\/\*[\s\S]*?\*\//g, ''); // 去注释
			let i = 0;
			while (i < src.length) {
				const at = src.indexOf('{', i);
				if (at < 0) break;
				const prelude = src.slice(i, at).trim();
				let depth = 1;
				let j = at + 1;
				while (j < src.length && depth > 0) {
					const ch = src[j];
					if (ch === '{') depth++;
					else if (ch === '}') depth--;
					j++;
				}
				const block = src.slice(at + 1, depth === 0 ? j - 1 : j);
				if (/^@(media|supports)\b/.test(prelude)) {
					walk(block, out); // 递归取内层规则
				} else if (prelude.startsWith('@')) {
					// @font-face / @keyframes 等：与图片尺寸无关，跳过
				} else if (prelude && hasDim(block) && isMediaOnlySelector(prelude)) {
					out.push(`${prelude}{${safeDecls(block).join(';')}}`);
				}
				i = depth === 0 ? j : src.length;
			}
		};
		const out: string[] = [];
		walk(cssText, out);
		return out.join('\n');
	}

	/** 微信读书 / Apple Books 风格排版 CSS（fontSize 为根字号，其余全 em 缩放） */
	private buildTypographyCss(): string {
		const s = this.plugin.settings;
		const fontSize = s.fontSize;
		const t = READER_THEMES[s.theme] ?? READER_THEMES.light;
		const dark = s.theme === 'dark';
		// 自定义背景图：theme = custom 且激活槽非空时铺图。图片挂 html::before
		//（position: fixed 负 z-index 覆层）而非 body background-image——
		// 滚动模式下 body 高度是整章内容高度，cover 会把图纵向拉长数倍屏高；
		// fixed 覆层始终贴合 iframe 视口，翻页/滚动时背景不动（微信读书式）。
		// 层级要点：html 设了背景色后 body 背景不再传播到画布，若 body 仍保留
		// 背景色会盖住负 z 的 ::before（负 z 画在块背景之下），故 body 置透明，
		// 底色兜底挪到 html。
		// 尺寸用自然大小（background-size: auto）1:1 渲染：纸张颗粒按原始像素
		// 呈现才像纸，cover 会把照片放大到视口、颗粒失真「不像纸」；不足处
		// 由 repeat 平铺补齐（纹理类图片可平铺，接缝在细颗粒下不明显）。
		const customBgUri = s.theme === 'custom' ? this.getCustomBg() : '';
		const isCustomBg = !!customBgUri;
		const bodyBgDecl = isCustomBg ? 'background: transparent !important;' : `background: ${t.bg} !important;`;
		const customBgCss = isCustomBg
			? `
			html {
				background: ${t.bg} !important;
			}
			html::before {
				content: '';
				position: fixed;
				inset: 0;
				z-index: -1;
				pointer-events: none;
				background-image: url("${customBgUri}");
				background-size: auto;
				background-repeat: repeat;
			}
`
			: '';
		const rawBodyFont = s.fontFamily || this.resolveDefaultFont();
		const bodyFont = sanitizeCssFontStack(rawBodyFont);
		// 跟随 Obsidian 时须把宿主 @font-face 一并注入，iframe 内才有字体本体可用
		let fontFaces = s.fontFamily ? '' : this.collectFontFaceCss(rawBodyFont);
		// 在线字体库字体：iframe 是 srcdoc（opaque origin），app:// URL 不可靠，
		// 沿用 base64 data URI 管线注入 @font-face（见 font-library.ts）。
		// 首次未命中缓存时后台加载、就绪后重排（期间先按栈回退段渲染）。
		const catalogFont = s.fontFamily ? matchCatalogFont(s.fontFamily) : null;
		if (catalogFont) {
			const cached = this.plugin.fontLibrary.getCachedFaceCss(catalogFont);
			if (cached) {
				fontFaces = cached;
			} else {
				void this.plugin.fontLibrary.loadFaceCss(catalogFont).then((css) => {
					if (css) this.applyReaderStyles();
				});
			}
		}
		// 合成字重：多数中文字体（含大量 EPUB 内嵌字体）只提供「常规 / 粗」两个字面，
		// 单靠 font-weight 时 300 与 500 都回退到 400，档位看不出差别。
		// 这里叠加 -webkit-text-stroke 做笔画增减：细档用背景色侵蚀笔画变细，
		// 中/粗档用文字色描边加粗（实测 Chromium 下墨色随档位单调递增）。
		const w = s.fontWeight;
		const synthStroke = w < 400
			? `-webkit-text-stroke: 0.0075em ${t.bg};`
			: w === 500
				? `-webkit-text-stroke: 0.018em ${t.text};`
				: w > 500
					? `-webkit-text-stroke: 0.012em ${t.text};`
					: '';
		// WordWise 行距保障（Kindle 同款行为）：注释要画进行间，行距太紧必然压字。
		// 开启时行距不低于 2.05（约需 2×half-leading ≥ 0.95×注释字号 + 余量），
		// 关闭时严格还原用户行距。仅样式重排，不触碰 CFI 与分页数学。
		// 注意：body 上的行距会被 EPUB 自带 CSS（p 级规则）覆盖，所以开启时
		// 还要对段落级元素用 !important 钉住下限——注释画在段落行间，只管段落。
		const lh = s.wordwiseEnabled === true ? Math.max(s.lineHeight, 2.05) : s.lineHeight;
		const wwParaRule = s.wordwiseEnabled === true
			? `p, li, dd { line-height: ${lh} !important; }`
			: '';
		// 字间距 / 单词间距：仍挂在 body 上（与改造前的锚点一致，避免 EPUB 自带
		// body font-size 时 em 解析基准漂移）；h1 用 calc 保持「标题比正文更疏」并跟随滑块。
		const sp = spacingCss(s.letterSpacing, s.wordSpacing);
		return `
			${fontFaces}
			${wwParaRule}
			${customBgCss}
			/* text-size-adjust:100% —— iOS WebKit 的文字自动膨胀（font boosting）只作用于
			   部分布局形态：滚动模式整幅宽栏会被放大、翻页模式窄栏不会被放大，
			   表现为两种阅读模式字号不一致。锁死 100% 后两模式严格同字号。 */
			html { font-size: ${fontSize}px; -webkit-text-size-adjust: 100%; text-size-adjust: 100%; -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; --overlayer-highlight-opacity: .32; --overlayer-highlight-blend-mode: ${dark ? 'screen' : 'multiply'}; }
			body {
				font-family: ${bodyFont};
				font-weight: ${w};
				${synthStroke}
				line-height: ${lh};
				${sp.body}
				color: ${t.text};
				${bodyBgDecl}
				text-align: justify;
				word-break: break-word;
			}
			/* 正文段落：首行缩进两字（可切换顶格）+ 可调段距（微信读书中文排版惯例） */
			p { margin: 0 0 ${s.paraSpacing}em; text-indent: ${s.paraIndent === false ? '0' : '2em'}; }
			/* 标题层级：章节题醒目，小节题收敛 */
			h1, h2, h3, h4, h5, h6 {
				font-weight: ${w >= 700 ? 900 : 700};
				line-height: 1.45;
				text-align: left;
				color: ${t.text};
			}
			h1 { font-size: 1.55em; margin: 2.4em 0 1.4em; ${sp.h1} }
			h2 { font-size: 1.3em; margin: 2em 0 1.1em; }
			h3 { font-size: 1.12em; margin: 1.7em 0 .9em; }
			h4, h5, h6 { font-size: 1em; margin: 1.5em 0 .8em; }
			/* 章首分隔区（微信读书式）：章节标题上方留出呼吸感，
			   跨章滚动时章节点在视野中有可感知的驻留时长 */
			body > :first-child { margin-top: 2.6em !important; }
			/* 引用：Apple Books 式左线 */
			blockquote {
				margin: 1.2em 0;
				padding: .1em 0 .1em 1em;
				border-left: 3px solid ${t.border};
				color: ${t.muted};
			}
			blockquote p { text-indent: 0; }
			/* 列表 */
			ul, ol { margin: 0 0 1em; padding-left: 1.6em; }
			li { margin: .3em 0; }
			li p { text-indent: 0; margin: 0 0 .3em; }
			/* 图片与表格 */
			img, svg, video { max-width: 100%; height: auto; }
			table {
				border-collapse: collapse;
				margin: 1.2em auto;
				font-size: .92em;
				line-height: 1.6;
			}
			th, td { padding: .4em .8em; border: 1px solid ${t.border}; }
			/* 分隔线：居中短线（微信读书式） */
			hr {
				border: none;
				border-top: 1px solid ${t.border};
				width: 42%;
				margin: 2.2em auto;
			}
			/* 链接与强调 */
			a { color: ${t.link}; text-decoration: none; }
			/* 段落对照翻译：原文段落尾部嵌入的译文块（微信读书式），
			   追加于段落内部末尾，不影响既有 CFI 锚定；
			   排版与正文保持一致（不加边杠 / 不缩进 / 不淡化） */
			.fleur-translation {
				display: block;
				margin: 0;
			}
			/* 文言→白话的译文：灰显「退后半步」（字号不变，不打断版式节奏） */
			.fleur-translation-classical {
				color: ${t.muted};
			}
			em, i { font-style: italic; }
			strong, b { font-weight: 700; }
			/* 代码 */
			code, pre, kbd, samp {
				font-family: "SF Mono", Menlo, Consolas, monospace;
				font-size: .88em;
			}
			pre {
				margin: 1.1em 0;
				padding: .8em 1em;
				background: ${t.codeBg};
				border-radius: 6px;
				overflow-x: auto;
				line-height: 1.6;
			}
			pre code { background: transparent; padding: 0; }
			code { background: ${t.codeBg}; padding: .1em .35em; border-radius: 4px; }
			/* 角注 */
			sup, sub { line-height: 0; }
			/* 链接/按钮等交互元素不做首行缩进 */
			a, button { text-indent: 0; }
			::selection { background: ${t.selection}; }
		`;
	}

	/** 给章节文档绑定 iframe 内交互：点按翻页 + 滚轮翻页 + 键盘翻页 */
	/** 移动端 touchend 已路由点按后，抑制紧随其后的原生合成 click（防止翻页/呼出 chrome 重复触发） */
	private mobileTapSuppressClickUntil = 0;

	private bindDocEvents(doc: Document): void {
		// 桌面全屏自动隐藏顶栏：正文在 iframe 内，指针事件不冒泡到宿主，
		// 进入正文即说明离开了顶栏（只在顶栏当前可见时才启动收起计时）。
		doc.addEventListener('mousemove', () => this.noteReaderPointerMoved(), { passive: true });
		// 点击书内区域 → 收起外观面板（iframe 内的点击不会冒泡到主文档，
		// 主文档上的外点关闭监听收不到，必须在这里补一层）
		doc.addEventListener('mousedown', () => {
			if (this.appearPanel) this.closeAppearancePanel();
		}, true);
		doc.addEventListener('click', (e: MouseEvent) => {
			// 移动端点按路由：中央呼出 chrome、左右分区翻页（滚动模式点按即呼出）
			if (this.chrome) {
				// touchend 已完成路由的轻点：跳过其后的可信合成 click（合成链接 click 有 isTrusted=false，不受影响）
				if (e.isTrusted && Date.now() < this.mobileTapSuppressClickUntil) {
					this.mobileTapSuppressClickUntil = 0;
					return;
				}
				// 兜底：未经 touchstart 路径的点击（手写笔/鼠标等）同样先收起排表面板
				if (this.appearPanel) {
					this.closeAppearancePanel();
					return;
				}
				this.handleMobileTap(doc, e.target, e.clientX, e.clientY);
				return;
			}
			// 点击命中已有标注 → 交给 foliate 的 show-annotation 弹批注卡片，不翻页
			const entry = (this.foliateView?.renderer?.getContents?.() ?? []).find((c: any) => c.doc === doc);
			if (entry?.overlayer) {
				const [hit] = entry.overlayer.hitTest({ x: e.clientX, y: e.clientY });
				if (hit) return;
			}
			// 听书中点按当前句（灰底高亮）→ 暂停；暂停中再点 → 续播（与移动端对齐）
			if (this.tts?.isActive() && (e.target as HTMLElement).closest?.('.fleur-epub-tts-hl')) {
				this.tts.toggle();
				return;
			}
			// 点击空白处收起浮层
			this.hideSelectionToolbar();
			// 桌面端「脚注弹卡」开启时，同一点击会先经 foliate 的 link 接管**同步**弹出
			// 脚注卡（foliate 的章节 click 监听器先于本监听器注册），随后轮到本监听器——
			// 若无条件 hideAnnPopup 会把刚弹的卡当场拆掉，表现为「点注解没反应」
			// （preventDefault 已拦下默认跳转，连跳转也没有）。判定用「点击落在书内
			// 链接上 + 弹窗刚弹出（<100ms）」，与上方 overlayer hitTest 守卫同语义；
			// 移动端 chrome 路由在本方法前段已提前 return，不经过此处。
			const tapOnLink = (e.target as HTMLElement).closest?.('a[href]');
			if (!(tapOnLink && this.annPopup && Date.now() - this.annPopupShownAt < 100)) {
				this.hideAnnPopup();
			}
			if (this.plugin.settings.flow !== 'paginated') return;
			const target = e.target as HTMLElement;
			// 交互元素放行：链接 / 按钮 / 可点击元素
			if (target.closest('a, button, [role="button"], input, textarea, select, video, audio')) return;
			// 有选段时不翻页（避免破坏用户复制意图）
			const sel = doc.getSelection();
			if (sel && !sel.isCollapsed) return;
			const rel = this.tapRelX(doc, e.clientX);
			if (rel > 1 - ZONE_RATIO) void this.foliateView?.next();
			else if (rel < ZONE_RATIO) void this.foliateView?.prev();
		});

		// 翻页模式：滚轮 / 触摸板横滑 → 翻页（微信读书行为）
		// 滚动模式：到章末继续向下滚 → 自动接力下一章；章首向上滚 → 上一章末尾
		//（foliate-js 每次只加载一个章节，无法真·全书连续滚动，用接力模拟连续体验；
		//  接力加载窗口内的滚轮位移会被累积，新章节上屏后一次性补滚，消除「卡住」死区）
		// 同一处理器同时服务 iframe 文档（bindDocEvents）与宿主容器（短章节空白区）。
		doc.addEventListener('wheel', (e: WheelEvent) => this.onReaderWheel(e), { passive: false });

		doc.addEventListener('keydown', (e: KeyboardEvent) => this.handleKey(e));

		// 移动端轻点路由：
		// 1) iOS 链接可靠性：touch 过程中轻微位移即被 WebKit 判为滚动、click 被取消——
		//    touchend 识别轻点（单指、短时长、位移 <10px）且落在链接上时，改派发合成 click。
		// 2) 翻页/呼出 chrome：不等 Android WebView 合成 click（有延迟，且 foliate 触屏
		//    touchmove 的 preventDefault 会吞掉带抖动的手指点按 click），touchend 直接路由，
		//    并抑制随后的可信 click，做到抬手即翻页。
		if (isMobileUI(this.plugin)) {
			let tap = { x: 0, y: 0, t: 0, id: -1, hadPanel: false };
			doc.addEventListener('touchstart', (e: TouchEvent) => {
				const t = e.changedTouches[0];
				if (!t) return;
				// 点了书页（正文）：先收起打开的字体/排版菜单。触屏下点按已被 touchend 接管并
				// preventDefault，不会再有 iframe 内 mousedown 去触发外点关闭，必须在这里显式收。
				// 这一下只负责收起菜单，松手不再翻页/呼出 chrome（hadPanel 消费本次点按）。
				const hadPanel = this.appearPanel !== null;
				if (hadPanel) this.closeAppearancePanel();
				tap = { x: t.clientX, y: t.clientY, t: e.timeStamp, id: t.identifier, hadPanel };
			}, { passive: true });
			doc.addEventListener('touchend', (e: TouchEvent) => {
				const t = e.changedTouches[0];
				if (!t || t.identifier !== tap.id) return;
				const dx = t.clientX - tap.x, dy = t.clientY - tap.y;
				const dt = e.timeStamp - tap.t;
				// 多指未抬完 / 拖拽 / 长按 → 交回原生行为（选择、系统预览等）
				if (e.touches.length > 0 || dt > 500 || dx * dx + dy * dy > 100) return;
				if (tap.hadPanel) {
					// 本次轻点只用于关闭菜单：阻止后续 click，也不翻页
					e.preventDefault();
					this.mobileTapSuppressClickUntil = Date.now() + 600;
					return;
				}
				const target = e.target as HTMLElement | null;
				const a = target?.closest?.('a[href]') as HTMLAnchorElement | null;
				if (a) {
					e.preventDefault();
					a.dispatchEvent(new MouseEvent('click', {
						bubbles: true, cancelable: true,
						clientX: t.clientX, clientY: t.clientY,
						view: doc.defaultView ?? undefined,
					}));
					return;
				}
				if (!this.chrome) return;
				const handled = this.handleMobileTap(doc, target, t.clientX, t.clientY);
				if (handled) {
					// 已处理：阻止默认行为并忽略紧随其后的合成 click
					e.preventDefault();
					this.mobileTapSuppressClickUntil = Date.now() + 600;
				}
			}, { passive: false });
		}

		// 选段结束 → 弹出选择工具条（mouseup 后选区才稳定）
		// 移动分支改走 selectionchange：触摸选段没有 mouseup 语义，靠「选区 300ms 不再变化」判定稳定
		if (!isMobileUI(this.plugin)) {
			doc.addEventListener('mouseup', (e: MouseEvent) => {
				this.lastMouseHost = this.toHostCoords(doc, e.clientX, e.clientY);
				window.setTimeout(() => {
					const sel = doc.getSelection();
					if (sel && !sel.isCollapsed && sel.rangeCount > 0) this.showSelectionToolbar(doc);
				}, 10);
			});
		} else {
			doc.addEventListener('selectionchange', () => {
				if (this.selChangeTimer) window.clearTimeout(this.selChangeTimer);
				this.selChangeTimer = window.setTimeout(() => {
					this.selChangeTimer = null;
					// 章节已切换 / 文档已脱离 → 丢弃（旧 doc 的选区不再有意义）
					if (!doc.isConnected) return;
					const sel = doc.getSelection();
					if (sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.toString().trim()) {
						this.showSelectionToolbar(doc, [], true);
					} else if (
						this.selToolbar && this.currentSelDoc === doc
						// 宽限期：刚弹出（<350ms）就到的 collapse 视为选段收尾竞态，忽略
						&& Date.now() - this.selBarShownAt > 350
					) {
						// 选区消失（点击空白收起手柄）→ 收起工具条
						this.hideSelectionToolbar();
					}
				}, 300);
			});
		}

		// 右键：有选段 → 工具条（命中标注则附加擦除项）；无选段命中标注 → 弹「清除」菜单（不直接擦除）；否则走浏览器默认菜单
		doc.addEventListener('contextmenu', (e: MouseEvent) => {
			const host = this.toHostCoords(doc, e.clientX, e.clientY);
			this.lastMouseHost = host;
			const entry = (this.foliateView?.renderer?.getContents?.() ?? []).find((c: any) => c.doc === doc);
			const [hitValue] = entry?.overlayer ? entry.overlayer.hitTest({ x: e.clientX, y: e.clientY }) : [];
			const hitAnn = hitValue ? this.findLiveAnnotation((x) => x.cfi === hitValue) : undefined;
			const sel = doc.getSelection();
			if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
				e.preventDefault();
				this.showSelectionToolbar(doc, hitAnn ? [hitAnn] : []);
				return;
			}
			if (hitAnn) {
				// 右键命中标注 → 弹出「清除标注」菜单（对齐 fleur-pdf：给出明确选项，不直接擦除）
				e.preventDefault();
				this.showClearAnnotationMenu(host.x, host.y, [hitAnn]);
			}
		});

		// 移动端滚动模式：内容滚动即收起 chrome（微信读书行为；sheet 打开时不收）
		if (this.chrome) {
			doc.addEventListener('scroll', () => this.chrome?.onContentScroll(), { passive: true });
		}
	}

	/**
	 * 点击位置在可视窗内的相对横向比例（0~1）。
	 * 翻页模式下 foliate 直接平移 iframe（容器 scrollLeft 恒 0），点击的 clientX 是
	 * 内容坐标，须换算回可视窗口内的相对位置：用 iframe 元素（同源可取 frameElement）
	 * 在宿主中的盒子反推可视区间。桌面点按翻页与移动端分区点按共用。
	 */
	private tapRelX(doc: Document, clientX: number): number {
		let rel = 0.5;
		const fe = doc.defaultView?.frameElement as HTMLElement | null;
		const hostBox = this.readerEl.getBoundingClientRect();
		const feBox = fe?.getBoundingClientRect();
		if (feBox && feBox.width > 0) {
			const visStart = Math.max(0, hostBox.left - feBox.left);
			const visEnd = Math.min(feBox.width, hostBox.right - feBox.left);
			if (visEnd > visStart) rel = (clientX - visStart) / (visEnd - visStart);
		} else {
			// 兜底：renderer 记账坐标（start = 可视窗末的内容坐标、size = 可视宽）
			const r = this.foliateView?.renderer;
			const size = typeof r?.size === 'number' ? r.size : 0;
			const start = typeof r?.start === 'number' ? r.start : 0;
			if (size > 0) rel = (clientX - start) / size + 1;
		}
		return rel;
	}

	/**
	 * 移动端点按路由（与桌面 click 处理互斥，chrome 存在即移动分支）：
	 * 命中标注 → 放行给 foliate；中央 24% 呼出/收起 chrome；左右 38% 翻页；
	 * 滚动模式点按任意空白处即呼出。翻页后 chrome 自动收起（微信读书行为）。
	 */
	private handleMobileTap(
		doc: Document,
		targetArg: EventTarget | null,
		clientX: number,
		clientY: number,
	): boolean {
		const entry = (this.foliateView?.renderer?.getContents?.() ?? []).find((c: any) => c.doc === doc);
		if (entry?.overlayer) {
			const [hit] = entry.overlayer.hitTest({ x: clientX, y: clientY });
			// 命中已有标注 → foliate 自己派发 show-annotation，不干预（交回 click 链路）
			if (hit) return false;
		}
		const target = targetArg as HTMLElement | null;
		// 交互元素放行：链接 / 按钮 / 可点击元素
		if (target?.closest?.('a, button, [role="button"], input, textarea, select, video, audio')) return false;
		// 朗读中点按当前句（灰底高亮）→ 暂停；暂停中再点 → 续播（微信读书式）
		if (this.tts?.isActive() && target?.closest?.('.fleur-epub-tts-hl')) {
			this.tts.toggle();
			return true;
		}
		// 有选段时不干预、也不拆浮层：选段结束时浏览器会补发 click，若该 click 晚于
		// 工具条弹出到达（触摸端 click 延迟尤其明显），「先拆再查选区」就会弹出即收。
		// 顺序必须是：先查选区 → 后收浮层。
		const sel = doc.getSelection();
		if (sel && !sel.isCollapsed) return false;
		this.hideSelectionToolbar();
		this.hideAnnPopup();
		const chrome = this.chrome;
		if (!chrome) return false;
		if (this.plugin.settings.flow !== 'paginated') {
			chrome.toggle();
			return true;
		}
		const rel = this.tapRelX(doc, clientX);
		if (rel > 1 - ZONE_RATIO || rel < ZONE_RATIO) {
			chrome.hide();
			// 翻页 = 阅读位置变了，停止朗读避免与画面脱节（未在朗读时不触碰 TTS，省掉每次翻页的取消/广播开销）
			if (this.tts?.isActive()) {
				this.tts.stop();
				this.ttsBtn?.removeClass('is-active');
			}
			if (rel > 1 - ZONE_RATIO) void this.foliateView?.next();
			else void this.foliateView?.prev();
			return true;
		}
		chrome.toggle();
		return true;
	}

	/** 滚轮手势 → 翻页：小位移累积、过阈值触发、触发后冷却（防触摸板惯性连翻） */
	private wheelAcc = 0;
	private wheelLastAt = 0;
	private wheelCoolUntil = 0;
	/** 滚动模式：上次 wheel 事件时间戳，用于识别「新手势」（松手后再滚） */
	private scrolledWheelAt = 0;
	/** 章缘累计滚轮量：仅在已停到章顶/章底之后开始累计，离开章缘即清零 */
	private edgeAcc: number | null = null;
	/** 跨章冷却：防止短章节落位前被二次触发、连翻两章 */
	private chainCoolUntil = 0;
	/** 脚注解析文档缓存（按章节序号）：跨章脚注免整章重解析（iPhone 上整章解析可达秒级） */
	private fnDocCache = new Map<number, Promise<Document | null>>();

	/** 滚轮处理总入口（iframe 文档与宿主容器共用，见 onOpen / bindDocEvents） */
	private onReaderWheel(e: WheelEvent): void {
		if (this.plugin.settings.flow === 'paginated') {
			e.preventDefault();
			this.handleWheelGesture(e.deltaY >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX);
			return;
		}
		const r = this.foliateView?.renderer;
		if (!r || typeof r.viewSize !== 'number' || typeof r.end !== 'number') return;
		// 章缘（顶/底）同方向滚轮一律 preventDefault：防 macOS 橡皮筋回弹、防惯性直接穿章。
		// 跨章判定 = 新手势（松手停顿 > GAP 后再滚，立即翻章）
		//          或 章缘继续推过 EDGE_ACC（~1/3 屏，不停车也能翻，避免「卡住不动」）。
		// 触控板惯性阶段事件间隔 < 50ms，且从章缘刚停住时累计从零开始，
		// 因此既不会一推就穿章，也不会永远停在章节点。
		const now = e.timeStamp;
		const isNewGesture = now - this.scrolledWheelAt > SCROLL_GESTURE_GAP;
		this.scrolledWheelAt = now;
		const atBottom = r.viewSize - r.end <= 2;
		const atTop = r.start <= 2;
		if (atBottom && e.deltaY > 0) {
			e.preventDefault();
			this.edgeAcc = (this.edgeAcc ?? 0) + e.deltaY;
			if (isNewGesture || (this.edgeAcc >= EDGE_CHAIN_ACC && now > this.chainCoolUntil)) {
				this.edgeAcc = null;
				this.chainCoolUntil = now + CHAIN_COOL;
				void this.foliateView?.next();
			}
		} else if (atTop && e.deltaY < 0) {
			e.preventDefault();
			this.edgeAcc = (this.edgeAcc ?? 0) - e.deltaY;
			if (isNewGesture || (this.edgeAcc >= EDGE_CHAIN_ACC && now > this.chainCoolUntil)) {
				this.edgeAcc = null;
				this.chainCoolUntil = now + CHAIN_COOL;
				void this.foliateView?.prev();
			}
		} else {
			// 已离开章缘或反方向：清零累计
			this.edgeAcc = null;
		}
	}

	private handleWheelGesture(delta: number): void {
		const now = Date.now();
		if (now < this.wheelCoolUntil) return;
		if (now - this.wheelLastAt > 300) this.wheelAcc = 0;
		this.wheelLastAt = now;
		this.wheelAcc += delta;
		if (Math.abs(this.wheelAcc) < 80) return;
		const forward = this.wheelAcc > 0;
		this.wheelAcc = 0;
		this.wheelCoolUntil = now + 650;
		if (forward) void this.foliateView?.next();
		else void this.foliateView?.prev();
	}

	/** 键盘翻页（宿主与 iframe 共用） */
	private handleKey(e: KeyboardEvent): void {
		if (this.plugin.settings.flow !== 'paginated') return;
		switch (e.key) {
			case 'ArrowRight':
			case 'PageDown':
			case ' ':
				e.preventDefault();
				void this.foliateView?.next();
				break;
			case 'ArrowLeft':
			case 'PageUp':
				e.preventDefault();
				void this.foliateView?.prev();
				break;
		}
	}

	// ════════ 标注引擎（M2）：选段 → CFI → overlayer 绘制 → 书数据持久化 ════════

	/** iframe 内视口坐标 → 宿主视口坐标（同源 frameElement 平移；翻页模式下 iframe 被横移时依然成立） */
	private toHostCoords(doc: Document, x: number, y: number): { x: number; y: number } {
		const fe = doc.defaultView?.frameElement as HTMLElement | null;
		if (!fe) return { x, y };
		const r = fe.getBoundingClientRect();
		return { x: r.left + x, y: r.top + y };
	}

	/** 落盘。默认只写批注域（主文件）——这个函数由 4 处标注增删改调用；
	 *  译文缓存落盘复用同一入口，但显式传 'translations'（只写体积最大的那个域，
	 *  不再顺手重写批注文件）。关书/切书的全量 flush 走 bookStore.save 的默认 'all'。
	 *
	 *  第二期：合并写可能把「别处同步进来的批注」吸收进来，落盘后要把它们增量挂到
	 *  正文（不重绘，避免闪烁）并通知书架刷新计数。 */
	private saveBookData(scope: SaveScope = 'annotations'): void {
		if (!this.bookData) return;
		const data = this.bookData;
		void this.plugin.bookStore
			.save(data, scope)
			.then((r) => this.onSaveOutcome(data, r))
			.catch((e) => console.warn('[FleurEPUB] 保存批注失败', e));
	}

	/** 处理落盘结果：吸收到外来批注 → 增量挂载 + 通知；遇到损坏文件 → 明确告知用户。 */
	private onSaveOutcome(data: BookData, r: SaveOutcome): void {
		// 书已切走/已关闭 → 本次结果与当前画面无关，不再动 UI
		if (this.bookData !== data) return;

		if (r.absorbed.length) {
			const view = this.foliateView;
			if (view) {
				// addAnnotation 同 key 重绘即替换，只挂新增的那几条即可，不重绘已有标注
				for (const a of r.absorbed) void view.addAnnotation({ value: a.cfi, ...a }).catch(() => {});
			}
			this.plugin.notifyAnnotationsChanged();
		}

		if (r.corruptBackup) this.notifyCorrupt(r);
	}

	/** 损坏保护的提示：落盘被放弃时必须让用户知道，否则表现成「批注存不上」且毫无线索。 */
	private notifyCorrupt(r: SaveOutcome): void {
		if (!r?.corruptBackup) return;
		new Notice(
			`数据文件损坏，已备份为 ${r.corruptBackup.split('/').pop()}，本次未覆盖原文件`,
			8000,
		);
	}

	/** 在当前选段上创建标注（选段 doc 由工具条记录，避免弹层期间选区漂移） */
	private async createAnnotation(kind: AnnotationKind, color: string): Promise<EpubAnnotation | null> {
		const seed = this.captureSelectionAnchor();
		if (!seed) return null;
		// 不再弹「已高亮/已划线」提示：标注结果就在眼前，toast 只会打断阅读
		return this.createAnnotationAt(seed.cfi, seed.text, kind, color);
	}

	/** 当前章节在 OPF 里的 href（book.sections[index].id），用于判断书内链接是否同文档 */
	private sectionHrefForIndex(index: number | undefined): string | undefined {
		if (typeof index !== 'number') return undefined;
		const sec = this.foliateView?.book?.sections?.[index];
		return typeof sec?.id === 'string' ? sec.id : (typeof sec?.href === 'string' ? sec.href : undefined);
	}

	private sectionHrefForDoc(doc: Document | null | undefined): string | undefined {
		if (!doc) return undefined;
		const entry = (this.foliateView?.renderer?.getContents?.() ?? []).find((c: any) => c.doc === doc);
		return entry ? this.sectionHrefForIndex(entry.index) : undefined;
	}

	/** 展示用引文文本：按当前 range 动态剔除注码；无注码或失败时回退存储文本 */
	private annotationQuoteText(ann: EpubAnnotation, range?: Range | null): string {
		if (!range) return ann.text;
		try {
			const cleaned = cleanTextWithFootnoteRefs(range, this.sectionHrefForDoc(range.startContainer?.ownerDocument));
			return cleaned ?? ann.text;
		} catch {
			return ann.text;
		}
	}

	/** 章节离线文档（带缓存，供跨章脚注 / 旧批注引文清洗复用） */
	private getSectionDoc(index: number): Promise<Document | null> {
		let cached = this.fnDocCache.get(index);
		if (!cached) {
			cached = Promise.resolve(this.foliateView?.book?.sections?.[index]?.createDocument?.() ?? null).catch(() => null);
			if (this.fnDocCache.size >= 6) {
				const oldest = this.fnDocCache.keys().next().value;
				if (typeof oldest === 'number') this.fnDocCache.delete(oldest);
			}
			this.fnDocCache.set(index, cached);
		}
		return cached;
	}

	/** 解析 CFI → 章节 Range 与章节 href（优先 live doc，跨章走离线文档缓存） */
	private async resolveAnnotationRangeByCfi(cfi: string): Promise<{ range: Range; index: number; href?: string } | null> {
		const view = this.foliateView;
		if (!view?.resolveNavigation || !cfi) return null;
		const epoch = this.bookEpoch;
		try {
			const nav = await view.resolveNavigation(cfi);
			if (epoch !== this.bookEpoch) return null;
			const index = nav?.index;
			if (typeof index !== 'number' || typeof nav?.anchor !== 'function') return null;
			const live = (view.renderer?.getContents?.() ?? []).find((c: any) => c.index === index);
			let doc: Document | null = live?.doc ?? null;
			if (!doc) doc = await this.getSectionDoc(index);
			if (epoch !== this.bookEpoch || !doc) return null;
			const range = nav.anchor(doc);
			if (!range || typeof range.getClientRects !== 'function') return null;
			return { range, index, href: this.sectionHrefForIndex(index) };
		} catch {
			return null;
		}
	}

	/**
	 * 旧批注引文文本的展示 / 导出清洗：按 CFI 解析出 range，剔除其内脚注注码。
	 * 纯展示层行为：不写回 bookData，不改 CFI，不影响多端合并同步。
	 */
	async resolveAnnotationDisplayText(ann: EpubAnnotation): Promise<string> {
		if (!ann?.text) return ann?.text ?? '';
		const sig = `${ann.cfi}\u0000${ann.text}`;
		const cached = this.annQuoteCache.get(ann.id);
		if (cached && cached.sig === sig) return cached.text;
		const epoch = this.bookEpoch;
		let text = ann.text;
		try {
			const resolved = await this.resolveAnnotationRangeByCfi(ann.cfi);
			if (epoch !== this.bookEpoch) return ann.text;
			if (resolved) {
				const refs = collectFootnoteRefsInRange(resolved.range, resolved.href);
				if (refs.length) {
					const cleaned = getRangeTextWithout(resolved.range, refs).trim();
					if (cleaned) text = cleaned;
				}
			}
		} catch {
			/* 解析失败回退存储文本 */
		}
		if (epoch !== this.bookEpoch) return ann.text;
		if (this.annQuoteCache.size >= 200) this.annQuoteCache.clear();
		this.annQuoteCache.set(ann.id, { sig, text });
		return text;
	}

	/** 当前书的归属路径解析器（按书懒建；切书时在 resetBookScopedState 置空） */
	private getLocationResolver(): BookLocationResolver | null {
		const view = this.foliateView as { book?: LocationBookLike | null } | null;
		const book: LocationBookLike | null = view?.book ?? null;
		if (!view || !book) return null;
		if (this.locationResolver) return this.locationResolver;
		const epoch = this.bookEpoch;
		const metaTitle = typeof book.metadata?.title === 'string' ? book.metadata.title : '';
		this.locationResolver = new BookLocationResolver({
			book,
			bookTitle: metaTitle || this.bookData?.book?.title || '',
			getDoc: async (index: number) => {
				if (this.bookEpoch !== epoch || this.foliateView !== view) return null;
				const doc = await this.getSectionDoc(index);
				return this.bookEpoch === epoch && this.foliateView === view ? doc : null;
			},
		});
		return this.locationResolver;
	}

	/**
	 * 批注归属路径（子书/分卷 → 章节）：
	 * 优先用创建时存下的 tocPath；老批注按 CFI 动态解析并缓存；失败回退 chapterLabel。
	 * 纯展示/导出行为，不写回 bookData，不改 CFI，不影响多端合并同步。
	 */
	async resolveAnnotationLocation(
		ann: EpubAnnotation,
		opts: { scanPrior?: boolean } = {},
	): Promise<string[]> {
		if (!ann) return [];
		const stored = Array.isArray(ann.tocPath)
			? cleanLocationPath(ann.tocPath.filter((x): x is string => typeof x === 'string'))
			: [];
		if (stored.length) return stored;
		const scanPrior = opts.scanPrior !== false;
		const cacheKey = ann.id || ann.cfi;
		const cached = this.annLocationCache.get(cacheKey);
		if (cached && cached.sig === ann.cfi) return cached.path;
		const epoch = this.bookEpoch;
		let path: string[] = [];
		try {
			const resolved = await this.resolveAnnotationRangeByCfi(ann.cfi);
			if (epoch !== this.bookEpoch) return annotationLocationPath(ann);
			if (resolved) {
				const resolver = this.getLocationResolver();
				if (resolver) path = await resolver.resolve(resolved.index, resolved.range, scanPrior);
			}
		} catch {
			path = [];
		}
		if (epoch !== this.bookEpoch) return annotationLocationPath(ann);
		path = cleanLocationPath(path);
		if (!path.length) path = annotationLocationPath(ann);
		// 跳过快路径扫描的结果不缓存完整口径：导出/列表再按完整规则解析
		if (path.length && scanPrior) {
			if (this.annLocationCache.size >= 300) this.annLocationCache.clear();
			this.annLocationCache.set(cacheKey, { sig: ann.cfi, path });
		}
		return path;
	}

	/** 捕获当前选区的 CFI 锚点（打开 AI 面板前快照，供「写入批注」延迟落点） */
	private captureSelectionAnchor(): { cfi: string; text: string } | null {
		const doc = this.currentSelDoc;
		const sel = doc?.getSelection();
		if (!doc || !sel || sel.isCollapsed || sel.rangeCount === 0) return null;
		const range = sel.getRangeAt(0);
		const entry = (this.foliateView?.renderer?.getContents?.() ?? []).find((c: any) => c.doc === doc);
		if (!entry) return null;
		// 批注引文剔除选区内的脚注注码（结构化识别，不碰普通数字）；
		// 选区只包含注码时拒绝创建——否则会画出一个只盖住注码的高亮，重新挡住脚注卡点按
		const href = this.sectionHrefForIndex(entry.index);
		const refs = collectFootnoteRefsInRange(range, href);
		let text = sel.toString();
		if (refs.length) {
			let cleaned = '';
			try {
				cleaned = getRangeTextWithout(range, refs).trim();
			} catch { /* 清洗失败回退原文 */ }
			if (!cleaned) {
				new Notice('脚注注码不能单独标注', 2200);
				return null;
			}
			text = cleaned;
		}
		try {
			return { cfi: this.foliateView.getCFI(entry.index, range), text };
		} catch (err) {
			console.warn('[FleurEPUB] 生成 CFI 失败', err);
			new Notice('标注创建失败', 3000);
			return null;
		}
	}

	/** 在既有 CFI 锚点上创建标注（AI「写入批注」复用：选区可能在点击时已塌缩） */
	private async createAnnotationAt(cfi: string, text: string, kind: AnnotationKind, color: string,
		comment?: string): Promise<EpubAnnotation> {
		const now = Date.now();
		const ann: EpubAnnotation = {
			id: now.toString(36) + Math.random().toString(36).slice(2, 6),
			cfi,
			text,
			kind,
			color,
			createdAt: now,
			// 合并写按 updatedAt 取新；新建时等于 createdAt
			updatedAt: now,
		};
		if (comment) ann.comment = comment;
		this.bookData?.annotations.push(ann);
		try {
			// 绘制并取章节标题（addAnnotation 返回 { index, label }）
			const res = await this.foliateView.addAnnotation({ value: cfi, ...ann });
			if (res?.label) ann.chapterLabel = res.label;
		} catch (err) {
			console.warn('[FleurEPUB] 标注绘制失败', err);
		}
		try {
			// 快速解析归属路径（不跨章扫描，避免创建批注时解析大量章节文档阻塞落盘）；
			// 只有拿到多级路径（合集：子书 → 章节）才落库，单级留给导出/列表按 CFI 完整解析
			const location = await this.resolveAnnotationLocation(ann, { scanPrior: false });
			if (location.length >= 2) ann.tocPath = location;
		} catch {
			/* 归属解析失败不影响批注创建 */
		}
		this.saveBookData();
		this.plugin.notifyAnnotationsChanged();
		return ann;
	}

	/** AI 面板「写入批注」：把 AI 回答写为打开面板时捕获选段上的高亮批注 */
	private async saveAIAnnotation(comment: string): Promise<boolean> {
		const seed = this.aiAnnotSeed;
		if (!seed) {
			new Notice('写入失败：选区已失效，请重新选段', 2500);
			return false;
		}
		// 颜色跟随设置里的默认高亮色：与其他入口（✎ 批注、色点）写入的批注保持一致，
		// 不能再写死 yellow——否则 AI 写入的高亮会与全书的「有批注」颜色不一致
		await this.createAnnotationAt(seed.cfi, seed.text, 'highlight', this.plugin.settings.highlightColor || 'yellow', comment);
		new Notice('已写入批注', 1800);
		return true;
	}

	private async deleteAnnotation(ann: EpubAnnotation): Promise<void> {
		try {
			await this.foliateView?.deleteAnnotation({ value: ann.cfi });
		} catch { /* 忽略移除异常 */ }
		// 第二期：不再把元素移出数组，而是打墓碑。
		// 移出数组的话，另一端那条仍是「存活」的，同步过来合并取并集时会把它救回来
		//（表现出来的现象是「删了的批注自己又回来了」）。墓碑由合并路径按 30 天回收。
		const list = this.bookData?.annotations;
		const target = list?.find((x) => x.id === ann.id);
		if (target) {
			const now = Date.now();
			target.deletedAt = now;
			target.updatedAt = now;
		}
		this.saveBookData();
		this.plugin.notifyAnnotationsChanged();
		// 删除结果在正文里立刻可见，不再弹提示
	}

	// ── 选择工具条：高亮五色 / 划线 / 波浪线 / 复制 / AI ──

	private showSelectionToolbar(doc: Document, eraseTargets: EpubAnnotation[] = [], mobile = false): void {
		// 工具条形态一律以运行环境为准：Android 平板长按选段会合成 contextmenu（走下方桌面分支调用），
		// 不带 mobile 标记会建出桌面工具条（小图标 + 复制按钮），移动端加大样式也不会命中
		mobile = mobile || isMobileUI(this.plugin);
		const sel = doc.getSelection();
		if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
		const range0 = sel.getRangeAt(0);
		// 选区落在译文块上 → 不弹工具条：译文节点重开书后不存在，
		// 对其创建的 CFI 会失效（只允许对原文标注）
		const startEl = range0.startContainer instanceof Element
			? range0.startContainer
			: range0.startContainer.parentElement;
		if (startEl?.closest('.fleur-translation')) return;
		const rawText = sel.toString();
		if (!rawText.trim()) return;
		// 快照分两份：原始文本给「复制选段」；清洗后（剔除脚注注码）给 AI / 翻译 / 查词
		// 只选中脚注注码时不弹工具条：既不能创建只盖注码的高亮，也不应把注码送去 AI/查词
		let text = rawText;
		const refs = collectFootnoteRefsInRange(range0, this.sectionHrefForDoc(doc));
		if (refs.length) {
			let cleaned = '';
			try {
				cleaned = getRangeTextWithout(range0, refs).trim();
			} catch { /* 清洗失败回退原文 */ }
			if (!cleaned) return;
			text = cleaned;
		}
		// 移动端：同一文档上工具条已在显示 → 不拆建（selectionchange 偶发连发时防闪烁），仅刷新快照
		if (mobile && this.selToolbar && this.currentSelDoc === doc) {
			this.selSnapshot = rawText;
			this.selSnapshotClean = text;
			return;
		}
		this.selBarShownAt = Date.now();
		this.hideAnnPopup();
		this.hideSelectionToolbar();
		this.currentSelDoc = doc;
		this.selSnapshot = rawText;
		this.selSnapshotClean = text;

		const range = sel.getRangeAt(0);
		// 跨页选区：union rect 的起点在当前页之外（位于前面的页），
		// 直接定位会把工具条/批注弹窗算到屏幕外（表现为「无法跨页标注」）。
		// 改用「当前视口内可见的最后一个 rect」（mouseup 端）作为定位锚。
		const anchorRect = this.visibleAnchorRect(range);
		const host = this.toHostCoords(doc, anchorRect.left, anchorRect.top);

		const bar = document.body.createDiv(mobile ? 'fleur-epub-mselbar' : 'fleur-epub-selbar');
		this.selToolbar = bar;
		// 落位前先隐形：工具条默认会贴在 CSS 的 bottom 处，等定位算完再显形，避免闪位
		if (mobile) bar.setCssStyles({ visibility: 'hidden' });

		const press = (el: HTMLElement) => el.addEventListener('mousedown', (e) => e.preventDefault());

		// 高亮色点：桌面五色（黄绿蓝粉紫）/ 移动端三色（黄红绿）。
		// 旧数据里的 pink/purple/blue 仍按 HIGHLIGHT_COLORS 正常渲染，只是不再作为新入口。
		const colorKeys = mobile ? MOBILE_HIGHLIGHT_COLOR_KEYS : HIGHLIGHT_COLOR_KEYS;
		for (const key of colorKeys) {
			const color = HIGHLIGHT_COLORS[key];
			const dot = bar.createSpan('fleur-epub-selbar-dot');
			dot.setCssStyles({ background: color });
			dot.setAttribute('aria-label', `高亮·${key}`);
			press(dot);
			dot.addEventListener('click', () => {
				void this.createAnnotation('highlight', key);
				this.hideSelectionToolbar();
			});
		}
		bar.createDiv('fleur-epub-selbar-sep');

		const mkBtn = (label: string, title: string, fn: () => void) => {
			const b = bar.createSpan('fleur-epub-selbar-btn');
			b.setText(label);
			b.setAttribute('aria-label', title);
			press(b);
			b.addEventListener('click', () => {
				fn();
				this.hideSelectionToolbar();
			});
			return b;
		};
		mkBtn('U', '划线（直线）', () => void this.createAnnotation('underline', this.plugin.settings.underlineColor || 'orangered'));
		mkBtn('~', '划线（波浪线）', () => void this.createAnnotation('wavy', this.plugin.settings.wavyColor || 'purple'));
		mkBtn('✎', '批注', () => {
			void this.createAnnotation('highlight', this.plugin.settings.highlightColor || 'yellow').then((ann) => {
				if (ann) this.showAnnotationEditor(ann, host.x, host.y);
			});
		});
		bar.createDiv('fleur-epub-selbar-sep');
		if (!mobile) {
			// 桌面专属：复制选段。移动端按决策①不放复制——避开 iOS/Android 系统
			// 选择菜单的冲突面，工具条只留系统菜单没有的能力（高亮/划线/AI/翻译）
			mkBtn('⧉', '复制选段', () => {
				void navigator.clipboard.writeText(this.selSnapshot).then(() => new Notice('已复制', 1500));
			});
		}
		mkBtn('AI', 'AI 解释', () => {
			// 打开面板前快照选区锚点：等用户点「写入批注」时选区多半已塌缩
			this.aiAnnotSeed = this.captureSelectionAnchor();
			// 收起原选区：Android 上选区手柄由合成器绘制，会浮在面板之上（表现为面板里残留「划线文本」）
			try { this.currentSelDoc?.getSelection()?.removeAllRanges(); } catch { /* 忽略 */ }
			const snapshot = this.selSnapshotClean || this.selSnapshot;
			new AIChatPanel(this.plugin, snapshot, 'explain', (comment) => this.saveAIAnnotation(comment)).open(host.x, host.y, anchorRect);
		});
		// ── 译（整合按钮）：单词/短语 → 查词；句子 → AI 翻译 ──
		// 查词/翻译分流：FleurDict 在场走桥接（FleurDict 全功能）；不在场走内置管线
		//（查词 = 内置词典弹窗；翻译 = 自有 AI 翻译面板，窗内可 AI 详解），
		// 两种模式的交互与桥接模式对齐，未安装 FleurDict 能力不缺席。
		const dictBridge = getFleurDictBridge(this.plugin.app);
		if (isDictWord(text) && dictBridge) {
			mkBtn('译', '查词（FleurDict：词典释义 + AI 详解 + 加入生词本）', () => void this.dictLookup(dictBridge, host));
		} else if (isDictWord(text)) {
			mkBtn('译', '查词（内置词典：释义 + 发音 + AI 详解 + 加入生词本）', () => this.standaloneLookup(host));
		} else if (dictBridge) {
			mkBtn('译', 'AI 翻译选中文本（FleurDict，窗内可对整句 AI 详解）', () => {
				this.plugin.app.workspace.trigger('fleurdict:ai-translate', this.selSnapshotClean || this.selSnapshot);
			});
		} else {
			mkBtn('译', 'AI 翻译选中文本（窗内可对整句 AI 详解）', () => {
				new AIChatPanel(this.plugin, this.selSnapshotClean || this.selSnapshot, 'translate').open(host.x, host.y, anchorRect);
			});
		}

		// 右键处命中已有标注 → 工具条附加擦除项（对齐 fleur-pdf：清除项进右键菜单，不直接擦除）
		if (eraseTargets.length > 0) {
			bar.createDiv('fleur-epub-selbar-sep');
			mkBtn('⌫', '擦除标注', () => {
				for (const ann of eraseTargets) void this.deleteAnnotation(ann);
			});
		}

		if (mobile) {
			// 移动端落位：优先贴着选中文本，并避开各平台的原生选择菜单。
			//
			// iOS 的原生菜单（拷贝/查询/翻译…）由 WKWebView 外层绘制：网页侧既读不到
			// 它的位置，也无法往里注入自定义项（那需要 App 层的 UIMenuController）。
			// 只能按摆法规避——iOS 菜单默认浮在选段「上方」，所以：
			//   · iPhone（小屏，本来就没多少空间）：底部居中，拇指可达；
			//   · iPad  ：贴着选段，优先放「选段下方」（与上方菜单天然错开）；
			//             下方无空间时才回上方，并留 52pt 让开菜单。
			// 安卓无系统选择菜单：维持原逻辑（上方 → 下方 → 底部兜底）。
			//
			// 两次 rAF：首帧字号/图标未落定时量到的宽度偏大，落位会算歪。
			const place = () => {
				if (this.selToolbar !== bar) return; // 已换成新的工具条 → 放弃本次落位
				const bw = bar.offsetWidth;
				const bh = bar.offsetHeight;
				const margin = 8;
				const bottomDock = 'calc(72px + var(--fleur-epub-safe-bottom, 0px))';
				const show = (styles: Record<string, string>) =>
					bar.setCssStyles({ ...styles, visibility: '' });
				const isIos = Platform.isIosApp;
				if (isIos && !Platform.isTablet) {
					// iPhone：底部居中
					show({
						left: `${Math.max(margin, (window.innerWidth - bw) / 2)}px`,
						top: 'auto',
						bottom: bottomDock,
					});
					return;
				}
				let left = host.x + anchorRect.width / 2 - bw / 2;
				left = Math.max(margin, Math.min(left, window.innerWidth - bw - margin));
				const below = host.y + anchorRect.height + 10;
				// iOS 上方要额外让开系统菜单（约 44–50pt 高）
				const above = host.y - bh - (isIos ? 52 : 10);
				const fitsBelow = below + bh + margin <= window.innerHeight - 72;
				const fitsAbove = above >= margin + 48;
				// iPad 优先下方（避开上方菜单）；安卓仍优先上方（更贴近选段起始位置）
				const order = isIos ? [fitsBelow, fitsAbove] : [fitsAbove, fitsBelow];
				const tops = isIos ? [below, above] : [above, below];
				const idx = order.findIndex(Boolean);
				if (idx >= 0) {
					show({ left: `${left}px`, top: `${tops[idx]}px`, bottom: 'auto' });
				} else {
					show({ left: `${left}px`, top: 'auto', bottom: bottomDock });
				}
			};
			window.requestAnimationFrame(() =>
				window.requestAnimationFrame(() => {
					// iOS：再等 120ms，错开系统菜单的出现动画，避免同帧争位置
					if (Platform.isIosApp) window.setTimeout(place, 120);
					else place();
				}),
			);
			return;
		}
		// 定位：可见选段上方居中；顶部放不下换到下方
		window.requestAnimationFrame(() => {
			const bw = bar.offsetWidth;
			const bh = bar.offsetHeight;
			let left = host.x + anchorRect.width / 2 - bw / 2;
			let top = host.y - bh - 8;
			left = Math.max(8, Math.min(left, window.innerWidth - bw - 8));
			if (top < 8) top = host.y + anchorRect.height + 8;
			bar.setCssStyles({ left: `${left}px`, top: `${top}px` });
		});
	}

	/** 跨页选区的定位锚：翻页模式下取与当前视口相交的最后一个选区 rect（mouseup 端）；
	 *  滚动模式或无匹配时回退 union rect。 */
	private visibleAnchorRect(range: Range): DOMRect {
		const rects = Array.from(range.getClientRects()).filter((x) => x.width > 0 && x.height > 0);
		if (this.plugin.settings.flow !== 'paginated' || rects.length === 0) {
			return rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
		}
		const r = this.foliateView?.renderer;
		const size = typeof r?.size === 'number' ? r.size : 0;
		const start = typeof r?.start === 'number' ? r.start : 0;
		if (size > 0) {
			const inView = rects.filter((x) => x.right > start + 8 && x.left < start + size - 8);
			if (inView.length) return inView[inView.length - 1];
		}
		return rects[rects.length - 1];
	}

	private hideSelectionToolbar(): void {
		// 移动端选区防抖定时器一并取消：翻页 / 收起后旧定时器不得复活工具条
		if (this.selChangeTimer) {
			window.clearTimeout(this.selChangeTimer);
			this.selChangeTimer = null;
		}
		if (this.selToolbar) {
			this.selToolbar.remove();
			this.selToolbar = null;
		}
		this.currentSelDoc = null;
	}

	// ── 阅读外观面板（Aa）：主题 / 字体 / 字号 / 行距 / 段距 / 上下边距 / 左右边距 ──

	private appearPanel: HTMLElement | null = null;
	private appearPanelClose: (() => void) | null = null;

	private toggleAppearancePanel(anchor: HTMLElement): void {
		if (this.appearPanel) {
			this.closeAppearancePanel();
			return;
		}
		const s = this.plugin.settings;
		const panel = document.body.createDiv('fleur-epub-appear');
		this.appearPanel = panel;
		// 移动端：bottom sheet 形态（纯 CSS 定位，见 styles.css 移动端段）
		if (isMobileUI(this.plugin)) panel.addClass('fleur-epub-appear--sheet');

		// 行构造器：左侧标签、右侧控件
		const mkRow = (label: string) => {
			const row = panel.createDiv('fleur-epub-appear-row');
			row.createSpan('fleur-epub-appear-label').setText(label);
			return row;
		};
		const persist = () => {
			void this.plugin.saveSettings();
			this.applyReaderStyles();
		};
		// 移动端滑杆专用：拖动过程只更新数值显示，停手后才落盘 + 重排。
		// 每个 input 事件都整书重排在真机上会卡到「基本无法拖动」（桌面保持即时预览不变）。
		let persistTimer: number | null = null;
		const persistSoon = () => {
			if (persistTimer !== null) window.clearTimeout(persistTimer);
			persistTimer = window.setTimeout(() => {
				persistTimer = null;
				persist();
			}, 180);
		};

		// ── 背景主题：圆形 swatch（浅色 · 深色 · 暖黄 · 豆绿）──
		// 移动端不再列出：底部工具栏已有独立的「背景」（调色板）入口，
		// 两处入口重复 → 移动端只保留工具栏那处；桌面无工具栏，继续留在这里。
		if (!isMobileUI(this.plugin)) {
			const themeRow = mkRow('背景');
			themeRow.addClass('is-themes');
			// 自定义 swatch：已上传 → data URI 缩略图铺满圆点 + 右上角删除角标；空槽 → 圆点「+」
			const paintCustomSwatch = (sw: HTMLElement, slot: number) => {
				const bg = this.getCustomBgAt(slot);
				if (bg) {
					sw.addClass('has-image');
					sw.setCssProps({
						backgroundImage: `url("${bg}")`,
						backgroundSize: 'cover',
						backgroundPosition: 'center',
					});
				} else {
					sw.removeClass('has-image');
					sw.setCssProps({ backgroundImage: '' });
				}
			};
			// 选中态同步：普通主题按 key 匹配；自定义槽按「theme=custom 且槽位=激活槽」匹配
			const syncActive = () => {
				themeRow.findAll('.fleur-epub-appear-swatch').forEach((d) => {
					d.removeClass('is-active');
					const slot = d.dataset.customSlot;
					if (d.dataset.theme === this.plugin.settings.theme
						&& (slot === undefined || Number(slot) === this.plugin.settings.customBgIdx)) {
						d.addClass('is-active');
					}
				});
			};
			// 整行重建：自定义区是紧凑布局——已上传槽位靠左按序排，空位「+」固定最右
			//（两槽全满没有「+」；删一个后「+」回到最右）。上传/删除会改变槽位排布，
			// 类名级同步不够，须整体重画。
			const buildThemeSwatches = () => {
				themeRow.empty();
				for (const [key, t] of Object.entries(READER_THEMES)) {
					if (key === 'custom') continue;
					const sw = themeRow.createDiv('fleur-epub-appear-swatch');
					sw.setAttribute('aria-label', t.label);
					// 记 key：重置时按 key 找 active swatch（不依赖位置索引）
					sw.dataset.theme = key;
					sw.setCssStyles({ background: t.bg });
					sw.addEventListener('click', () => {
						s.theme = key as ReaderTheme;
						persist();
						syncActive();
					});
				}
				const filledSlots = ([0, 1] as const).filter((i) => this.getCustomBgAt(i));
				for (const slot of filledSlots) {
					// 已上传槽：点击切换；激活槽再点一次重新选图换图；「×」/右键删除
					const csw = themeRow.createDiv('fleur-epub-appear-swatch is-custom');
					csw.setAttribute('aria-label', `自定义背景 ${slot + 1}`);
					csw.dataset.theme = 'custom';
					csw.dataset.customSlot = String(slot);
					const del = csw.createSpan('fleur-epub-swatch-del');
					appendCustomBgDeleteIcon(del);
					del.setAttribute('aria-label', `删除自定义背景 ${slot + 1}`);
					paintCustomSwatch(csw, slot);
					csw.addEventListener('click', () => {
						if (s.theme === 'custom' && s.customBgIdx === slot) {
							void this.chooseCustomBg(slot).then((ok) => {
								if (ok) buildThemeSwatches();
							});
							return;
						}
						void this.activateCustomBg(slot).then(syncActive);
					});
					const doDelete = (ev: Event) => {
						ev.preventDefault();
						ev.stopPropagation();
						if (!this.getCustomBgAt(slot)) return;
						void this.deleteCustomBg(slot).then(buildThemeSwatches);
					};
					del.addEventListener('click', doDelete);
					// 桌面右键 = 删除（与角标同效）
					csw.addEventListener('contextmenu', doDelete);
				}
				if (filledSlots.length < 2) {
					// 空位「+」：永远排最右，点击上传进第一个空槽（成功后整行重建，缩略图归位）
					const plus = themeRow.createDiv('fleur-epub-appear-swatch is-custom');
					plus.setAttribute('aria-label', '上传自定义背景');
					plus.dataset.theme = 'custom';
					const emptySlot = ([0, 1] as const).find((i) => !this.getCustomBgAt(i)) ?? 0;
					plus.dataset.customSlot = String(emptySlot);
					appendCustomBgPlusIcon(plus.createSpan('fleur-epub-swatch-icon'));
					plus.addEventListener('click', () => {
						void this.chooseCustomBg(emptySlot).then((ok) => {
							if (ok) buildThemeSwatches();
						});
					});
				}
				syncActive();
			};
			buildThemeSwatches();
		}

		// ── 字体：预置 + 在线字体库 + 本机扫描 + 自定义输入 ──
		const fontRow = mkRow('字体');
		const fontSel = fontRow.createEl('select', 'fleur-epub-appear-select dropdown');
		// 桌面端自绘下拉：原生 select 的弹出方向由系统决定（面板靠下时菜单向上弹，反直觉），
		// 自绘列表默认向下展开（下方空间不足才向上翻折）。移动端不再用原生 select
		// （Android 平板 WebView 的系统下拉无法滚动/点选失效），改用页内浮层选择器。
		const useFontDD = !isMobileUI(this.plugin);
		let ddTrigger: HTMLElement | null = null;
		let ddPopup: HTMLElement | null = null;
		let ddDismiss: ((ev: Event) => void) | null = null;
		let ddTip: HTMLElement | null = null;
		// 移动端自绘字体选择浮层（挂 body）：原生 select 在 Android 平板 WebView 上
		// 弹层方向/滚动/点选都不可控（横屏列表滚不动、竖屏选中不生效），改为页内浮层
		let mobileFontTrigger: HTMLElement | null = null;
		let mobileFontPicker: HTMLElement | null = null;
		let syncMobileFontPicker: (() => void) | null = null;
		const hideFontTip = () => {
			ddTip?.remove();
			ddTip = null;
		};
		// 自绘全称提示：仅当元素文字确实被截断（ellipsis）时，在旁边浮出完整名称。
		// 不用原生 title（Chromium 下延迟约 1s 且鼠标微动即取消，时有时无）、
		// 不用 aria-label tooltip（Obsidian 内置 tooltip 对该弹层不生效，实测）。
		const showFontTip = (el: HTMLElement, text: string) => {
			hideFontTip();
			if (el.scrollWidth <= el.clientWidth + 1) return;
			const tip = document.body.createDiv('fleur-epub-fontdd-tip');
			tip.setText(text);
			// 先隐藏挂载以测量尺寸，定位后一并显示（统一走 setCssProps，规避静态样式赋值审核规则）
			tip.setCssProps({ visibility: 'hidden' });
			const r = el.getBoundingClientRect();
			const tw = tip.offsetWidth;
			const th = tip.offsetHeight;
			let left = r.right + 8;
			if (left + tw > window.innerWidth - 8) left = Math.max(8, r.left - tw - 8);
			let top = r.top + (r.height - th) / 2;
			top = Math.min(Math.max(8, top), window.innerHeight - th - 8);
			tip.setCssProps({ left: `${left}px`, top: `${top}px`, visibility: 'visible' });
			ddTip = tip;
		};
		const closeFontDD = () => {
			hideFontTip();
			ddPopup?.remove();
			ddPopup = null;
			if (ddDismiss) {
				document.removeEventListener('pointerdown', ddDismiss, true);
				document.removeEventListener('keydown', ddDismiss, true);
				ddDismiss = null;
			}
			ddTrigger?.removeClass('is-open');
		};
		const closeMobileFontPicker = () => {
			syncMobileFontPicker = null;
			if (mobileFontPicker) {
				mobileFontPicker.remove();
				mobileFontPicker = null;
			}
			mobileFontTrigger?.removeClass('is-open');
			mobileFontTrigger?.setAttribute('aria-expanded', 'false');
		};
		const fillFontOptions = () => {
			fontSel.empty();
			for (const f of PRESET_FONTS) {
				const opt = document.createElement('option');
				opt.value = f.stack;
				opt.textContent = f.label;
				fontSel.appendChild(opt);
			}
			// 在线字体库：目录字体常驻下拉（微信读书式——未下载项标注状态，选中即下载）
			{
				const group = document.createElement('optgroup');
				group.label = '在线字体库';
				for (const cf of FONT_CATALOG) {
					const opt = document.createElement('option');
					opt.value = cf.stack;
					opt.textContent = this.plugin.fontLibrary.downloading.has(cf.id)
						? `${cf.label}（下载中…）`
						: this.plugin.fontLibrary.isDownloaded(cf)
							? cf.label
							: `${cf.label}（未下载，选择即下载）`;
					group.appendChild(opt);
				}
				fontSel.appendChild(group);
			}
			if (scannedFonts.length) {
				const group = document.createElement('optgroup');
				group.label = '本机字体';
				for (const name of scannedFonts) {
					const opt = document.createElement('option');
					opt.value = `"${name}"`;
					opt.textContent = name;
					group.appendChild(opt);
				}
				fontSel.appendChild(group);
			}
			// 当前值不在选项里（如自定义输入过）→ 追加一项保持选中态
			if (s.fontFamily && !Array.from(fontSel.options).some((o) => o.value === s.fontFamily)) {
				const opt = document.createElement('option');
				opt.value = s.fontFamily;
				opt.textContent = `自定义 · ${s.fontFamily.replace(/"/g, '')}`;
				fontSel.appendChild(opt);
			}
			fontSel.value = s.fontFamily;
			// 自绘触发器（桌面下拉 / 移动端浮层）：选项重建后同步按钮文字
			if (ddTrigger) {
				const sel = fontSel.selectedOptions[0];
				ddTrigger.querySelector('.fleur-epub-fontdd-text')?.setText(sel?.textContent ?? '');
			}
			// 移动端浮层正打开时（如下载状态刷新后重填选项）同步重建列表
			syncMobileFontPicker?.();
		};
		fillFontOptions();
		// 面板打开时后台刷新已下载状态（下载/删除后标注同步），完成后重填选项刷新标注
		void this.plugin.fontLibrary.refreshDownloaded().then(() => fillFontOptions());
		// 字体选择统一入口（原生 change 与桌面自绘下拉共用）：
		// 微信读书式——选中未下载字体 → 立即下载，成功自动套用，失败回退原选择
		const applyFontValue = async (v: string) => {
			const cf = FONT_CATALOG.find((c) => c.stack === v);
			if (cf && !this.plugin.fontLibrary.isDownloaded(cf)) {
				if (this.plugin.fontLibrary.downloading.has(cf.id)) return;
				const prev = s.fontFamily;
				fillFontOptions();
				fontSel.value = v; // 下载期间保持选中该项（显示「下载中…」）
				if (ddTrigger) {
					const sel = fontSel.selectedOptions[0];
					ddTrigger.querySelector('.fleur-epub-fontdd-text')?.setText(sel?.textContent ?? '');
				}
				const ok = await this.plugin.fontLibrary.download(cf);
				if (ok) {
					s.fontFamily = cf.stack;
					persist();
					fillFontOptions();
					this.applyReaderStyles();
				} else {
					s.fontFamily = prev;
					fillFontOptions(); // 末尾按 s.fontFamily 恢复选中态
				}
				return;
			}
			s.fontFamily = v;
			persist();
			fillFontOptions(); // 同步触发器文字
		};
		fontSel.addEventListener('change', () => {
			void applyFontValue(fontSel.value);
		});
		// 字体选项列表（桌面自绘下拉 / 移动端浮层共用）：从原生 select 的选项树重建
		const populateFontList = (
			container: HTMLElement,
			cls: { group: string; item: string },
			withTip: boolean,
			onPick: () => void,
		) => {
			container.empty();
			const addOpt = (opt: HTMLOptionElement) => {
				const item = container.createDiv(cls.item);
				item.setAttribute('role', 'option');
				item.setAttribute('aria-selected', opt.value === fontSel.value ? 'true' : 'false');
				item.setText(opt.textContent ?? '');
				if (withTip) {
					// 截断时悬停浮出全称（自绘 tip，见 showFontTip）
					item.addEventListener('mouseenter', () => showFontTip(item, opt.textContent ?? ''));
					item.addEventListener('mouseleave', hideFontTip);
				}
				if (opt.value === fontSel.value) item.addClass('is-active');
				item.addEventListener('click', (ev) => {
					ev.stopPropagation();
					onPick();
					void applyFontValue(opt.value);
				});
			};
			for (const child of Array.from(fontSel.children)) {
				if (child instanceof HTMLOptGroupElement) {
					container.createDiv(cls.group).setText(child.label);
					for (const opt of Array.from(child.children)) {
						if (opt instanceof HTMLOptionElement) addOpt(opt);
					}
				} else if (child instanceof HTMLOptionElement) {
					addOpt(child);
				}
			}
		};
		// 桌面端：构建自绘下拉触发器（替代原生 select 的弹出方向）
		if (useFontDD) {
			const trigger = fontRow.createDiv('fleur-epub-fontdd-trigger');
			trigger.setAttribute('role', 'button');
			trigger.setAttribute('aria-label', '选择字体');
			trigger.setAttribute('aria-haspopup', 'listbox');
			trigger.createSpan('fleur-epub-fontdd-text');
			const caret = trigger.createSpan('fleur-epub-fontdd-caret');
			setIcon(caret, 'chevron-down');
			ddTrigger = trigger;
			// 初始文字
			const sel0 = fontSel.selectedOptions[0];
			const ddTextSpan = trigger.querySelector('.fleur-epub-fontdd-text') as HTMLElement | null;
			ddTextSpan?.setText(sel0?.textContent ?? '');
			// 触发器文字可能被截断，悬停浮出全称
			trigger.addEventListener('mouseenter', () => {
				if (ddTextSpan) showFontTip(ddTextSpan, ddTextSpan.textContent ?? '');
			});
			trigger.addEventListener('mouseleave', hideFontTip);
			fontSel.addClass('fleur-epub-fontdd-hidden');
			trigger.addEventListener('click', (e) => {
				e.stopPropagation();
				if (ddPopup) {
					closeFontDD();
					return;
				}
				closeFontDD();
				const popup = trigger.createDiv('fleur-epub-fontdd-popup');
				popup.setAttribute('role', 'listbox');
				populateFontList(
					popup,
					{ group: 'fleur-epub-fontdd-group', item: 'fleur-epub-fontdd-item' },
					true,
					closeFontDD,
				);
				// 方向：默认向下（用户预期）；下方空间不足且上方更宽裕才向上翻折
				const rect = trigger.getBoundingClientRect();
				if (window.innerHeight - rect.bottom < 280 && rect.top > 320) popup.addClass('is-up');
				ddPopup = popup;
				trigger.addClass('is-open');
				// 点击外部 / Esc 关闭（capture 捕获，避免面板内其他交互干扰）
				const dismiss = (ev: Event) => {
					if (ev instanceof KeyboardEvent) {
						if (ev.key === 'Escape') closeFontDD();
						return;
					}
					if (ev.target instanceof Node && trigger.contains(ev.target)) return;
					closeFontDD();
				};
				ddDismiss = dismiss;
				document.addEventListener('pointerdown', dismiss, true);
				document.addEventListener('keydown', dismiss, true);
			});
		} else {
			// 移动端：页内浮层字体选择器（替代原生 select）：
			// 独立滚动容器 + 大触控目标，横竖屏都能稳定滚动与点选；
			// 原生 select 在 Android 平板 WebView 上会因系统弹层截获/不刷新而滚动失效或选中不生效。
			const trigger = fontRow.createDiv('fleur-epub-fontdd-trigger is-mobile');
			trigger.setAttribute('role', 'button');
			trigger.setAttribute('aria-label', '选择字体');
			trigger.setAttribute('aria-haspopup', 'dialog');
			trigger.setAttribute('aria-expanded', 'false');
			trigger.setAttribute('tabindex', '0');
			trigger.createSpan('fleur-epub-fontdd-text');
			const caret = trigger.createSpan('fleur-epub-fontdd-caret');
			setIcon(caret, 'chevron-down');
			ddTrigger = trigger;
			mobileFontTrigger = trigger;
			const sel0 = fontSel.selectedOptions[0];
			trigger.querySelector('.fleur-epub-fontdd-text')?.setText(sel0?.textContent ?? '');
			fontSel.addClass('fleur-epub-fontdd-hidden');

			const openMobileFontPicker = () => {
				closeFontDD();
				closeMobileFontPicker();
				// 打开前重填一次：下载状态变化后标签保持最新
				fillFontOptions();
				const backdrop = document.body.createDiv('fleur-epub-fontpick-backdrop');
				const dialog = backdrop.createDiv('fleur-epub-fontpick');
				dialog.setAttribute('role', 'dialog');
				dialog.setAttribute('aria-modal', 'true');
				dialog.setAttribute('aria-label', '选择字体');
				const header = dialog.createDiv('fleur-epub-fontpick-header');
				header.createSpan('fleur-epub-fontpick-title').setText('选择字体');
				const closeBtn = header.createSpan('fleur-epub-fontpick-close');
				closeBtn.setAttribute('role', 'button');
				closeBtn.setAttribute('aria-label', '关闭');
				setIcon(closeBtn, 'x');
				closeBtn.addEventListener('click', (ev) => {
					ev.stopPropagation();
					closeMobileFontPicker();
				});
				const list = dialog.createDiv('fleur-epub-fontpick-list');
				list.setAttribute('role', 'listbox');
				list.setAttribute('aria-label', '字体列表');
				const paint = () => populateFontList(
					list,
					{ group: 'fleur-epub-fontpick-group', item: 'fleur-epub-fontpick-item' },
					false,
					closeMobileFontPicker,
				);
				paint();
				// 点背景关闭（点卡片内部不关）
				backdrop.addEventListener('click', (ev) => {
					if (ev.target === backdrop) closeMobileFontPicker();
				});
				mobileFontPicker = backdrop;
				// 打开期间如选项刷新（下载完成/失败、扫描本机），重建列表保持同步
				syncMobileFontPicker = () => {
					if (mobileFontPicker) paint();
				};
				trigger.addClass('is-open');
				trigger.setAttribute('aria-expanded', 'true');
			};
			trigger.addEventListener('click', (e) => {
				e.stopPropagation();
				if (mobileFontPicker) {
					closeMobileFontPicker();
					return;
				}
				openMobileFontPicker();
			});
			trigger.addEventListener('keydown', (e) => {
				if (e.key !== 'Enter' && e.key !== ' ') return;
				e.preventDefault();
				if (mobileFontPicker) closeMobileFontPicker();
				else openMobileFontPicker();
			});
		}
		const scanBtn = fontRow.createEl('button', 'fleur-epub-appear-mini');
		scanBtn.setText('扫描本机');
		scanBtn.addEventListener('click', async () => {
			const q = (window as unknown as { queryLocalFonts?: () => Promise<Array<{ family: string; fullName: string }>> }).queryLocalFonts;
			if (typeof q !== 'function') {
				new Notice('当前环境不支持枚举本机字体，可在下方直接输入字体名', 2500);
				return;
			}
			try {
				const fonts = await q.call(window);
				const seen = new Set<string>();
				scannedFonts = [];
				for (const f of fonts) {
					if (!seen.has(f.family) && scannedFonts.length < 400) {
						seen.add(f.family);
						scannedFonts.push(f.family);
					}
				}
				scannedFonts.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
				fillFontOptions();
				new Notice(`已载入 ${scannedFonts.length} 个本机字体`, 1500);
			} catch {
				new Notice('获取本机字体失败，可在下方直接输入字体名', 2500);
			}
		});
		const customRow = mkRow('自定义字体');
		const customInput = customRow.createEl('input', 'fleur-epub-appear-input text-input');
		customInput.setAttr('placeholder', '输入字体名，如 LanPingFang');
		customInput.addEventListener('change', () => {
			const v = customInput.value.trim();
			s.fontFamily = v ? `"${v}"` : '';
			fillFontOptions();
			persist();
		});

		// ── 字号：− 值 ＋ 步进器（按 A− → 数值 → A＋ 顺序创建） ──
		const sizeRow = mkRow('字号');
		// is-seg：移动端三段等宽铺满（与其他分段行同栅格对齐）
		sizeRow.addClass('is-seg');
		const mkStepBtn = (text: string, fn: () => void) => {
			const b = sizeRow.createEl('button', 'fleur-epub-appear-mini');
			// is-step：移动端不做等分、固定小方块（A± 是步进键不是档位）
			b.addClass('is-step');
			b.setText(text);
			b.addEventListener('click', fn);
			return b;
		};
		const renderSize = () => sizeVal.setText(`${s.fontSize}`);
		mkStepBtn('A−', () => {
			s.fontSize = Math.max(12, s.fontSize - 1);
			renderSize();
			persist();
		});
		const sizeVal = sizeRow.createSpan('fleur-epub-appear-value');
		mkStepBtn('A＋', () => {
			s.fontSize = Math.min(32, s.fontSize + 1);
			renderSize();
			persist();
		});
		renderSize();

		// ── 字重：细 / 常规 / 中等 / 粗 档位 ──
		const weightRow = mkRow('字重');
		// is-seg：移动端把该行按钮排成等宽分段（见 styles.css 移动端段）
		weightRow.addClass('is-seg');
		const WEIGHTS: Array<{ v: number; label: string }> = [
			{ v: 300, label: '细' },
			{ v: 400, label: '常规' },
			{ v: 500, label: '中等' },
			{ v: 700, label: '粗' },
		];
		const weightBtns: HTMLElement[] = [];
		const renderWeight = () =>
			weightBtns.forEach((x, i) => x.toggleClass('is-active', WEIGHTS[i].v === s.fontWeight));
		for (const w of WEIGHTS) {
			const b = weightRow.createEl('button', 'fleur-epub-appear-mini is-weight');
			b.setText(w.label);
			// 按钮文字本身按该档字重渲染，选中前即可预览效果
			b.setCssStyles({ fontWeight: String(w.v) });
			b.addEventListener('click', () => {
				s.fontWeight = w.v;
				renderWeight();
				persist();
			});
			weightBtns.push(b);
		}
		renderWeight();

		// ── 首行：缩进 / 顶格 ──
		const indentRow = mkRow('首行');
		indentRow.addClass('is-seg');
		const indentBtns: HTMLElement[] = [];
		const INDENT_OPTS: Array<{ v: boolean; label: string }> = [
			{ v: true, label: '缩进' },
			{ v: false, label: '顶格' },
		];
		const renderIndent = () =>
			indentBtns.forEach((x, i) => x.toggleClass('is-active', INDENT_OPTS[i].v === (s.paraIndent !== false)));
		for (const o of INDENT_OPTS) {
			const b = indentRow.createEl('button', 'fleur-epub-appear-mini');
			b.setText(o.label);
			b.addEventListener('click', () => {
				s.paraIndent = o.v;
				renderIndent();
				persist();
			});
			indentBtns.push(b);
		}
		renderIndent();

		// ── 翻页效果（分页模式）：平移 / 淡入 / 缩放 / 无动画 ──
		const turnRow = mkRow('翻页效果');
		turnRow.addClass('is-seg');
		const TURN_OPTS: Array<{ v: PageTurnStyle; label: string }> = [
			{ v: 'slide', label: '平移' },
			{ v: 'fade', label: '淡入' },
			{ v: 'zoom', label: '缩放' },
			{ v: 'none', label: '无动画' },
		];
		const turnBtns: HTMLElement[] = [];
		const renderPageTurn = () =>
			turnBtns.forEach((x, i) => x.toggleClass('is-active', (s.pageTurnStyle ?? 'slide') === TURN_OPTS[i].v));
		for (const opt of TURN_OPTS) {
			const b = turnRow.createEl('button', 'fleur-epub-appear-mini');
			b.setText(opt.label);
			b.addEventListener('click', () => {
				s.pageTurnStyle = opt.v;
				renderPageTurn();
				this.applyPageTurnStyle();
				persist();
			});
			turnBtns.push(b);
		}
		renderPageTurn();

		// ── 行距 / 段距 / 上下边距 / 左右边距 / 外侧留白：滑杆 + 数值 ──
		/** 「恢复默认排版」后把滑杆位置与数值重新同步回 get()（否则视觉停在旧值） */
		const sliderSyncers: Array<() => void> = [];
		const mkSlider = (
			label: string, min: number, max: number, step: number,
			get: () => number, set: (v: number) => void, fmt: (v: number) => string,
			hint?: string,
		) => {
			const row = mkRow(label);
			if (hint) row.setAttr('title', hint);
			const slider = row.createEl('input', 'fleur-epub-appear-range');
			slider.setAttr('type', 'range');
			slider.setAttr('min', String(min));
			slider.setAttr('max', String(max));
			slider.setAttr('step', String(step));
			slider.setAttr('value', String(get()));
			if (hint) slider.setAttr('aria-label', hint);
			const val = row.createSpan('fleur-epub-appear-value');
			val.setText(fmt(get()));
			slider.addEventListener('input', () => {
				const v = parseFloat(slider.value);
				set(v);
				val.setText(fmt(v));
				if (isMobileUI(this.plugin)) persistSoon();
				else persist();
			});
			sliderSyncers.push(() => {
				slider.value = String(get());
				val.setText(fmt(get()));
			});
		};
		mkSlider('行距', 1.4, 2.6, 0.05, () => s.lineHeight, (v) => (s.lineHeight = v), (v) => v.toFixed(2));
		mkSlider('段距', 0, 2, 0.05, () => s.paraSpacing, (v) => (s.paraSpacing = v), (v) => `${v.toFixed(2)}em`);
		// 字间距 / 单词间距：em 单位，随字号等比缩放。
		// 字间距默认 0.01em = 改造前的硬编码值（逐像素不变），拉到 0 即紧排。
		mkSlider(
			'字间距', 0, LETTER_SPACING_MAX, 0.01,
			() => s.letterSpacing ?? LETTER_SPACING_DEFAULT,
			(v) => (s.letterSpacing = v),
			(v) => `${v.toFixed(2)}em`,
			'汉字之间额外加入的间距，随字号等比缩放。0.01em = 默认微字距，0 = 紧排；长文可适当加大到 0.05～0.1em',
		);
		// 单词间距：中文正文无词间空格，此项对中文不可见，主要作用于英文原著与对照译文。
		// 收负值——部分中文字体自带的拉丁空格过宽（如部分中文字体 0.5em，是常规拉丁字体两倍），
		// 需要负向修正；纯拉丁字体用户则应保持在 0 附近。
		mkSlider(
			'单词间距', WORD_SPACING_MIN, WORD_SPACING_MAX, 0.05,
			() => s.wordSpacing ?? WORD_SPACING_DEFAULT,
			(v) => (s.wordSpacing = v),
			(v) => `${v.toFixed(2)}em`,
			'单词之间额外加入的间距，仅对含空格的拉丁文可见（中文正文无词间空格，调此项看不到变化）。英文词距偏宽时可往左拉到负值修正（如 -0.10em），偏窄则往右拉',
		);
		// 上下边距：分别可调（原「页边距」是对称项，用户要求拆成上下两项）
		mkSlider('上边距', 0, 120, 4, () => s.marginTop ?? 0, (v) => (s.marginTop = v), (v) => `${v}px`);
		mkSlider('下边距', 0, 120, 4, () => s.marginBottom ?? 0, (v) => (s.marginBottom = v), (v) => `${v}px`);
		// 左右边距：独立于对称页边距的额外偏移，可做不对称排版（如左 70 / 右 40）
		mkSlider('左边距', 0, 80, 4, () => s.marginLeft ?? 0, (v) => (s.marginLeft = v), (v) => `${v}px`);
		mkSlider('右边距', 0, 80, 4, () => s.marginRight ?? 0, (v) => (s.marginRight = v), (v) => `${v}px`);
		// 外侧留白：foliate 内建的左右留白（窄屏 7%、宽屏单栏受 720px 行宽上限影响）。
		// 左/右边距只能往上加，压不掉这一层；此项专治「都拉到 0 还有一圈白边」。
		mkSlider(
			'外侧留白', 0, 7, 0.5,
			() => s.outerGap ?? 7,
			(v) => (s.outerGap = v),
			(v) => `${v}%`,
			'左右两侧留白（占窗口宽度百分比）。7% = 默认，0% = 正文顶满窗口；宽屏下会自动放宽行宽上限以达成所选留白',
		);

		// 对照翻译开关已移至顶栏（与 Aa 并置），此处不再重复提供

		// ── 重置 ──
		const resetRow = panel.createDiv('fleur-epub-appear-row is-reset');
		const resetBtn = resetRow.createEl('button', 'fleur-epub-appear-mini');
		resetBtn.setText('恢复默认排版');
		resetBtn.addEventListener('click', () => {
			s.fontSize = 16;
			s.lineHeight = 1.9;
			s.paraSpacing = 0.85;
			s.letterSpacing = LETTER_SPACING_DEFAULT;
			s.wordSpacing = WORD_SPACING_DEFAULT;
			s.pageMargin = 36;
			s.marginLeft = 0;
			s.marginRight = 0;
			s.marginTop = 0;
			s.marginBottom = 0;
			s.outerGap = 7;
			s.fontFamily = '';
			s.fontWeight = 400;
			s.paraIndent = true;
			s.theme = 'light';
			s.pageTurnStyle = 'slide';
			fillFontOptions();
			renderSize();
			renderWeight();
			renderIndent();
			renderPageTurn();
			this.applyPageTurnStyle();
			sliderSyncers.forEach((sync) => sync());
			panel.findAll('.fleur-epub-appear-swatch').forEach((d) => d.toggleClass('is-active', d.dataset.theme === 'light'));
			persist();
		});

		// 定位：移动端 = 底部 sheet（纯 CSS）；桌面 = 锚点下方右对齐（放不下改上方）
		if (panel.hasClass('fleur-epub-appear--sheet')) {
			panel.setCssStyles({ visibility: '' });
		} else {
			panel.setCssStyles({ visibility: 'hidden' });
			window.requestAnimationFrame(() => {
				const rect = anchor.getBoundingClientRect();
				const bw = panel.offsetWidth;
				const bh = panel.offsetHeight;
				const left = Math.max(8, Math.min(rect.right - bw, window.innerWidth - bw - 8));
				// 默认弹在锚点下方；下方放不下（移动端底部工具栏锚点、矮窗口）→ 改弹上方
				let top = rect.bottom + 8;
				if (top + bh > window.innerHeight - 8) top = Math.max(8, rect.top - bh - 8);
				panel.setCssStyles({ left: `${left}px`, top: `${top}px`, visibility: '' });
			});
		}

		// 外点 / Esc 关闭（面板内交互不关闭；移动端字体浮层内的操作也不算外点）
		const outside = (e: MouseEvent) => {
			const target = e.target as Node;
			if (mobileFontPicker && mobileFontPicker.contains(target)) return;
			if (!panel.contains(target) && e.target !== anchor) this.closeAppearancePanel();
		};
		const esc = (e: KeyboardEvent) => {
			if (e.key !== 'Escape') return;
			// 有字体浮层先收浮层，再按一次才收整个面板
			if (mobileFontPicker) closeMobileFontPicker();
			else this.closeAppearancePanel();
		};
		this.appearPanelClose = () => {
			document.removeEventListener('mousedown', outside, true);
			document.removeEventListener('keydown', esc, true);
			closeMobileFontPicker();
			closeFontDD();
			hideFontTip();
		};
		window.setTimeout(() => {
			document.addEventListener('mousedown', outside, true);
			document.addEventListener('keydown', esc, true);
		}, 0);
	}

	private closeAppearancePanel(): void {
		if (this.appearPanelClose) {
			this.appearPanelClose();
			this.appearPanelClose = null;
		}
		if (this.appearPanel) {
			this.appearPanel.remove();
			this.appearPanel = null;
		}
	}

	// ── 右键清除菜单：命中标注 → 原生菜单列出清除项（对齐 fleur-pdf，不直接擦除） ──

	private showClearAnnotationMenu(hostX: number, hostY: number, anns: EpubAnnotation[]): void {
		const menu = new Menu();
		for (const ann of anns) {
			menu.addItem((item) => {
				item.setTitle(this.describeAnnotation(ann)).setIcon('eraser');
				item.onClick(() => void this.deleteAnnotation(ann));
			});
		}
		menu.showAtPosition({ x: hostX, y: hostY });
	}

	/** 清除项标签：按标注类型给出具体名称（对齐 fleur-pdf） */
	private describeAnnotation(ann: EpubAnnotation): string {
		if (ann.kind === 'underline') return '清除直线';
		if (ann.kind === 'wavy') return '清除波浪线';
		return ann.comment ? '清除高亮与批注' : '清除高亮';
	}

	/** 标注定位锚：优先用标注 range 的首个 rect（iframe 内容坐标 → 宿主坐标），兜底 lastMouseHost */
	private annHostFromRange(range?: Range): { x: number; y: number } {
		const doc = range?.startContainer?.ownerDocument as Document | undefined;
		if (doc && typeof range?.getClientRects === 'function') {
			const rects = (Array.from(range.getClientRects() as DOMRectList) as DOMRect[])
				.filter((r) => r.width > 0 || r.height > 0);
			const rect = rects[0];
			if (rect) return this.toHostCoords(doc, rect.left, rect.bottom);
		}
		return this.lastMouseHost;
	}

	/**
	 * 移动端点按标注 → 轻量批注卡：
	 * 有批注 → 批注内容直接可见，下方小工具栏（编辑 / 删除图标）；
	 * 纯高亮/划线（无批注）→ 只给「清除高亮/直线/波浪线」动作，不展示原文。
	 */
	private showAnnotationActionSheet(ann: EpubAnnotation, host: { x: number; y: number }, quoteText?: string): void {
		this.hideSelectionToolbar();
		this.hideAnnPopup();
		const pop = document.body.createDiv('fleur-epub-annview fleur-epub-annquick');
		this.annPopup = pop;

		// 纯高亮 / 划线（无批注内容）：点按不给「批注内容」，直接给清除动作（微信读书式）。
		// 把高亮原文当批注内容展示是错误的语义——高亮不是批注。
		const raw = (ann.comment ?? '').trim();
		const mdComment = isMarkdownComment(raw);
		const comment = mdComment ? raw : cleanAnnotationText(raw);
		if (!comment) {
			const clearLabel = this.describeAnnotation(ann);
			// 清除专用卡：单动作、更紧凑（移动端按 is-clear-only 收窄内边距与按钮尺寸）
			pop.addClass('is-clear-only');
			const row = pop.createDiv('fleur-epub-annview-clear');
			const btn = row.createDiv('fleur-epub-annquick-btn is-wide');
			btn.setAttribute('aria-label', clearLabel);
			setIcon(btn.createSpan('fleur-epub-annquick-icon'), 'eraser');
			btn.createSpan('fleur-epub-annquick-clearlabel').setText(clearLabel);
			btn.addEventListener('click', (e) => {
				e.stopPropagation();
				this.hideAnnPopup();
				void this.deleteAnnotation(ann);
			});
			this.mountAnnPopupClose(pop);
			this.placeAnnPopup(pop, host.x, host.y);
			return;
		}

		// 内容区：AI 批注是 Markdown → 富文本渲染 + 限高滚动；手写批注保持纯文本（120 字截断 + 展开切换）
		const content = pop.createDiv('fleur-epub-annview-text');
		if (mdComment) {
			void renderAnnotationContent(content, comment, this, this.app, this.plugin.settings.allowRemoteImages === true).then(() => {
				if (pop.isConnected) this.placeAnnPopup(pop, host.x, host.y);
			});
		} else {
			const MAX_CHARS = 120;
			const isLong = comment.length > MAX_CHARS;
			let expanded = false;
			content.setText(isLong ? comment.slice(0, MAX_CHARS) + '...' : comment);
			if (isLong) {
				const hint = pop.createDiv('fleur-epub-annview-toggle');
				hint.setText('展开全文 ›');
				hint.addEventListener('click', (e) => {
					e.stopPropagation();
					expanded = !expanded;
					content.setText(expanded ? comment : comment.slice(0, MAX_CHARS) + '...');
					hint.setText(expanded ? '收起 ▲' : '展开全文 ›');
				});
			}
		}

		// 小工具栏：纯图标按钮（编辑 / 删除），不带文字
		const bar = pop.createDiv('fleur-epub-annquick-bar');
		const editBtn = bar.createDiv('fleur-epub-annquick-btn');
		editBtn.setAttribute('aria-label', '编辑批注');
		setIcon(editBtn.createSpan('fleur-epub-annquick-icon'), 'pencil');
		editBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.showAnnotationEditor(ann, host.x, host.y, quoteText);
		});
		const delBtn = bar.createDiv('fleur-epub-annquick-btn is-danger');
		delBtn.setAttribute('aria-label', '删除批注');
		setIcon(delBtn.createSpan('fleur-epub-annquick-icon'), 'trash-2');
		delBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.hideAnnPopup();
			void this.deleteAnnotation(ann);
		});

		this.mountAnnPopupClose(pop);
		this.placeAnnPopup(pop, host.x, host.y);
	}

	// ── 批注弹窗（两个独立窗口，互不共享尺寸/位置）──
	// 编辑弹窗 fleur-epub-annpop：fleurPDF Comment Dialog 式（引用块 +「注释」标签 + 输入 + 取消/保存），
	//   高度自适应内容、按钮行永远可见；仅拖拽位置与宽度记忆。
	// 查看气泡 fleur-epub-annview：FleurAnnotation tooltip 式（轻量、高度自适应、展开/收起），无任何记忆。

	/** 编辑弹窗：添加/编辑批注（选区工具条 ✎ 进入） */
	private showAnnotationEditor(ann: EpubAnnotation, hostX: number, hostY: number, quoteText?: string): void {
		this.hideSelectionToolbar();
		this.hideAnnPopup();
		const pop = document.body.createDiv('fleur-epub-annpop');
		this.annPopup = pop;

		// 恢复用户记忆的宽度；输入框高度也恢复（由右下角手柄调整并记忆）
		const savedSize = this.plugin.settings.annPopSize;
		if (savedSize?.w) {
			pop.setCssStyles({ width: `${savedSize.w}px` });
		}

		// 标题栏：整条可拖拽（仅当次生效，不记忆位置，每次打开仍贴批注文本旁），右侧 ✕ 关闭
		const header = pop.createDiv('fleur-epub-annpop-header');
		header.createDiv('fleur-epub-annpop-header-title').setText('批注');
		const closeBtn = header.createSpan('fleur-epub-annpop-close');
		closeBtn.setText('✕');
		closeBtn.setAttribute('aria-label', '关闭');
		closeBtn.addEventListener('click', () => this.hideAnnPopup());

		let drag: { sx: number; sy: number; ox: number; oy: number } | null = null;
		header.addEventListener('pointerdown', (e) => {
			// ✕ 按钮上按下不进入拖拽
			if (closeBtn.contains(e.target as Node)) return;
			e.preventDefault();
			const rect = pop.getBoundingClientRect();
			drag = { sx: e.clientX, sy: e.clientY, ox: rect.left, oy: rect.top };
			try {
				header.setPointerCapture(e.pointerId);
			} catch { /* 忽略 */ }
		});
		header.addEventListener('pointermove', (e) => {
			if (!drag) return;
			pop.setCssStyles({
				left: `${drag.ox + e.clientX - drag.sx}px`,
				top: `${drag.oy + e.clientY - drag.sy}px`,
			});
		});
		const endDrag = () => {
			drag = null;
		};
		header.addEventListener('pointerup', endDrag);
		header.addEventListener('pointercancel', endDrag);

		// 右下角缩放手柄：横向调宽度、纵向调输入框高度（两者都记忆；按钮行始终留在可见带内）
		const resize = pop.createDiv('fleur-epub-annpop-resize');
		resize.setAttribute('aria-label', '调整大小');
		let taEl: HTMLTextAreaElement | null = null;
		let rs: { sx: number; sy: number; w: number; h: number } | null = null;
		resize.addEventListener('pointerdown', (e) => {
			e.preventDefault();
			e.stopPropagation();
			const rect = pop.getBoundingClientRect();
			rs = { sx: e.clientX, sy: e.clientY, w: rect.width, h: taEl?.offsetHeight ?? 0 };
			// 之前为不出屏压过 max-height → 拖拽时先解除，交给本次拖拽控制
			taEl?.style.removeProperty('max-height');
			try {
				resize.setPointerCapture(e.pointerId);
			} catch { /* 忽略 */ }
		});
		resize.addEventListener('pointermove', (e) => {
			if (!rs) return;
			const w = Math.max(260, Math.min(rs.w + e.clientX - rs.sx, window.innerWidth - 16));
			pop.setCssStyles({ width: `${w}px` });
			if (!taEl) return;
			// 高度上限：固定区（标题/引用/标签/按钮行）之外的可见带余量，别把按钮行推出屏
			const popRect = pop.getBoundingClientRect();
			const fixed = popRect.height - taEl.offsetHeight;
			const room = this.visibleBandBottom() - 8 - popRect.top - fixed;
			const maxH = Math.max(rs.h, Math.min(room, window.innerHeight - 200));
			const h = Math.max(96, Math.min(rs.h + e.clientY - rs.sy, maxH));
			taEl.style.height = `${Math.round(h)}px`;
		});
		const endResize = () => {
			if (!rs) return;
			rs = null;
			const rect = pop.getBoundingClientRect();
			this.plugin.settings.annPopSize = {
				w: Math.round(rect.width),
				h: taEl ? Math.round(taEl.offsetHeight) : 0,
			};
			void this.plugin.saveSettings();
		};
		resize.addEventListener('pointerup', endResize);
		resize.addEventListener('pointercancel', endResize);

		// 正文区（fleurPDF Comment Dialog 式）：标注原文引用块 →「注释」标签 → 输入框 → 按钮行
		const body = pop.createDiv('fleur-epub-annpop-body');
		const quoteValue = quoteText ?? ann.text;
		if (quoteValue) {
			const quote = body.createDiv('fleur-epub-annpop-quote');
			quote
				.createDiv('fleur-epub-annpop-quote-bar')
				.setCssProps({ '--fleur-hl-color': resolveAnnotationColor(ann.color) });
			quote.createDiv('fleur-epub-annpop-quote-text').setText(quoteValue);
		}
		body.createDiv('fleur-epub-annpop-label').setText('注释');
		const ta = body.createEl('textarea', 'fleur-epub-annpop-input');
		taEl = ta;
		ta.placeholder = '写下你的想法…';
		ta.value = ann.comment ?? '';
		if (savedSize?.h) ta.style.height = `${Math.max(96, Math.round(savedSize.h))}px`;

		const doSave = () => {
			// 统一走 updateAnnotationComment：它会刷新 updatedAt。只改 comment 不刷时间，
			// 分片/主文件回读合并时会按旧时间戳判负，刚写的批注文字会当场消失
			//（只剩高亮，点开只有「清除高亮」，侧边栏也是空批注）。
			const next = ta.value.trim() || undefined;
			ann.comment = next;
			void this.updateAnnotationComment(ann.id, next);
			// 保存后弹窗关闭、批注就在正文里，不再弹「批注已保存」提示
			this.hideAnnPopup();
		};

		// 按钮行：右「取消 / 保存」（对齐 fleurPDF；删除标注走侧边栏，此处不放）
		const row = body.createDiv('fleur-epub-annpop-btnrow');
		const right = row.createDiv('fleur-epub-annpop-btnrow-right');
		const cancel = right.createEl('button', 'fleur-epub-annpop-btn is-ghost');
		cancel.setText('取消');
		cancel.addEventListener('click', () => this.hideAnnPopup());
		const ok = right.createEl('button', 'fleur-epub-annpop-btn is-accent');
		ok.setText('保存');
		ok.addEventListener('click', doSave);
		ta.addEventListener('keydown', (e: KeyboardEvent) => {
			if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) doSave();
		});

		this.mountAnnPopupClose(pop);
		this.placeAnnPopup(pop, hostX, hostY);
		window.setTimeout(() => ta.focus(), 60);
	}

	/** 查看气泡：点击已有批注弹出（FleurAnnotation tooltip 式，高度自适应 + 展开/收起） */
	private showAnnotationViewer(ann: EpubAnnotation, hostX: number, hostY: number, quoteText?: string): void {
		this.hideSelectionToolbar();
		this.hideAnnPopup();
		const pop = document.body.createDiv('fleur-epub-annview');
		this.annPopup = pop;

		// 顶部拖拽手柄：默认贴标注旁出现，可拖拽挪开（位置不记忆，下次仍在标注旁）
		const grip = pop.createDiv('fleur-epub-annview-grip');
		grip.setAttribute('aria-label', '拖拽移动');
		let drag: { sx: number; sy: number; ox: number; oy: number } | null = null;
		grip.addEventListener('pointerdown', (e) => {
			e.preventDefault();
			const rect = pop.getBoundingClientRect();
			drag = { sx: e.clientX, sy: e.clientY, ox: rect.left, oy: rect.top };
			try {
				grip.setPointerCapture(e.pointerId);
			} catch { /* 忽略 */ }
		});
		grip.addEventListener('pointermove', (e) => {
			if (!drag) return;
			const w = pop.offsetWidth;
			const h = pop.offsetHeight;
			const left = Math.min(Math.max(8, drag.ox + e.clientX - drag.sx), window.innerWidth - w - 8);
			const top = Math.min(Math.max(8, drag.oy + e.clientY - drag.sy), window.innerHeight - h - 8);
			pop.setCssStyles({ left: `${left}px`, top: `${top}px` });
		});
		const endDrag = () => {
			drag = null;
		};
		grip.addEventListener('pointerup', endDrag);
		grip.addEventListener('pointercancel', endDrag);

		// 批注内容：AI 批注是 Markdown → 富文本渲染（气泡本身限高滚动，无需截断）；
		// 手写批注保持纯文本 + 120 字截断 +「展开全文 ›/收起 ▲」
		const raw = (ann.comment ?? '').trim();
		const mdComment = isMarkdownComment(raw);
		const comment = mdComment ? raw : cleanAnnotationText(raw);
		const content = pop.createDiv('fleur-epub-annview-text');
		if (mdComment) {
			void renderAnnotationContent(content, comment, this, this.app, this.plugin.settings.allowRemoteImages === true).then(() => {
				// 渲染完成才知道真实高度，重新贴一次锚点，避免长批注出屏
				if (pop.isConnected) this.placeAnnPopup(pop, hostX, hostY);
			});
		} else {
			const MAX_CHARS = 120;
			const isLong = comment.length > MAX_CHARS;
			let expanded = false;
			content.setText(isLong ? comment.slice(0, MAX_CHARS) + '...' : comment);
			if (isLong) {
				const hint = pop.createDiv('fleur-epub-annview-toggle');
				hint.setText('展开全文 ›');
				hint.addEventListener('click', (e) => {
					e.stopPropagation();
					expanded = !expanded;
					content.setText(expanded ? comment : comment.slice(0, MAX_CHARS) + '...');
					hint.setText(expanded ? '收起 ▲' : '展开全文 ›');
				});
			}
		}

		// 底部操作行：编辑批注 / 清除高亮与批注（与移动端批注卡、FleurPDF 气泡一致）。
		// 常驻可见（不大面积 hover 才现形），低对比图标；气泡限高时内容区自己滚动，这行始终在底部。
		pop.addClass('is-actionable');
		const actions = pop.createDiv('fleur-epub-annview-actions');
		const editBtn = actions.createEl('button', 'fleur-epub-annview-action');
		editBtn.title = '编辑批注';
		editBtn.setAttribute('aria-label', '编辑批注');
		setIcon(editBtn, 'pencil');
		editBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.showAnnotationEditor(ann, hostX, hostY, quoteText);
		});
		const delBtn = actions.createEl('button', 'fleur-epub-annview-action is-danger');
		delBtn.title = '清除高亮与批注';
		delBtn.setAttribute('aria-label', '清除高亮与批注');
		setIcon(delBtn, 'trash-2');
		delBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.hideAnnPopup();
			void this.deleteAnnotation(ann);
		});

		this.mountAnnPopupClose(pop);
		this.placeAnnPopup(pop, hostX, hostY);
	}

	/**
	 * 弹窗定位：统一贴批注文本旁（放不下翻到上方）；不记忆拖拽位置，每次打开都重新定位。
	 * 移动端按「可见带」落位——软键盘弹出后可见带被压缩，弹窗改为贴键盘上沿，
	 * 保证输入框与按钮行始终可见（微信读书式）；高度超出可见带时内部滚动。
	 */
	private placeAnnPopup(pop: HTMLElement, hostX: number, hostY: number): void {
		this.annPopupAnchor = { x: hostX, y: hostY };
		pop.setCssStyles({ visibility: 'hidden' });
		window.requestAnimationFrame(() => {
			if (!pop.isConnected) return;
			const bw = pop.offsetWidth;
			const vv = window.visualViewport;
			const bandTop = Math.max(8, (vv?.offsetTop ?? 0) + 8);
			const bandBottom = this.visibleBandBottom() - 8;
			const inner = Math.max(120, bandBottom - bandTop);
			// 可见带装不下时压缩文本域（域内滚动），按钮行始终可见
			const ta = pop.querySelector<HTMLTextAreaElement>('textarea');
			ta?.style.removeProperty('max-height');
			let bh = pop.offsetHeight;
			if (bh > inner && ta) {
				const h = Math.max(64, ta.offsetHeight - (bh - inner) - 6);
				ta.style.maxHeight = `${Math.round(h)}px`;
				bh = pop.offsetHeight;
			}
			const left = Math.max(8, Math.min(hostX - bw / 2, window.innerWidth - bw - 8));
			let top = hostY + 14;
			if (top + bh > bandBottom) top = hostY - bh - 14;
			if (top < bandTop || top + bh > bandBottom) top = bandBottom - bh;
			top = Math.max(bandTop, top);
			pop.setCssStyles({ left: `${left}px`, top: `${Math.round(top)}px`, visibility: '' });
		});
	}

	/**
	 * 书内链接接管（微信读书式脚注弹卡）：
	 * 分级识别脚注 → 弹脚注内容卡；其余链接保持跳转。
	 * 任何环节失败都退回 goTo——最坏情况等于旧版行为。
	 */
	private async handleBookLink(a: HTMLElement | null | undefined, href: string | undefined): Promise<void> {
		if (!href) return;
		const trace = (msg: string) => console.debug(`[FleurEPUB link] ${msg}`);
		try {
			const view = this.foliateView;
			const book = view?.book;
			if (!view || !book?.resolveHref) return void view?.goTo(href);
			const resolved = book.resolveHref(href);
			if (!resolved || typeof resolved.index !== 'number') {
				trace(`${href} → jump（resolveHref 失败）`);
				return void view.goTo(href);
			}
			const { index, anchor } = resolved;

			// 目标元素：同章用 live doc（即时、免解析），跨章用 createDocument 离线解析
			const epoch = this.bookEpoch;
			const live = (view.renderer?.getContents?.() ?? []).find((c: { index?: number }) => c.index === index);
			const doc: Document | null = (live?.doc as Document | undefined) ?? await this.getSectionDoc(index);
			if (epoch !== this.bookEpoch) return; // 等待离线章节期间已切书：放弃本次弹卡
			let el: Element | null | undefined = doc ? anchor?.(doc) : null;
			// 兜底：folio 的 getHTMLFragment 只认 id，部分书用 name 属性锚点
			if (!el && doc && href.includes('#')) {
				const hash = decodeURIComponent(href.split('#')[1] ?? '');
				if (hash) el = doc.getElementById(hash) ?? doc.querySelector(`[name="${CSS.escape(hash)}"]`);
			}
			if (!el) {
				trace(`${href} → jump（目标元素未找到）`);
				return void view.goTo(href);
			}

			// 目标锚归一化（calibre / KindleGen 的空锚、序号锚提升到所在块；规则见 footnote-core）
			const target = normalizeFootnoteTarget(el);

			// 方向判定：注释里的回链（→ 正文）不是注码，弹卡会把正文当注释内容弹出来
			if (isBackReference(a, target)) {
				trace(`${href} → jump（回链）`);
				return void view.goTo(href);
			}

			// 分级识别脚注（标准标记 → class → 结构启发式）
			if (!isFootnoteLink(a, target)) {
				trace(`${href} → jump（非脚注链接）`);
				return void view.goTo(href);
			}

			const text = extractFootnoteText(target, a?.textContent ?? '');
			if (!text) {
				trace(`${href} → jump（脚注内容为空）`);
				return void view.goTo(href);
			}

			// 卡片锚定引用处：取引用元素在宿主坐标的位置（iframe 内 rect → 宿主坐标）
			let host = this.lastMouseHost;
			try {
				const rect = a?.getBoundingClientRect?.();
				if (a?.ownerDocument && rect) host = this.toHostCoords(a.ownerDocument, rect.left, rect.bottom);
			} catch { /* 忽略，退回鼠标位置 */ }
			trace(`${href} → 弹卡`);
			this.showFootnoteCard(text, href, host);
		} catch (err) {
			trace(`${href} → jump（异常 ${err instanceof Error ? err.message : err}）`);
			this.foliateView?.goTo(href);
		}
	}

	/** 脚注卡片（微信读书式）：标题 + 可滚动内容 + 「查看脚注位置」跳转（长尾注兜底） */
	private showFootnoteCard(text: string, href: string, host: { x: number; y: number }): void {
		this.hideSelectionToolbar();
		this.hideAnnPopup();
		const pop = document.body.createDiv('fleur-epub-annview fleur-epub-fnview');
		this.annPopup = pop;
		pop.createDiv('fleur-epub-fnview-head').setText('脚注');
		pop.createDiv('fleur-epub-fnview-body').setText(text);
		const jump = pop.createEl('button', 'fleur-epub-fnview-jump');
		jump.setText('查看脚注位置 ›');
		jump.addEventListener('click', (ev) => {
			ev.stopPropagation();
			this.hideAnnPopup();
			void this.foliateView?.goTo(href);
		});
		this.mountAnnPopupClose(pop);
		this.placeAnnPopup(pop, host.x, host.y);
	}

	/** 全局关闭：点击卡片外部或按 Esc（同一时刻只显示一个弹窗） */
	private mountAnnPopupClose(pop: HTMLElement): void {
		// 记录弹出时间：relocate 监听在宽限期内不闪掉刚弹出的弹窗
		this.annPopupShownAt = Date.now();
		const outside = (e: MouseEvent) => {
			if (!pop.contains(e.target as Node)) this.hideAnnPopup();
		};
		const esc = (e: KeyboardEvent) => {
			if (e.key === 'Escape') this.hideAnnPopup();
		};
		this.annPopupClose = () => {
			document.removeEventListener('mousedown', outside, true);
			document.removeEventListener('keydown', esc, true);
		};
		window.setTimeout(() => {
			document.addEventListener('mousedown', outside, true);
			document.addEventListener('keydown', esc, true);
		}, 0);
	}

	private hideAnnPopup(): void {
		if (this.annPopupClose) {
			this.annPopupClose();
			this.annPopupClose = null;
		}
		if (this.annPopup) {
			this.annPopup.remove();
			this.annPopup = null;
		}
		this.annPopupAnchor = null;
	}

	// ════════ 侧边栏联动 API（M3）：目录 / 定位 / 检索 ════════

	/** 当前阅读进度百分比（移动端进度 sheet 用） */
	getCurrentPercent(): number | null {
		const p = this.bookData?.progress?.percent;
		return typeof p === 'number' ? p : null;
	}

	/** 移动端工具栏 AI：自由问答面板（不依赖选段，与划词「AI 解释」互补） */
	openAIAsk(): void {
		new AIChatPanel(this.plugin, '', 'ask').open();
	}

	/** 导出当前书全部批注为 Markdown 笔记（移动端批注 sheet 入口；与桌面书架共用实现） */
	exportAnnotations(): void {
		void exportAnnotationsToNote(this.plugin, this);
	}

	/** 按全书比例跳转（移动端进度 slider 用，foliate goToFraction） */
	async goToFraction(frac: number): Promise<void> {
		const view = this.foliateView;
		if (!view || typeof view.goToFraction !== 'function') return;
		try {
			await view.goToFraction(Math.max(0, Math.min(1, frac)));
		} catch (err) {
			console.warn('[FleurEPUB] 比例跳转失败', err);
		}
	}

	/** 移动端底部工具栏「设置」入口：复用桌面 Aa 外观面板（定位自适应上/下方） */
	openAppearancePanelFrom(anchor: HTMLElement): void {
		this.toggleAppearancePanel(anchor);
	}

	/** 是否已加载书（侧边栏判断当前是否处于书模式） */
	isBookLoaded(): boolean {
		return !!this.foliateView && !!this.bookData;
	}

	/** 当前已加载书的 vault 路径（侧边栏判断点击的是否为正在读的书） */
	getLoadedFilePath(): string | null {
		return this.loadedPath;
	}

	/** 书内目录（扁平化，含层级深度） */
	getTOC(): { label: string; href: string; depth: number }[] {
		const out: { label: string; href: string; depth: number }[] = [];
		const walk = (items: any[], depth: number) => {
			for (const it of items ?? []) {
				if (it?.href) {
					out.push({ label: String(it.label ?? '').trim(), href: it.href, depth });
				}
				walk(it?.subitems ?? [], depth + 1);
			}
		};
		walk(this.foliateView?.book?.toc ?? [], 0);
		return out;
	}

	/** 跳转到目录项 / 检索结果（href 或 CFI 均可） */
	async goToTarget(target: string): Promise<void> {
		try {
			await this.foliateView?.goTo(target);
		} catch (err) {
			console.warn('[FleurEPUB] 跳转失败', err);
		}
	}

	/** 全部标注（侧边栏批注 tab、导出笔记）—— 已过滤墓碑 */
	getAnnotations(): EpubAnnotation[] {
		return liveAnnotations(this.bookData?.annotations);
	}

	/** 在现存标注里按条件查一条（自动跳过墓碑：删掉的批注不该再被点开/编辑） */
	private findLiveAnnotation(pred: (a: EpubAnnotation) => boolean): EpubAnnotation | undefined {
		return this.bookData?.annotations.find((x) => !isAnnotationDeleted(x) && pred(x));
	}

	/** 更新批注文字（侧边栏内联编辑 / AI 生成批注共用；comment 为 undefined 表示清除） */
	async updateAnnotationComment(id: string, comment: string | undefined): Promise<void> {
		const ann = this.bookData?.annotations.find((x) => x.id === id && !isAnnotationDeleted(x));
		if (!ann) return;
		ann.comment = comment;
		// 刷新 updatedAt，否则合并时这条改动会被判为「更旧」而丢掉
		ann.updatedAt = Date.now();
		this.saveBookData();
		this.plugin.notifyAnnotationsChanged();
	}

	/** 一键擦除标注（侧边栏与右键共用） */
	async eraseAnnotation(ann: EpubAnnotation): Promise<void> {
		await this.deleteAnnotation(ann);
	}

	/** 定位到标注：跳转、闪烁提示位置并弹批注卡片（foliate showAnnotation → show-annotation 事件） */
	async locateAnnotation(cfi: string): Promise<void> {
		try {
			// 移动端：定位触发的 show-annotation 只闪位置，不弹 action sheet
			this.locating = true;
			await this.foliateView?.showAnnotation({ value: cfi });
			const ann = this.findLiveAnnotation((x) => x.cfi === cfi);
			if (ann) this.flashAnnotation(ann);
		} catch (err) {
			console.warn('[FleurEPUB] 标注定位失败', err);
		} finally {
			window.setTimeout(() => {
				this.locating = false;
			}, 400);
		}
	}

	/**
	 * 定位闪烁：反复以醒目红色重绘 3 次，最后恢复原色。
	 * foliate addAnnotation 同 key 重绘即替换，无需触碰 overlayer 内部。
	 */
	private flashAnnotation(ann: EpubAnnotation): void {
		const base = { value: ann.cfi, ...ann };
		let n = 0;
		const tick = () => {
			if (!this.foliateView) return;
			const flashOn = n % 2 === 0;
			void this.foliateView
				.addAnnotation({ ...base, color: flashOn ? 'pink' : ann.color })
				.catch(() => {});
			if (++n < 6) window.setTimeout(tick, 360);
		};
		tick();
	}

	/** 全书检索：逐条回调（label 章节名 / excerpt 摘录 / cfi 定位），进度回调可选 */
	async runSearch(
		query: string,
		onResult: (label: string, excerpt: string, cfi: string) => void,
		onProgress?: (p: number) => void,
	): Promise<void> {
		const view = this.foliateView;
		if (!view || !query.trim()) return;
		view.clearSearch();
		const iter = view.search({
			query,
			matchCase: false,
			matchDiacritics: false,
			matchWholeWords: false,
		});
		for await (const r of iter) {
			if (r === 'done') break;
			if (typeof r?.progress === 'number') onProgress?.(r.progress);
			if (r?.subitems) {
				for (const item of r.subitems) onResult(r.label ?? '', item.excerpt, item.cfi);
			} else if (r?.cfi) {
				onResult('', r.excerpt, r.cfi);
			}
		}
	}

	/** 清除检索高亮与结果 */
	clearBookSearch(): void {
		try {
			this.foliateView?.clearSearch();
		} catch { /* 忽略 */ }
	}

	/**
	 * 重挂全部标注：等待目标章节的 overlayer 就绪后再执行。
	 * foliate 的 load 事件（paginator afterLoad）先于 create-overlayer 派发、
	 * 更先于 renderer.#view 切换，load 时机挂载会被 #getOverlayer 静默丢弃。
	 * addAnnotation 内部按当前 section 过滤，非当前章节自动跳过，全量重挂开销可忽略。
	 */
	private remountAnnotationsWhenReady(view: any, index: number | null): void {
		if (this.annMountTimer !== null) {
			window.clearTimeout(this.annMountTimer);
			this.annMountTimer = null;
		}
		let tries = 0;
		const attempt = () => {
			this.annMountTimer = null;
			if (!this.bookData || this.foliateView !== view) return;
			const contents = view.renderer?.getContents?.() ?? [];
			const ready = contents.some((c: any) => c.overlayer && (index === null || c.index === index));
			if (!ready && tries++ < 50) {
				// overlayer 未就绪（章节文档尚未完成渲染），40ms 后重试
				this.annMountTimer = window.setTimeout(attempt, 40);
				return;
			}
			// 墓碑必须排除：删掉的批注若仍被挂上，会「删完又出现」
			for (const a of liveAnnotations(this.bookData.annotations)) {
				void view.addAnnotation({ value: a.cfi, ...a }).catch(() => {});
			}
		};
		attempt();
	}

	private scheduleSaveProgress(cfi?: string, percent?: number): void {
		if (!this.bookData) return;
		if (cfi) this.bookData.progress.cfi = cfi;
		if (typeof percent === 'number') this.bookData.progress.percent = percent;
		this.bookData.progress.updatedAt = Date.now();
		if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = null;
			// 翻页只写 progress 域（几十字节）：绝不碰主文件，批注因此永不被翻页重写
			if (this.bookData) void this.plugin.bookStore.save(this.bookData, 'progress');
		}, 800);
	}

	/**
	 * 清空按书隔离的缓存并推进书籍代际：
	 * 同一 leaf 换书时 ReaderView 实例会复用，离线章节文档（fnDocCache）与旧批注引文缓存
	 * （annQuoteCache）若不清空，下一本书的批注清洗会命中上一本书的文档/文本。
	 * epoch 递增后，切书前已在途的异步解析结果不得再写回缓存或界面。
	 */
	private resetBookScopedState(): void {
		this.bookEpoch++;
		this.fnDocCache.clear();
		this.annQuoteCache.clear();
		this.locationResolver = null;
		this.annLocationCache.clear();
		this.selSnapshot = '';
		this.selSnapshotClean = '';
	}

	private async teardownBook(): Promise<void> {
		this.resetBookScopedState();
		if (this.saveTimer !== null) {
			window.clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		// 停掉翻译引擎（中止在途请求）
		this.translator?.setActive(false);
		this.translator = null;
		this.renderTranslateState();
		if (this.annMountTimer !== null) {
			window.clearTimeout(this.annMountTimer);
			this.annMountTimer = null;
		}
		if (this.bookData) {
			this.notifyCorrupt(await this.plugin.bookStore.save(this.bookData));
			this.bookData = null;
		}
		try {
			// foliate-view 的 View 只有 close()（销毁 renderer 并移除元素），没有 destroy()；
			// 之前只调 destroy?.() 是静默 no-op，paginator 从未销毁，关书后布局变化仍会
			// 触发 render → columnize 读到 null documentElement（连弹 err toast 的根因）
			this.foliateView?.close?.();
			await this.foliateView?.destroy?.();
		} catch { /* 忽略销毁异常 */ }
		this.foliateView = null;
		this.loadedPath = null;
		this.hideSelectionToolbar();
		this.hideAnnPopup();
	}

	async onClose(): Promise<void> {
		this.setImmersive(false);
		this.setReaderFocus(false);
		this.cancelBarHide();
		this.vvCleanup?.();
		this.vvCleanup = null;
		if (this.leafChangeRef) {
			this.app.workspace.offref(this.leafChangeRef);
			this.leafChangeRef = null;
		}
		this.ttsModal?.close();
		this.ttsModal = null;
		this.ttsUnsub?.();
		this.ttsUnsub = null;
		this.tts?.destroy();
		this.tts = null;
		this.wordwise.detach();
		this._wordwise = null;
		this.chapterDoc = null;
		await this.teardownBook();
		this.chrome?.destroy();
		this.chrome = null;
		this.contentEl.empty();
	}
}
