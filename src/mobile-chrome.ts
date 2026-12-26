// 移动端 chrome：底部工具栏 + 目录/进度/批注 bottom sheet + 显隐状态机。
// 仅在 isMobileUI() 为真时由 EpubReaderView 创建；桌面端不实例化、不受影响。
// 显隐实现：在阅读根元素（.fleur-epub-root）上切换 is-chrome-hidden 类，
// 顶栏与底部工具栏的位移动画全部由 CSS（body.fleur-epub-mobile 作用域）驱动。

import { Notice, setIcon } from 'obsidian';
// 与 reader-view 存在类型层面的相互引用（此处仅类型 + 延迟使用的常量），
// ESM live binding 下运行时安全：resolveAnnotationColor / READER_THEMES 只在事件回调中读取。
import { resolveAnnotationColor, READER_THEMES } from './reader-view';
import type { EpubReaderView } from './reader-view';
import type { ReaderTheme } from './settings';
import { buildTTSPlayer } from './tts-player';
import { cleanAnnotationText } from './text-utils';
import { annotationLocationPath, formatLocationPath, groupAnnotationsByLocation } from './annotation-location';
import { sortAnnotationsForDisplay } from './annotation-order';
import type { EpubAnnotation } from './store';
import { appendCustomBgDeleteIcon, appendCustomBgPlusIcon } from './custom-bg-icons';

/** 底部工具栏条目（微信读书式五键：目录 · 批注 · 进度 · 背景 · 排版） */
const TOOLBAR_ITEMS: Array<{ id: 'toc' | 'progress' | 'anns' | 'theme' | 'type'; icon: string; label: string }> = [
	{ id: 'toc', icon: 'list', label: '目录' },
	{ id: 'anns', icon: 'highlighter', label: '批注' },
	{ id: 'progress', icon: 'gauge', label: '进度' },
	{ id: 'theme', icon: 'palette', label: '背景' },
	{ id: 'type', icon: 'type', label: '排版' },
];

/** sheet 收起动画时长（与 CSS transition 保持一致） */
const SHEET_ANIM_MS = 200;

/** 自定义背景圆点：已上传 → data URI 缩略图铺满圆点；未上传 → 恢复底色露出「+」 */
function paintCustomDot(dot: HTMLElement, bg: string): void {
	if (bg) {
		dot.addClass('has-image');
		dot.setCssProps({
			backgroundImage: `url("${bg}")`,
			backgroundSize: 'cover',
			backgroundPosition: 'center',
		});
	} else {
		dot.removeClass('has-image');
		dot.setCssProps({ backgroundImage: '' });
	}
}

export class MobileChrome {
	/** 底部工具栏元素（由 reader-view 挂到 contentEl） */
	readonly toolbarEl: HTMLElement;
	private visible = false;
	private sheetBackdrop: HTMLElement | null = null;
	private sheetOpen = false;
	/** sheet 代际：关闭 / 换开 sheet 时递增，异步落笔（批注分组解析）过期即丢弃 */
	private sheetSeq = 0;
	/** sheet 关闭时的清理钩子（目录 sheet 用来清除检索高亮） */
	private sheetCleanup: (() => void) | null = null;
	private itemBtns = new Map<string, HTMLElement>();

	constructor(private view: EpubReaderView) {
		this.toolbarEl = createDiv('fleur-epub-mtoolbar');
		for (const item of TOOLBAR_ITEMS) {
			const btn = this.toolbarEl.createDiv('fleur-epub-mtoolbar-btn');
			const icon = btn.createSpan('fleur-epub-mtoolbar-icon');
			setIcon(icon, item.icon);
			// 纯图标工具栏：名称放 aria-label，不渲染文字
			btn.setAttribute('aria-label', item.label);
			this.itemBtns.set(item.id, btn);
			btn.addEventListener('click', (e) => {
				e.stopPropagation();
				this.handleItem(item.id);
			});
		}
	}

	// ── 显隐状态机 ──

	/** 最近一次显式呼出时间：宽限期内忽略 relocate/scroll 的自动收起
	 *  （开书时恢复进度、字体加载 expand 等迟到的 relocate 会把刚弹出的工具栏闪掉） */
	private shownAt = 0;
	private static readonly SHOW_GRACE_MS = 800;

	toggle(): void {
		if (this.visible) this.hide();
		else this.show();
	}

	show(): void {
		this.visible = true;
		this.shownAt = Date.now();
		this.view.contentEl.removeClass('is-chrome-hidden');
	}

	hide(): void {
		this.visible = false;
		this.closeSheet();
		this.view.contentEl.addClass('is-chrome-hidden');
	}

	/** 无 sheet 打开时才算「空闲」——空闲状态下翻页/滚动才自动收起 chrome */
	isIdle(): boolean {
		return !this.sheetOpen;
	}

	/** 翻页 / 跳转 relocate 时调用：空闲则收起（微信读书行为）；宽限期内不收 */
	onRelocate(): void {
		if (this.visible && this.isIdle() && Date.now() - this.shownAt > MobileChrome.SHOW_GRACE_MS) this.hide();
	}

	/** 滚动模式内容滚动时调用：空闲则收起；宽限期内不收 */
	onContentScroll(): void {
		if (this.visible && this.isIdle() && Date.now() - this.shownAt > MobileChrome.SHOW_GRACE_MS) this.hide();
	}

	destroy(): void {
		this.closeSheet();
	}

	// ── 工具栏按钮分发 ──

	private handleItem(id: string): void {
		switch (id) {
			case 'toc':
				this.openTocSheet();
				break;
			case 'progress':
				this.openProgressSheet();
				break;
			case 'anns':
				this.openAnnotationsSheet();
				break;
			case 'theme':
				this.openThemeSheet();
				break;
			case 'type': {
				// 排版 = 原「设置」入口的 Aa 外观面板（字号/行距/段距/上下边距/左右边距/字体；背景在工具栏「背景」键）
				const anchor = this.itemBtns.get('type');
				if (anchor) this.view.openAppearancePanelFrom(anchor);
				break;
			}
		}
	}

	/**
	 * 听书播放器（微信读书式）：UI 构建器在 tts-player.ts（与桌面 Modal 共用）。
	 * 顶栏「听」呼出：空闲顺带开播；关闭 sheet 仅收起面板，朗读继续。
	 */
	openTTSPlayer(): void {
		const tts = this.view.getTTS();
		if (!tts) return;
		if (!tts.isActive()) tts.start();
		this.openSheet('听书', (body) => {
			this.sheetCleanup = buildTTSPlayer(body, this.view);
		});
	}

	/** 终止听书：收起播放器 sheet（× 仍是仅收起，由终止按钮显式调用） */
	closeTTSPlayer(): void {
		this.closeSheet();
	}

	// ── bottom sheet ──

	private openSheet(title: string, build: (body: HTMLElement) => void): void {
		this.closeSheet();
		// closeSheet 已递增 sheetSeq，build 内读到的是本次 sheet 的代际
		const backdrop = document.body.createDiv('fleur-epub-sheet-backdrop');
		const sheet = backdrop.createDiv('fleur-epub-sheet');
		const header = sheet.createDiv('fleur-epub-sheet-header');
		header.createSpan('fleur-epub-sheet-title').setText(title);
		const close = header.createSpan('fleur-epub-sheet-close');
		setIcon(close, 'x');
		close.setAttribute('aria-label', '关闭');
		close.addEventListener('click', () => this.closeSheet());
		const body = sheet.createDiv('fleur-epub-sheet-body');
		build(body);
		backdrop.addEventListener('click', (e) => {
			if (e.target === backdrop) this.closeSheet();
		});
		this.sheetBackdrop = backdrop;
		this.sheetOpen = true;
		// 下一帧再加 is-open，保证 translateY(100%) → 0 的过渡动画生效
		window.requestAnimationFrame(() => backdrop.addClass('is-open'));
	}

	private closeSheet(): void {
		this.sheetSeq++;
		const bd = this.sheetBackdrop;
		this.sheetBackdrop = null;
		this.sheetOpen = false;
		if (this.sheetCleanup) {
			const fn = this.sheetCleanup;
			this.sheetCleanup = null;
			try {
				fn();
			} catch {
				/* 清理失败不影响收起 */
			}
		}
		if (!bd) return;
		bd.removeClass('is-open');
		window.setTimeout(() => bd.remove(), SHEET_ANIM_MS);
	}

	/**
	 * 目录 sheet：顶部检索行 + 章节树列表（depth 缩进），点击跳转。
	 * 检索由原书内面板「检索」tab 移植（回车执行全书检索），书架面板移动端不再承担书内功能。
	 */
	private openTocSheet(): void {
		const toc = this.view.getTOC();
		if (!toc.length) {
			new Notice('本书没有目录', 1800);
			return;
		}
		this.openSheet('目录', (body) => {
			// 检索行（sticky 置顶，章节列表滚动时保持可见）
			const searchWrap = body.createDiv('fleur-epub-sheet-search');
			const input = searchWrap.createEl('input', 'fleur-epub-sheet-search-input');
			input.type = 'search';
			input.placeholder = '在本书中检索…（回车执行）';
			const listWrap = body.createDiv('fleur-epub-sheet-toclist');

			const renderToc = () => {
				listWrap.empty();
				for (const item of toc) {
					const row = listWrap.createDiv('fleur-epub-sheet-row');
					row.setCssStyles({ paddingLeft: `${12 + Math.min(item.depth, 5) * 16}px` });
					row.setText(item.label || '（无标题）');
					row.addEventListener('click', () => {
						void this.view.goToTarget(item.href);
						this.hide();
					});
				}
			};
			renderToc();

			input.addEventListener('keydown', (e) => {
				if (e.key !== 'Enter') return;
				e.preventDefault();
				void this.runSheetSearch(input.value, listWrap, renderToc);
			});

			// sheet 关闭 → 清除正文检索高亮
			this.sheetCleanup = () => this.view.clearBookSearch();
		});
	}

	/** 目录 sheet 内的全书检索：结果替换章节列表，点击定位（与桌面检索 tab 同一 reader API） */
	private async runSheetSearch(
		rawQuery: string,
		listWrap: HTMLElement,
		renderToc: () => void,
	): Promise<void> {
		const query = rawQuery.trim();
		this.view.clearBookSearch();
		listWrap.empty();
		if (!query) {
			renderToc();
			return;
		}
		const status = listWrap.createDiv('fleur-epub-sheet-empty');
		status.setText('检索中…');
		let count = 0;
		try {
			await this.view.runSearch(
				query,
				(label, excerpt, cfi) => {
					count++;
					if (count === 1) status.setText('点击结果定位到正文');
					const row = listWrap.createDiv('fleur-epub-sheet-hit');
					if (label) row.createDiv('fleur-epub-sheet-hit-label').setText(label);
					row.createDiv('fleur-epub-sheet-hit-text').setText(excerpt);
					row.addEventListener('click', () => {
						void this.view.goToTarget(cfi);
						this.hide();
					});
				},
				(p) => {
					if (count === 0) status.setText(`检索中… ${Math.round(p * 100)}%`);
				},
			);
		} catch (err) {
			console.warn('[FleurEPUB] 检索失败', err);
		}
		if (status.isConnected) status.setText(count ? `共 ${count} 条结果` : '没有找到结果');
	}

	/** 背景 sheet：四主题圆点（微信读书式）+ 双自定义背景槽（紧凑排布），点击即换；Aa 面板内仍有完整背景行 */
	private openThemeSheet(): void {
		this.openSheet('背景', (body) => {
			const row = body.createDiv('fleur-epub-sheet-themes');
			// 整行重建：已上传槽位靠左按序排，空位「+」固定最右（两槽全满没有「+」，
			// 删一个后「+」回到最右）。上传/删除改变槽位排布，须整体重画。
			const build = () => {
				row.empty();
				const theme = this.view.getReaderTheme();
				const activeSlot = this.view.getActiveCustomSlot();
				for (const [key, t] of Object.entries(READER_THEMES)) {
					if (key === 'custom') continue;
					const item = row.createDiv('fleur-epub-sheet-theme');
					const dot = item.createDiv('fleur-epub-sheet-theme-dot');
					dot.setCssStyles({ background: t.bg });
					item.createDiv('fleur-epub-sheet-theme-label').setText(t.label);
					if (key === theme) item.addClass('is-active');
					item.addEventListener('click', () => {
						void this.view.setReaderTheme(key as ReaderTheme).then(build);
					});
				}
				const filledSlots = ([0, 1] as const).filter((i) => this.view.getCustomBgAt(i));
				for (const slot of filledSlots) {
					// 已上传槽：点击切换；激活槽再点一次重新选图换图；「×」删除
					const item = row.createDiv('fleur-epub-sheet-theme');
					item.dataset.customSlot = String(slot);
					const dot = item.createDiv('fleur-epub-sheet-theme-dot is-custom');
					const del = dot.createSpan('fleur-epub-swatch-del');
					appendCustomBgDeleteIcon(del, 10, '2.6');
					del.setAttribute('aria-label', `删除自定义背景 ${slot + 1}`);
					paintCustomDot(dot, this.view.getCustomBgAt(slot));
					item.createDiv('fleur-epub-sheet-theme-label').setText(`自定义 ${slot + 1}`);
					if (theme === 'custom' && activeSlot === slot) item.addClass('is-active');
					item.addEventListener('click', () => {
						if (this.view.getReaderTheme() === 'custom'
							&& this.view.getActiveCustomSlot() === slot) {
							void this.view.chooseCustomBg(slot).then((ok) => {
								if (ok) build();
							});
							return;
						}
						void this.view.activateCustomBg(slot).then(build);
					});
					del.addEventListener('click', (ev) => {
						ev.preventDefault();
						ev.stopPropagation();
						if (!this.view.getCustomBgAt(slot)) return;
						void this.view.deleteCustomBg(slot).then(build);
					});
				}
				if (filledSlots.length < 2) {
					// 空位「+」：永远排最右，点击上传进第一个空槽（成功后整行重建，缩略图归位）
					const emptySlot = ([0, 1] as const).find((i) => !this.view.getCustomBgAt(i)) ?? 0;
					const item = row.createDiv('fleur-epub-sheet-theme');
					const dot = item.createDiv('fleur-epub-sheet-theme-dot is-custom');
					appendCustomBgPlusIcon(dot.createSpan('fleur-epub-swatch-icon'), 14, '2.2');
					paintCustomDot(dot, '');
					item.createDiv('fleur-epub-sheet-theme-label').setText('上传');
					item.addEventListener('click', () => {
						void this.view.chooseCustomBg(emptySlot).then((ok) => {
							if (ok) build();
						});
					});
				}
			};
			build();
		});
	}

	/** 进度 sheet：大号百分比 + 拖动跳转（松手生效，避免拖动中连续重排） */
	private openProgressSheet(): void {
		const percent = this.view.getCurrentPercent() ?? 0;
		this.openSheet('进度', (body) => {
			const num = body.createDiv('fleur-epub-sheet-progress-num');
			num.setText(`${percent}%`);
			const slider = body.createEl('input', 'fleur-epub-sheet-range');
			slider.setAttr('type', 'range');
			slider.setAttr('min', '0');
			slider.setAttr('max', '100');
			slider.setAttr('step', '1');
			slider.setAttr('value', String(percent));
			slider.addEventListener('input', () => num.setText(`${slider.value}%`));
			slider.addEventListener('change', () => {
				void this.view.goToFraction(Number(slider.value) / 100);
				this.hide();
			});
		});
	}

	/** 批注 sheet：按归属路径分组（与桌面书架批注 tab / 导出笔记同口径：组序首条出现顺序、组内按排序设置），点击定位 */
	private openAnnotationsSheet(): void {
		const anns = this.view.getAnnotations();
		this.openSheet(`批注 · ${anns.length}`, (body) => {
			if (!anns.length) {
				body.createDiv('fleur-epub-sheet-empty').setText('还没有批注。选中文字即可高亮或写想法。');
				return;
			}
			const token = this.sheetSeq;
			const listEl = body.createDiv('fleur-epub-sheet-ann-groups');
			const initialPaths = anns.map((ann) => annotationLocationPath(ann));
			this.paintAnnotationsSheet(listEl, anns, initialPaths);
			// 老批注/未存 tocPath 的按 CFI 解析完整归属路径（子书 › 章节）后重画；已存路径的立即就位
			if (anns.some((ann) => !Array.isArray(ann.tocPath) || ann.tocPath.length === 0)) {
				void Promise.all(anns.map(async (ann) => {
					try {
						const path = await this.view.resolveAnnotationLocation(ann);
						return path.length ? path : annotationLocationPath(ann);
					} catch {
						return annotationLocationPath(ann);
					}
				})).then((resolved) => {
					if (token !== this.sheetSeq || !listEl.isConnected) return;
					const changed = resolved.length !== initialPaths.length
						|| resolved.some((path, i) => path.join('\u0000') !== initialPaths[i].join('\u0000'));
					if (changed) this.paintAnnotationsSheet(listEl, anns, resolved);
				}).catch(() => {});
			}
			// 导出笔记：与桌面书架批注 tab 共用实现（annotation-export.ts）
			const exportBtn = body.createEl('button', 'fleur-epub-sheet-export');
			exportBtn.setText('导出笔记');
			exportBtn.setAttribute('aria-label', '导出所有批注为 Markdown 笔记');
			exportBtn.addEventListener('click', () => {
				this.closeSheet();
				this.view.exportAnnotations();
			});
		});
	}

	/** 批注 sheet 列表落笔：按完整归属路径分组（与桌面批注 tab 的 groupAnnotationsByLocation / 排序一致） */
	private paintAnnotationsSheet(
		container: HTMLElement,
		anns: readonly EpubAnnotation[],
		paths: readonly (readonly string[])[],
	): void {
		container.empty();
		const located = anns.map((ann, i) => ({ path: paths[i] ?? [], item: ann }));
		const groups = groupAnnotationsByLocation(located, '未命名章节');
		const byDocument = (this.view.plugin.settings.annotationSort ?? 'time') === 'document';
		for (const { path, items } of groups) {
			const group = container.createDiv('fleur-epub-sheet-ann-group');
			group.createDiv('fleur-epub-sheet-ann-group-title').setText(formatLocationPath(path, '未命名章节'));
			for (const ann of sortAnnotationsForDisplay(items, byDocument)) {
				const row = group.createDiv('fleur-epub-sheet-ann');
				const dot = row.createSpan('fleur-epub-sheet-ann-dot');
				dot.setCssStyles({ background: resolveAnnotationColor(ann.color) });
				const main = row.createDiv('fleur-epub-sheet-ann-main');
				// 原文在上（高亮/划线/批注都显示），批注内容在下（左竖线区分，微信读书式）
				const text = (ann.text || '').replace(/\s+/g, ' ').trim();
				if (text) {
					const textEl = main.createDiv('fleur-epub-sheet-ann-text');
					textEl.setText(text.slice(0, 60));
					// 旧批注引文可能带脚注注码：异步按 CFI 清洗后刷新（不改存储）
					void this.view.resolveAnnotationDisplayText(ann).then((cleaned) => {
						const next = (cleaned || '').replace(/\s+/g, ' ').trim();
						if (next && textEl.isConnected) textEl.setText(next.slice(0, 60));
					});
				}
				if (ann.comment) {
					const comment = cleanAnnotationText(ann.comment).replace(/\s+/g, ' ').trim();
					if (comment) main.createDiv('fleur-epub-sheet-ann-comment').setText(comment.slice(0, 60));
				}
				row.addEventListener('click', () => {
					void this.view.locateAnnotation(ann.cfi);
					this.hide();
				});
			}
		}
	}
}

