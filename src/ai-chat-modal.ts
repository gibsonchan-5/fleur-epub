/**
 * AI 对话浮动面板 — 打开即自解释，支持多轮追问
 * 直接浮在 PDF 上方，可拖拽移动、可调整尺寸
 */
import { Notice, MarkdownRenderer } from 'obsidian';
import type FleurEpubPlugin from './main';
import { AIService } from './ai-service';
import { resolveSystemPrompt, resolveAskHint } from './ai-prompts';
import { isMobileUI } from './platform';
import { blockRemoteImagesInDom, escapeHtmlText, sanitizeExportFileName, sanitizeVaultFolder, stripRemoteMarkdownImages } from './text-utils';

/** 创建展开图标（收起态，向上展开为大对话视图） */
function createExpandIcon(container: Node): void {
  const svg = createSvgEl(container, 'svg', {
    width: '16', height: '16', viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  });
  createSvgEl(svg, 'polyline', { points: '18 15 12 9 6 15' });
}

/** 创建收起图标（展开态，向下收为轻量卡片） */
function createCollapseIcon(container: Node): void {
  const svg = createSvgEl(container, 'svg', {
    width: '16', height: '16', viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  });
  createSvgEl(svg, 'polyline', { points: '6 9 12 15 18 9' });
}

/** Create an SVG element (SVG tags aren't in HTMLElementTagNameMap, so createElementNS is required) */
function createSvgEl(parent: Node, tag: string, attrs?: Record<string, string>): SVGElement {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
  }
  if (tag === 'svg') {
    // 主题免疫：部分主题（如部分安卓平板环境遇到的）用 button svg 规则清掉描边，
    // 表现为发送/停止/展开按钮成空白方块（其它平台同代码正常）。svg 的 stroke="currentColor"
    // 只是表现属性，优先级最低；描边/填充/线宽的 important 锁改由 styles.css 的
    // .fleur-epub-ai-icon 承担。注意 `!important` 之间按特异性决胜，所以那边的类名
    // 故意重复三次（(0,3,0)）——实测可压过主题的 (0,1,2)/(0,2,2) 写法（含带 important 的），
    // 只输给「特异性 ≥ (0,3,2) 且带 important」的极端规则；多套主题实测零命中。
    // 线宽逐图标不同，用 CSS 自定义属性从代码侧传入，规则本身仍带 important。
    el.addClass('fleur-epub-ai-icon');
    const sw = attrs?.['stroke-width'];
    if (sw) el.setCssProps({ '--fleur-epub-ai-icon-stroke-width': sw });
  }
  parent.appendChild(el);
  return el;
}

/** 创建发送图标 SVG */
function createSendIcon(container: Node): void {
  const svg = createSvgEl(container, 'svg', {
    width: '18', height: '18', viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  });
  createSvgEl(svg, 'line', { x1: '22', y1: '2', x2: '11', y2: '13' });
  createSvgEl(svg, 'polygon', { points: '22 2 15 22 11 13 2 9 22 2' });
}

/** 创建停止图标 SVG */
function createStopIcon(container: Node): void {
  const svg = createSvgEl(container, 'svg', {
    width: '18', height: '18', viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  });
  createSvgEl(svg, 'rect', { x: '6', y: '6', width: '12', height: '12', rx: '1' });
}

/** 安全地将 HTML 字符串渲染到元素中（用 DOMParser 解析后搬运节点，不使用危险的 HTML 注入赋值） */
function safeSetHTML(el: HTMLElement, html: string): void {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  el.empty();
  while (doc.body.firstChild) {
    el.appendChild(doc.body.firstChild);
  }
}

export class AIChatPanel {
  private panelEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private followUpInput: HTMLTextAreaElement | null = null;
  private sendBtn: HTMLButtonElement | null = null;
  private clickOutsideHandler: ((e: MouseEvent) => void) | null = null;

  private chatHistory: { role: string; content: string }[] = [];
  private rawMarkdown = '';
  private initialSent = false;
  /** 最后一轮 AI 回答的 DOM 引用（用于"重新生成"） */
  private lastResponseEl: HTMLElement | null = null;
  private lastActionsEl: HTMLElement | null = null;

  // ─── 流式中断 ───
  private abortController: AbortController | null = null;
  private isStreaming = false;

  // ─── 拖拽 & 缩放状态 ───
  private isDragging = false;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  private isResizing = false;

  // ─── 位置记忆 ───
  private static readonly POS_KEY = 'fleur-epub-ai-panel-pos';
  // ─── 移动端贴选区定位（AI 解释 / 翻译） ───
  /** 选区在宿主视口中的矩形（缺尺寸时按点锚处理） */
  private anchor: { x: number; y: number; width: number; height: number } | null = null;
  /** 移动端由脚本接管浮层定位（贴选区或拖拽记忆位）；false = CSS 默认底部卡片 */
  private mobileAnchored = false;
  private anchorViewportCleanup: (() => void) | null = null;
  /** 移动端自由位置（用户拖拽后 / 上次拖拽记忆）：优先于贴选区与底部卡片 */
  private mobileFreePos: { left: number; top: number; width?: number } | null = null;
  /** 移动端拖拽中的 window 监听清理函数 */
  private mobileDragCleanup: (() => void) | null = null;
  private static getSavedPos(plugin: FleurEpubPlugin): { left: number; top: number } | null {
    try {
      const pos = plugin.settings.aiPanelPos;
      if (!pos) return null;
      if (typeof pos.left === 'number' && typeof pos.top === 'number' &&
          pos.left >= 0 && pos.left < window.innerWidth - 100 &&
          pos.top >= 0 && pos.top < window.innerHeight - 100) {
        return { left: pos.left, top: pos.top };
      }
    } catch { /* ignore */ }
    return null;
  }
  private static savePos(plugin: FleurEpubPlugin, left: number, top: number) {
    try {
      plugin.settings.aiPanelPos = { left, top };
      void plugin.saveSettings();
    } catch { /* ignore */ }
  }
  /** 移动端拖拽位置记忆（与桌面 aiPanelPos 分开存储，互不影响） */
  private static getSavedMobilePos(plugin: FleurEpubPlugin): { left: number; top: number; width?: number } | null {
    try {
      const pos = plugin.settings.aiPanelPosMobile;
      if (!pos || !Number.isFinite(pos.left) || !Number.isFinite(pos.top)) return null;
      const width = typeof pos.width === 'number' && Number.isFinite(pos.width) && pos.width > 0 ? pos.width : undefined;
      return { left: pos.left, top: pos.top, width };
    } catch { /* ignore */ }
    return null;
  }
  private static saveMobilePos(plugin: FleurEpubPlugin, pos: { left: number; top: number; width?: number }) {
    try {
      plugin.settings.aiPanelPosMobile = pos;
      void plugin.saveSettings();
    } catch { /* ignore */ }
  }

  constructor(
    private plugin: FleurEpubPlugin,
    private selectedText: string,
    private mode: 'explain' | 'translate' | 'ask' = 'explain',
    /** 选段解释模式下由 reader-view 注入：把 AI 回答写为当前选段上的批注 */
    private onSaveAnnotation?: (comment: string) => Promise<boolean>
  ) {}

  /**
   * @param anchorX / anchorY 选区（或点击点）在宿主视口中的左上角坐标
   * @param anchorSize 选区尺寸：移动端据此把面板贴在选区上/下方并横向居中
   */
  open(anchorX?: number, anchorY?: number, anchorSize?: { width: number; height: number }) {
    if (this.panelEl) this.close();
    this.anchor = anchorX !== undefined && anchorY !== undefined
      ? { x: anchorX, y: anchorY, width: anchorSize?.width ?? 0, height: anchorSize?.height ?? 0 }
      : null;
    this.buildPanel(anchorX, anchorY);
    window.requestAnimationFrame(() => {
      if (this.mode === 'ask') {
        // 自由问答模式：不预填选段、不自动发送，直接等用户提问
        this.enterAskMode();
      } else {
        void this.sendInitial();
      }
    });
  }

  /** 自由问答模式（工具栏 AI 入口）：系统提示词就位，聚焦输入框等待提问 */
  private enterAskMode() {
    // 与解释模式同一套角色设定（跟随提示词模式设置），但没有预填选段
    if (this.chatHistory.length === 0) {
      let systemPrompt = resolveSystemPrompt(
        this.plugin.settings.promptPreset,
        this.plugin.settings.customPrompts
      );
      systemPrompt += '回答时使用 Markdown 格式，标题用 ## 或 ###，重点加粗。';
      this.chatHistory = [{ role: 'system', content: systemPrompt }];
    }
    if (this.followUpInput) {
      this.followUpInput.placeholder = '向阅读助手提问…';
      // 移动端不自动聚焦：平板上 focus 会立即弹出系统键盘，盖住卡片
      if (!isMobileUI(this.plugin)) this.followUpInput.focus();
    }
    if (this.bodyEl && !this.bodyEl.hasChildNodes()) {
      const hint = this.bodyEl.createDiv();
      hint.addClass('fleur-ai-ask-hint');
      hint.setText('直接输入问题：可询问书中内容、前文情节或相关背景知识。');
    }
  }

  close() {
    // 如果有正在进行的流式请求，先中断
    this.abortStream();
    this.mobileDragCleanup?.();
    this.mobileDragCleanup = null;
    this.unbindMobileAnchorLayout();
    this.anchor = null;
    this.mobileAnchored = false;
    this.mobileFreePos = null;
    if (this.clickOutsideHandler) {
      document.removeEventListener('mousedown', this.clickOutsideHandler);
      this.clickOutsideHandler = null;
    }
    if (this.panelEl) {
      this.panelEl.remove();
      this.panelEl = null;
    }
  }

  /** 中断当前流式请求 */
  private abortStream() {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.isStreaming) {
      this.isStreaming = false;
      this.updateSendButton();
    }
  }

  // ─── 构建面板 ───

  private buildPanel(anchorX?: number, anchorY?: number) {
    this.panelEl = document.body.createDiv();
    this.panelEl.addClass('fleur-ai-panel');
    const mobile = isMobileUI(this.plugin);
    if (mobile) this.panelEl.addClass('fleur-ai-panel--mobile');
    // 移动端定位优先级：上次拖拽记忆 > 贴选区（AI 解释 / 翻译 / 查词 AI 详解）> 底部卡片（工具栏自由问答）。
    // 有位置记忆或选区锚点时由脚本接管定位（--anchored 浮层形态）；否则保持纯 CSS 底部卡片。
    this.mobileFreePos = null;
    this.mobileAnchored = false;
    if (mobile) {
      const savedMobile = AIChatPanel.getSavedMobilePos(this.plugin);
      if (savedMobile) {
        this.mobileFreePos = savedMobile;
        this.mobileAnchored = true;
      } else if (this.anchor !== null) {
        this.mobileAnchored = true;
      }
      if (this.mobileAnchored) this.panelEl.addClass('fleur-ai-panel--anchored');
    }

    // 定位：桌面 = 已保存位置 > 鼠标坐标 > CSS 默认；移动端由脚本计算（见 applyMobilePanelLayout）
    if (!mobile) {
      const saved = AIChatPanel.getSavedPos(this.plugin);
      if (saved) {
        this.panelEl.setCssStyles({ right: '', left: saved.left + 'px', top: saved.top + 'px' });
      } else if (anchorX !== undefined && anchorY !== undefined) {
        const panelWidth = 440;
        const panelHeight = 560;
        const left = anchorX + panelWidth + 20 < window.innerWidth
          ? anchorX + 20
          : Math.max(20, anchorX - panelWidth - 20);
        const top = anchorY + panelHeight + 20 < window.innerHeight
          ? anchorY + 20
          : Math.max(20, anchorY - panelHeight - 20);
        this.panelEl.setCssStyles({ right: '', left: left + 'px', top: top + 'px' });
      }
    }

    // 点击外部关闭
    this.clickOutsideHandler = (e: MouseEvent) => {
      if (this.panelEl && !this.panelEl.contains(e.target as Node)) {
        this.close();
      }
    };
    window.setTimeout(() => document.addEventListener('mousedown', this.clickOutsideHandler!), 50);

    // ─ 标题栏（桌面：整条标题栏拖拽；移动端：顶部隐藏手柄拖拽） ──
    const header = this.panelEl.createDiv();
    header.addClass('fleur-ai-header');
    if (!mobile) header.addEventListener('mousedown', (e) => this.onDragStart(e));

    // 移动端顶部隐藏拖拽手柄：透明覆盖标题栏左侧（避开右侧展开/关闭按钮），
    // 按住拖动即可移动面板；松手后位置写入 aiPanelPosMobile，下次直接出现在该位置。
    if (mobile) {
      const dragHandle = header.createDiv();
      dragHandle.addClass('fleur-ai-drag-handle');
      dragHandle.setAttribute('aria-hidden', 'true');
      dragHandle.addEventListener('pointerdown', (e) => this.onMobileDragStart(e));
    }

    const title = header.createSpan();
    title.addClass('fleur-ai-title');
    title.setText('阅读助手');

    // 移动端：展开/收起按钮（轻量卡片 ↔ 大半屏对话，微信读书式两级形态）
    if (mobile) {
      const expandBtn = header.createEl('button');
      expandBtn.addClass('fleur-ai-expand-btn');
      expandBtn.setAttribute('aria-label', '展开对话');
      createExpandIcon(expandBtn);
      expandBtn.addEventListener('click', () => {
        const el = this.panelEl;
        if (!el) return;
        const expanded = el.hasClass('is-expanded');
        el.toggleClass('is-expanded', !expanded);
        expandBtn.setAttribute('aria-label', expanded ? '展开对话' : '收起卡片');
        expandBtn.empty();
        if (expanded) createExpandIcon(expandBtn);
        else createCollapseIcon(expandBtn);
        // 贴选区形态：展开/收起只改高度上限，面板朝远离选区的方向伸缩
        // 贴选区 / 自由拖拽位：展开/收起只改高度上限，面板保持原锚点或拖拽位置
        if (this.mobileAnchored) this.applyMobilePanelLayout();
      });
    }

    const closeBtn = header.createEl('button');
    closeBtn.addClass('fleur-ai-close-btn');
    closeBtn.setText('×');
    closeBtn.addEventListener('click', () => this.close());

    // ── 内容区（唯一滚动区） ──
    this.bodyEl = this.panelEl.createDiv();
    this.bodyEl.addClass('fleur-ai-body');

    // ── 底部输入区 ──
    const footer = this.panelEl.createDiv();
    footer.addClass('fleur-ai-footer');

    this.followUpInput = footer.createEl('textarea');
    this.followUpInput.addClass('fleur-ai-input');
    this.followUpInput.placeholder = '继续追问…';
    this.followUpInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        void this.sendFollowUp();
      }
    });

    this.sendBtn = footer.createEl('button');
    this.sendBtn.addClass('fleur-ai-send-btn');
    createSendIcon(this.sendBtn);
    this.sendBtn.addEventListener('click', () => this.onSendOrAbort());

    // ── 右下角尺寸调整手柄（仅桌面；移动端以展开/收起替代缩放） ──
    if (!mobile) {
      const resizeHandle = this.panelEl.createDiv();
      resizeHandle.addClass('fleur-ai-resize-handle');
      resizeHandle.addEventListener('mousedown', (e) => this.onResizeStart(e));
    }

    // 贴选区形态：面板已建好（宽度由 CSS 确定），立刻落位并随视口变化重算
    if (this.mobileAnchored) this.bindMobileAnchorLayout();
  }

  // ─── 移动端贴选区定位（AI 解释 / 翻译） ───

  /** 绑定视口变化：旋转屏幕 / 软键盘弹起时重新夹取位置，避免面板跑出屏幕 */
  private bindMobileAnchorLayout() {
    this.applyMobilePanelLayout();
    const relayout = () => this.applyMobilePanelLayout();
    window.addEventListener('resize', relayout);
    window.addEventListener('orientationchange', relayout);
    window.visualViewport?.addEventListener('resize', relayout);
    this.anchorViewportCleanup = () => {
      window.removeEventListener('resize', relayout);
      window.removeEventListener('orientationchange', relayout);
      window.visualViewport?.removeEventListener('resize', relayout);
    };
  }

  /** 拖拽开始时若此前没有绑定视口监听（如底部卡片形态），按需补上 */
  private ensureMobileLayoutBinding() {
    if (!this.anchorViewportCleanup) this.bindMobileAnchorLayout();
  }

  private unbindMobileAnchorLayout() {
    this.anchorViewportCleanup?.();
    this.anchorViewportCleanup = null;
  }

  /**
   * 移动端面板定位总入口（贴选区 / 拖拽记忆自由位二选一）：
   * - 有 mobileFreePos（拖拽后或上次记忆）→ 按自由位摆放，夹进视口；
   * - 否则按选区锚点摆放：优先选区下方，下方不够一个可读卡片就换上方
   *   （两侧都不够时取空间大的一侧），横向以选区中心对齐并夹在视口内。
   *   高度上限按所在侧可用空间收窄；放在上方时以 bottom 定位，展开时向上长，
   *   放在下方时以 top 定位，展开时向下长——始终不压住选中文字。
   *   两侧都挤不下（极端小视口，或视口变化后选区已在屏幕外）时退回底部卡片形态。
   */
  private applyMobilePanelLayout() {
    const el = this.panelEl;
    if (!el || !this.mobileAnchored) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cs = window.getComputedStyle(el);
    const safeTop = this.readCssPx(cs, '--fleur-ai-safe-top');
    const safeRight = this.readCssPx(cs, '--fleur-ai-safe-right');
    const safeBottom = this.readCssPx(cs, '--fleur-ai-safe-bottom');
    const safeLeft = this.readCssPx(cs, '--fleur-ai-safe-left');
    const margin = 8;
    const gap = 10;
    // 低于这个高度卡片只剩标题栏，无法阅读：宁可退回底部抽屉
    const minSpace = 140;
    const topLimit = safeTop + margin;
    const bottomLimit = vh - safeBottom - margin;

    if (this.mobileFreePos) {
      this.applyMobileFreeLayout(el, vw, vh, topLimit, bottomLimit, safeLeft + margin, vw - safeRight - margin, minSpace);
      return;
    }

    const a = this.anchor;
    if (!a) return;

    const anchorInView = a.y + a.height > topLimit && a.y < bottomLimit;
    if (!anchorInView) {
      this.dockMobileBottom();
      return;
    }

    const belowTop = a.y + a.height + gap;
    const aboveBottom = a.y - gap;
    const spaceBelow = bottomLimit - belowTop;
    const spaceAbove = aboveBottom - topLimit;
    const expanded = el.hasClass('is-expanded');
    const cap = expanded ? Math.min(vh * 0.78, 640) : vh * 0.46;
    // 「够用」阈值：手机上约 280px，横屏/矮视口按 40% 视口高折算
    const comfort = Math.min(280, vh * 0.4);
    let placeBelow: boolean;
    if (spaceBelow >= comfort) placeBelow = true;
    else if (spaceAbove >= comfort) placeBelow = false;
    else placeBelow = spaceBelow >= spaceAbove;
    const space = placeBelow ? spaceBelow : spaceAbove;

    if (space < minSpace) {
      this.dockMobileBottom();
      return;
    }

    el.addClass('fleur-ai-panel--anchored');
    const panelWidth = el.offsetWidth;
    const centered = a.x + a.width / 2 - panelWidth / 2;
    const leftMin = safeLeft + margin;
    const leftMax = Math.max(leftMin, vw - safeRight - margin - panelWidth);
    const left = Math.max(leftMin, Math.min(centered, leftMax));
    const maxHeight = Math.max(minSpace, Math.min(cap, space));

    el.setCssStyles({
      left: `${Math.round(left)}px`,
      right: 'auto',
      top: placeBelow ? `${Math.round(belowTop)}px` : 'auto',
      bottom: placeBelow ? 'auto' : `${Math.round(vh - aboveBottom)}px`,
      maxHeight: `${Math.round(maxHeight)}px`,
    });
  }

  /**
   * 自由位置（用户拖拽后 / 上次拖拽记忆）摆放：只夹取 left/top/width 到视口内，
   * 高度上限按底部剩余空间收窄；面板保持 top 定位，展开时向下长。
   */
  private applyMobileFreeLayout(
    el: HTMLElement,
    vw: number,
    vh: number,
    topLimit: number,
    bottomLimit: number,
    leftMin: number,
    rightLimit: number,
    minSpace: number,
  ) {
    const pos = this.mobileFreePos;
    if (!pos) return;
    const expanded = el.hasClass('is-expanded');
    const cap = expanded ? Math.min(vh * 0.78, 640) : vh * 0.46;
    const maxWidth = Math.max(200, rightLimit - leftMin);
    const fallbackW = el.offsetWidth || Math.min(392, vw - 16);
    const requestedW = typeof pos.width === 'number' && Number.isFinite(pos.width) && pos.width > 0 ? pos.width : fallbackW;
    const width = Math.max(Math.min(240, maxWidth), Math.min(requestedW, maxWidth));
    const left = Math.max(leftMin, Math.min(pos.left, Math.max(leftMin, rightLimit - width)));
    const rect = el.getBoundingClientRect();
    const currentH = rect.height > 0 ? rect.height : 220;
    // 尽量保持整张卡片在视口内；视口太矮时贴顶并交给 max-height 滚动
    const topMax = Math.max(topLimit, bottomLimit - Math.max(minSpace, currentH));
    const top = Math.max(topLimit, Math.min(pos.top, topMax));
    const maxHeight = Math.max(minSpace, Math.min(cap, bottomLimit - top));
    // 写回夹取后的值：拖拽落点与视口变化后的保存都以这份为准
    this.mobileFreePos = { left, top, width };
    el.setCssStyles({
      left: `${Math.round(left)}px`,
      right: 'auto',
      top: `${Math.round(top)}px`,
      bottom: 'auto',
      width: `${Math.round(width)}px`,
      maxHeight: `${Math.round(maxHeight)}px`,
    });
  }

  /** 退回底部卡片：清掉贴选区类与内联定位，交还给 CSS 默认规则 */
  private dockMobileBottom() {
    const el = this.panelEl;
    if (!el) return;
    el.removeClass('fleur-ai-panel--anchored');
    el.setCssStyles({ left: '', right: '', top: '', bottom: '', maxHeight: '' });
  }

  // ─── 移动端拖拽（顶部隐藏手柄） ───

  /**
   * 顶部隐藏手柄 pointerdown：按住并移动超过 4px 才进入拖拽（只是点一下不会改变定位/记忆）。
   * 拖拽期间用 window pointermove/up/cancel 监听 + pointer capture，手指滑出面板/屏外仍可拖动；
   * 松手后把位置与宽度写入 aiPanelPosMobile（settings），下次打开优先按该位置显示。
   */
  private onMobileDragStart(e: PointerEvent) {
    const handle = e.currentTarget as HTMLElement | null;
    const el = this.panelEl;
    if (!handle || !el) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    // 同一时刻只保留一套拖拽监听
    this.mobileDragCleanup?.();
    this.mobileDragCleanup = null;

    const startRect = el.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const offsetX = startX - startRect.left;
    const offsetY = startY - startRect.top;
    const pointerId = e.pointerId;
    let moved = false;
    try { handle.setPointerCapture(pointerId); } catch { /* 忽略：window 监听已兜底 */ }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const elNow = this.panelEl;
      if (!elNow) return;
      if (!moved) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
        moved = true;
        // 从贴选区 / 底部卡片切换为自由浮层：按当前实际矩形固定，避免起手跳动
        this.mobileAnchored = true;
        elNow.addClass('fleur-ai-panel--anchored');
        this.mobileFreePos = { left: startRect.left, top: startRect.top, width: startRect.width };
        this.ensureMobileLayoutBinding();
      }
      ev.preventDefault();
      const cs = window.getComputedStyle(elNow);
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const margin = 8;
      const leftMin = this.readCssPx(cs, '--fleur-ai-safe-left') + margin;
      const rightLimit = vw - this.readCssPx(cs, '--fleur-ai-safe-right') - margin;
      const topLimit = this.readCssPx(cs, '--fleur-ai-safe-top') + margin;
      const bottomLimit = vh - this.readCssPx(cs, '--fleur-ai-safe-bottom') - margin;
      const width = startRect.width;
      const height = elNow.getBoundingClientRect().height || startRect.height;
      const left = Math.max(leftMin, Math.min(ev.clientX - offsetX, Math.max(leftMin, rightLimit - width)));
      const topMax = Math.max(topLimit, bottomLimit - Math.max(140, height));
      const top = Math.max(topLimit, Math.min(ev.clientY - offsetY, topMax));
      this.mobileFreePos = { left, top, width };
      this.applyMobilePanelLayout();
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onEnd, true);
      window.removeEventListener('pointercancel', onEnd, true);
      try { handle.releasePointerCapture(pointerId); } catch { /* 忽略 */ }
      this.mobileDragCleanup = null;
    };
    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      cleanup();
      if (moved && this.mobileFreePos) {
        AIChatPanel.saveMobilePos(this.plugin, {
          left: Math.round(this.mobileFreePos.left),
          top: Math.round(this.mobileFreePos.top),
          width: Math.round(this.mobileFreePos.width ?? startRect.width),
        });
      }
    };
    this.mobileDragCleanup = cleanup;
    window.addEventListener('pointermove', onMove, { passive: false, capture: true });
    window.addEventListener('pointerup', onEnd, true);
    window.addEventListener('pointercancel', onEnd, true);
  }

  private readCssPx(cs: CSSStyleDeclaration, prop: string): number {
    const v = Number.parseFloat(cs.getPropertyValue(prop));
    return Number.isFinite(v) ? v : 0;
  }

  // ─── 拖拽移动 ───

  private onDragStart(e: MouseEvent) {
    // 点击关闭按钮时不触发拖拽
    const target = e.target as HTMLElement;
    if (target.closest('button')) return;

    this.isDragging = true;
    const rect = this.panelEl!.getBoundingClientRect();
    this.dragOffsetX = e.clientX - rect.left;
    this.dragOffsetY = e.clientY - rect.top;

    this.panelEl!.setCssStyles({ right: '', left: rect.left + 'px', top: rect.top + 'px' });

    const onDragMove = (ev: MouseEvent) => {
      if (!this.isDragging) return;
      this.panelEl!.setCssStyles({ left: (ev.clientX - this.dragOffsetX) + 'px', top: (ev.clientY - this.dragOffsetY) + 'px' });
    };
    const onDragEnd = () => {
      this.isDragging = false;
      document.removeEventListener('mousemove', onDragMove);
      document.removeEventListener('mouseup', onDragEnd);
      if (this.panelEl) {
        const rect = this.panelEl.getBoundingClientRect();
        void AIChatPanel.savePos(this.plugin, rect.left, rect.top);
      }
    };
    document.addEventListener('mousemove', onDragMove);
    document.addEventListener('mouseup', onDragEnd);
  }

  // ─── 尺寸调整 ───

  private onResizeStart(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    this.isResizing = true;

    const rect = this.panelEl!.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const startWidth = rect.width;
    const startHeight = rect.height;

    const onResizeMove = (ev: MouseEvent) => {
      if (!this.isResizing) return;
      const newWidth = Math.max(320, startWidth + (ev.clientX - startX));
      const newHeight = Math.max(300, startHeight + (ev.clientY - startY));
      this.panelEl!.setCssStyles({ width: newWidth + 'px', height: newHeight + 'px' });
    };
    const onResizeEnd = () => {
      this.isResizing = false;
      document.removeEventListener('mousemove', onResizeMove);
      document.removeEventListener('mouseup', onResizeEnd);
      if (this.panelEl) {
        const rect = this.panelEl.getBoundingClientRect();
        AIChatPanel.savePos(this.plugin, rect.left, rect.top);
      }
    };
    document.addEventListener('mousemove', onResizeMove);
    document.addEventListener('mouseup', onResizeEnd);
  }

  // ─── 对话逻辑 ───

  private async sendInitial() {
    if (this.initialSent) return;
    this.initialSent = true;

    let systemPrompt: string;
    let userMessage: string;

    if (this.mode === 'translate') {
      // 翻译模式：专用角色，保持独立，不跟随「提示词模式」设置
      systemPrompt = '你是一位专业的翻译助手。请将用户提供的文本翻译成中文，保持原文的语义和风格。如果原文已经是中文，则翻译成英文。回答时只给出翻译结果，不需要额外解释。';
      userMessage = `请翻译以下内容：\n\n「${this.selectedText}」`;
    } else {
      // 解释模式：跟随设置里选的「提示词模式」，但作为对话场景不设字数限制
      systemPrompt = resolveSystemPrompt(
        this.plugin.settings.promptPreset,
        this.plugin.settings.customPrompts
      );
      systemPrompt += '回答时使用 Markdown 格式，标题用 ## 或 ###，重点加粗。';
      const hint = resolveAskHint(this.plugin.settings.promptPreset);
      userMessage = `以下是我从文档中选中的内容：\n\n「${this.selectedText}」\n\n${hint}`;
    }

    this.chatHistory = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage }
    ];

    await this.doStream();
  }

  private async sendFollowUp() {
    const question = this.followUpInput?.value.trim();
    if (!question) return;

    this.followUpInput!.disabled = true;
    this.followUpInput!.value = '';

    // 用户问题气泡（右对齐，区分 AI 回答）
    const userBubble = this.bodyEl!.createDiv();
    userBubble.addClass('fleur-ai-user-bubble');
    userBubble.setText(question);

    this.chatHistory.push({ role: 'user', content: question });
    await this.doStream();

    this.followUpInput!.disabled = false;
    // 移动端不自动聚焦，避免平板强制弹键盘
    if (!isMobileUI(this.plugin)) this.followUpInput!.focus();
  }

  /** 发送或中断按钮点击处理 */
  private onSendOrAbort() {
    if (this.isStreaming) {
      this.abortStream();
    } else {
      void this.sendFollowUp();
    }
  }

  /** 更新发送按钮状态（发送/停止图标切换） */
  private updateSendButton() {
    if (!this.sendBtn) return;
    this.sendBtn.empty();
    if (this.isStreaming) {
      createStopIcon(this.sendBtn);
    } else {
      createSendIcon(this.sendBtn);
    }
  }

  /** 执行一次流式请求，在 body 中追加一轮对话 */
  private async doStream() {
    this.rawMarkdown = '';
    this.isStreaming = true;
    const controller = new AbortController();
    this.abortController = controller;
    this.updateSendButton();

    // 每轮对话的容器
    const turnContainer = this.bodyEl!.createDiv();
    turnContainer.addClass('fleur-ai-turn');

    // AI 回答区
    const responseEl = turnContainer.createDiv();
    responseEl.addClass('fleur-ai-response');

    // 操作按钮区
    const actionsEl = turnContainer.createDiv();
    actionsEl.addClass('fleur-ai-actions');

    // 开始流式请求
    const aiService = new AIService(this.plugin);
    const messages = this.chatHistory.map(m => ({
      role: m.role as 'system' | 'user' | 'assistant',
      content: m.content
    }));

    responseEl.addClass('is-visible');

    // 流式过程中 onChunk 回调
    const onChunk = (chunk: string) => {
      this.rawMarkdown += chunk;
      safeSetHTML(responseEl, this.renderStreamingMarkdown(this.rawMarkdown));
      this.scrollToBottom();
    };

    // 流式结束后统一处理
    const onStreamEnd = async (aborted: boolean, errorMsg?: string) => {
      this.isStreaming = false;
      this.abortController = null;
      this.updateSendButton();

      if (errorMsg && !aborted) {
        responseEl.setText(`请求出错：${errorMsg}`);
        responseEl.addClass('error');
      } else if (this.rawMarkdown) {
        // 有内容（正常完成或被中断），完整渲染
        this.chatHistory.push({ role: 'assistant', content: this.rawMarkdown });
        responseEl.empty();
        const sourceFile = this.plugin.app.workspace.getActiveFile();
        await MarkdownRenderer.renderMarkdown(
          this.rawMarkdown,
          responseEl,
          sourceFile?.path ?? '',
          this.plugin
        );
        if (this.plugin.settings.allowRemoteImages !== true) blockRemoteImagesInDom(responseEl);
        this.lastResponseEl = responseEl;
        this.lastActionsEl = actionsEl;
        this.buildActions(actionsEl);
      } else if (!aborted) {
        responseEl.setText('未能获取回复，请检查 API 配置。');
        responseEl.addClass('muted');
      }

      this.scrollToBottom();
      this.followUpInput!.disabled = false;
      // 移动端不自动聚焦，避免平板强制弹键盘
      if (!isMobileUI(this.plugin)) this.followUpInput!.focus();
    };

    await aiService.streamChat(
      messages,
      onChunk,
      () => { void onStreamEnd(false); },
      (error) => { void onStreamEnd(false, error); },
      controller.signal
    );

    // 如果 streamChat 返回后信号已中止（中断时 onDone/onError 均不激发）
    if (controller.signal.aborted) {
      await onStreamEnd(true);
    }
  }

  private scrollToBottom() {
    if (this.bodyEl) {
      window.requestAnimationFrame(() => {
        this.bodyEl!.scrollTop = this.bodyEl!.scrollHeight;
      });
    }
  }

  // ─── 操作按钮 ──

  private buildActions(container: HTMLElement) {
    container.addClass('fleur-ai-actions');
    container.empty();

    // 微信读书式文字胶囊：图标按钮（14px 无文字）在部分主题/移动端几乎不可见，
    // 改为带文字的 chip，桌面与平板都一眼可辨
    const mk = (label: string, title: string, fn: () => void) => {
      const b = container.createEl('button', 'fleur-ai-action-chip');
      b.setText(label);
      b.title = title;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        fn();
      });
      return b;
    };

    // 重新生成
    mk('重新生成', '重新生成本回答', () => { void this.regenerate(); });

    // AI 详解：仅翻译模式（对齐 FleurDict 翻译窗）——对原句做多维度讲解
    if (this.mode === 'translate' && this.selectedText) {
      mk('✨ AI 详解', '对原句进行语法、词汇、用法的详细讲解', () => {
        if (this.isStreaming) return;
        const question = `请对以下句子进行详细讲解：语法结构分析、关键词汇用法、需要注意的语言点，并给出类似结构的例句。\n\n「${this.selectedText}」`;
        // 气泡只显示短标签（原句已在面板顶部展示），完整提示词仅进 chatHistory
        const userBubble = this.bodyEl!.createDiv();
        userBubble.addClass('fleur-ai-user-bubble');
        userBubble.setText('✨ AI 详解');
        this.chatHistory.push({ role: 'user', content: question });
        void this.doStream();
      });
    }

    // 复制
    mk('复制', '复制回答', () => {
      void navigator.clipboard.writeText(this.rawMarkdown)
        .then(() => new Notice('已复制'))
        .catch(() => new Notice('复制失败'));
    });

    // 写入批注：仅选段解释模式（注入了回调）时展示
    if (this.onSaveAnnotation) {
      mk('写入批注', '将本回答写为当前选段的批注', () => {
        if (!this.rawMarkdown) { new Notice('还没有可写入的内容'); return; }
        void this.onSaveAnnotation!(this.rawMarkdown);
      });
    }

    // 保存笔记（原有能力，保留）
    mk('保存笔记', '保存为 Obsidian 笔记', () => { void this.saveNote(); });
  }

  /** 重新生成最后一轮 AI 回答 */
  private async regenerate() {
    if (!this.lastResponseEl || !this.lastActionsEl) return;

    this.rawMarkdown = '';
    this.lastResponseEl.empty();
    this.lastActionsEl.empty();
    this.lastActionsEl.addClass('is-hidden');

    // 移除对话历史中最后一条 assistant 消息
    const lastAssistantIndex = this.chatHistory.map(m => m.role).lastIndexOf('assistant');
    if (lastAssistantIndex !== -1) {
      this.chatHistory.splice(lastAssistantIndex, 1);
    }

    const responseEl = this.lastResponseEl;
    const actionsEl = this.lastActionsEl;

    responseEl.removeClass('is-hidden');
    const aiService = new AIService(this.plugin);
    const messages = this.chatHistory.map(m => ({
      role: m.role as 'system' | 'user' | 'assistant',
      content: m.content
    }));

    await aiService.streamChat(
      messages,
      (chunk) => {
        this.rawMarkdown += chunk;
        safeSetHTML(responseEl, this.renderStreamingMarkdown(this.rawMarkdown));
        this.scrollToBottom();
      },
      () => { void (async () => {
        if (this.rawMarkdown === '') {
          responseEl.setText('未能获取回复，请检查 API 配置。');
          responseEl.addClass('muted');
        } else {
          this.chatHistory.push({ role: 'assistant', content: this.rawMarkdown });
          responseEl.empty();
          const sourceFile = this.plugin.app.workspace.getActiveFile();
          await MarkdownRenderer.renderMarkdown(
            this.rawMarkdown,
            responseEl,
            sourceFile?.path ?? '',
            this.plugin
          );
          if (this.plugin.settings.allowRemoteImages !== true) blockRemoteImagesInDom(responseEl);
          this.buildActions(actionsEl);
        }
        this.scrollToBottom();
      })(); },
      (error) => {
        responseEl.setText(`请求出错：${error}`);
        responseEl.addClass('error');
      }
    );
  }

  // ─── 流式 Markdown 实时渲染 ───

  /** 轻量级 Markdown → HTML 转换器（流式过程中使用） */
  private renderStreamingMarkdown(md: string): string {
    // 转义 HTML
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    // 行内格式
    const inline = (s: string): string => {
      let out = esc(s);
      // 加粗 **text**
      out = out.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
      // 斜体 *text*
      // 用「前导字符捕获」代替 lookbehind —— lookbehind 在 iOS < 16.4 的正则解析期直接抛
      // SyntaxError，会让整个插件加载失败。
      // 与原式 /(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/ 逐项对应：
      //   (?<!\*)      → (^|[^*])            前导字符不是星号（行首也算）
      //   \*(?!\*)     → \*(?!\*)            照旧
      //   (.+?)        → ([^\n]*?[^*\n])     至少一个字符、不跨行（. 不含 \n）、末字符非星号
      //   (?<!\*)\*(?!\*) → \*               末字符已由 [^*\n] 保证，只需 (?!\*) 收尾
      // 已用差分测试对随机语料逐例核对（scroll-debug/regex-equiv.mjs）。
      out = out.replace(/(^|[^*])\*(?!\*)([^\n]*?[^*\n])\*(?!\*)/g, '$1<em>$2</em>');
      // 行内代码 `code`
      out = out.replace(/`([^`]+)`/g, '<code style="background:var(--background-secondary);padding:1px 5px;border-radius:3px;font-size:0.9em;">$1</code>');
      return out;
    };

    const lines = md.split('\n');
    const html: string[] = [];
    let inList = false;
    let inBlockquote = false;
    let paragraphLines: string[] = [];

    const flushParagraph = () => {
      if (paragraphLines.length > 0) {
        html.push(`<p style="margin:0.4em 0;">${inline(paragraphLines.join(' '))}</p>`);
        paragraphLines = [];
      }
    };
    const flushList = () => {
      if (inList) { html.push('</ul>'); inList = false; }
    };
    const flushBlockquote = () => {
      if (inBlockquote) { html.push('</blockquote>'); inBlockquote = false; }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trimStart();

      // 空行 → 段落结束
      if (trimmed === '') {
        flushParagraph();
        continue;
      }

      // 标题 ## / ###
      const headingMatch = trimmed.match(/^(#{2,4})\s+(.+)$/);
      if (headingMatch) {
        flushParagraph();
        flushList();
        flushBlockquote();
        const level = headingMatch[1].length;
        const margin = level <= 2 ? '1em 0 0.4em' : '0.8em 0 0.3em';
        const size = level <= 2 ? '1.15em' : '1em';
        html.push(`<h${level} style="margin:${margin};font-size:${size};font-weight:600;line-height:1.4;">${inline(headingMatch[2])}</h${level}>`);
        continue;
      }

      // 引用块 >
      if (trimmed.startsWith('> ')) {
        flushParagraph();
        flushList();
        if (!inBlockquote) {
          html.push('<blockquote style="margin:0.5em 0;padding:4px 12px;border-left:3px solid var(--background-modifier-border);color:var(--text-muted);font-size:0.95em;">');
          inBlockquote = true;
        }
        html.push(`<p style="margin:0.2em 0;">${inline(trimmed.slice(2))}</p>`);
        continue;
      } else if (inBlockquote) {
        flushBlockquote();
      }

      // 列表项 - / * / 数字列表
      const listMatch = trimmed.match(/^[-*]\s+(.+)$/);
      const numListMatch = trimmed.match(/^\d+[.、]\s*(.+)$/);
      if (listMatch || numListMatch) {
        flushParagraph();
        flushBlockquote();
        if (!inList) { html.push('<ul style="margin:0.4em 0;padding-left:1.4em;">'); inList = true; }
        const content = (listMatch ? listMatch[1] : numListMatch![1]);
        html.push(`<li style="margin:0.15em 0;line-height:1.6;">${inline(content)}</li>`);
        continue;
      } else if (inList) {
        flushList();
      }

      // 普通段落文本
      paragraphLines.push(trimmed);
    }

    flushParagraph();
    flushList();
    flushBlockquote();

    return html.join('\n');
  }

  // ─── 保存笔记 ───

  private async saveNote() {
    if (!this.rawMarkdown) return;
    const file = this.plugin.app.workspace.getActiveFile();
    if (!file) { new Notice('请先打开 EPUB 文件'); return; }

    // 导出文件夹（设置项，默认 FleurEpub；'' = vault 根目录），与批注笔记导出一致
    const folder = sanitizeVaultFolder(this.plugin.settings.noteFolder ?? '');
    if (folder && !this.plugin.app.vault.getAbstractFileByPath(folder)) {
      await this.plugin.app.vault.createFolder(folder);
    }

    // 每次保存生成唯一文件名（带时间戳），允许多次保存；文件名清洗防书名/控制字符造成路径异常
    const time = new Date().toLocaleString('zh-CN').replace(/[/: ]/g, '-').replace(/,/g, '');
    const noteName = sanitizeExportFileName(`${file.basename} AI笔记 ${time}`, 'AI笔记');
    const notePath = folder ? `${folder}/${noteName}.md` : `${noteName}.md`;

    const answerMd = this.plugin.settings.allowRemoteImages === true
      ? this.rawMarkdown
      : stripRemoteMarkdownImages(this.rawMarkdown);
    const noteContent = `> 导出时间：${new Date().toLocaleString('zh-CN')}

**选中文本**：
> ${escapeHtmlText(this.selectedText)}

**AI 回答**：

${answerMd}
`;

    await this.plugin.app.vault.create(notePath, noteContent);
    new Notice('已保存笔记');
  }
}
