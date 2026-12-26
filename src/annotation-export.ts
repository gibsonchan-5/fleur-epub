// 批注笔记导出（共享模块）
// 桌面：书架侧栏批注 tab「导出笔记」按钮；移动端：批注 bottom sheet「导出笔记」按钮。
// 逻辑原样提取自 shelf-view.exportNotes（Markdown、按章节分组、同名覆盖，与 fleur-pdf 一致）。

import { Notice } from 'obsidian';
import type FleurEpubPlugin from './main';
import type { EpubReaderView } from './reader-view';
import type { EpubAnnotation } from './store';
import { resolveAnnotationColor } from './reader-view';
import {
	annotationLocationPath,
	groupByLocationPath,
	locationHeadingLevel,
	normalizeLocationLabel,
	type LocationGroupNode,
} from './annotation-location';
import { cleanAnnotationText, escapeHtmlText, hasMarkdownSyntax, sanitizeExportFileName, sanitizeVaultFolder, stripRemoteMarkdownImages } from './text-utils';

/** 按背景亮度选可读前景色（导出 Markdown 高亮底色用） */
function pickReadableFg(bg: string): string {
	const hex = bg.replace('#', '');
	if (hex.length !== 3 && hex.length !== 6) return '#000';
	const r = parseInt(hex.length === 3 ? hex[0] + hex[0] : hex.slice(0, 2), 16);
	const g = parseInt(hex.length === 3 ? hex[1] + hex[1] : hex.slice(2, 4), 16);
	const b = parseInt(hex.length === 3 ? hex[2] + hex[2] : hex.slice(4, 6), 16);
	const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
	return luma > 0.6 ? '#000' : '#fff';
}

/** 空白收敛为单行（EPUB 选段常带换行） */
function normalizeWhitespace(s: string): string {
	return s.replace(/\s+/g, ' ').trim();
}

/**
 * 批注正文写进导出笔记：AI 批注是 Markdown → 逐行引用以保留原有结构（标题/列表/表格）；
 * 手写批注压成单行，避免导出文件里铺开一大段。
 */
function commentToQuote(comment: string, allowRemoteImages = false): string {
	let raw = comment.trim();
	if (hasMarkdownSyntax(raw)) {
		// 默认拦截远程图片：导出笔记在 Obsidian 打开时不会向第三方图片主机发请求
		if (!allowRemoteImages) raw = stripRemoteMarkdownImages(raw);
		return raw
			.split('\n')
			.map((line) => (line.trim() ? `> ${line}` : '>'))
			.join('\n');
	}
	return `> ${cleanAnnotationText(normalizeWhitespace(raw))}`;
}

/** 导出当前阅读书的全部批注为 Markdown 笔记 */
export async function exportAnnotationsToNote(plugin: FleurEpubPlugin, reader: EpubReaderView): Promise<void> {
	const list = reader.getAnnotations();
	if (list.length === 0) {
		new Notice('当前书没有批注可导出');
		return;
	}

	const noteName = sanitizeExportFileName(`${reader.getDisplayText()} - 批注笔记`, '批注笔记');
	// 导出文件夹（设置项，默认 FleurEpub；'' = vault 根目录）— 清洗为 vault 内相对路径，防书元数据/设置穿越
	const folder = sanitizeVaultFolder(plugin.settings.noteFolder ?? '');
	const notePath = folder ? `${folder}/${noteName}.md` : `${noteName}.md`;

	try {
		// 确保导出文件夹存在（默认 FleurEpub，首次导出自动创建）
		if (folder) {
			const folderExists = await plugin.app.vault.adapter.exists(folder);
			if (!folderExists) await plugin.app.vault.createFolder(folder);
		}

		const exists = await plugin.app.vault.adapter.exists(notePath);
		if (exists) {
			const existing = plugin.app.vault.getAbstractFileByPath(notePath);
			if (existing) await plugin.app.vault.trash(existing, false);
		}

		let md = `> 导出时间：${new Date().toLocaleString('zh-CN')}\n\n`;
		// 归属路径（合集子书 → 章节）：新批注取创建时存下的 tocPath，老批注按 CFI 解析并缓存
		const located: Array<{ path: string[]; item: EpubAnnotation }> = [];
		for (const ann of list) {
			let path: string[] = [];
			try {
				path = await reader.resolveAnnotationLocation(ann);
			} catch {
				path = annotationLocationPath(ann);
			}
			located.push({ path, item: ann });
		}
		// 层级标题：单层目录仍输出 ## 章节；合集输出 ## 子书 / ### 章节（更深层级顺势下探）
		const groups = groupByLocationPath(located, '未命名章节');
		const appendGroup = async (node: LocationGroupNode<EpubAnnotation>, depth: number): Promise<void> => {
			const level = locationHeadingLevel(depth);
			md += `${'#'.repeat(level)} ${escapeHtmlText(normalizeLocationLabel(node.label))}\n\n`;
			for (const ann of node.items) {
				// 旧批注存储文本可能带脚注注码：导出时按 CFI 动态清洗（不改存储）
				const displayText = await reader.resolveAnnotationDisplayText(ann);
				const t = escapeHtmlText(normalizeWhitespace(displayText));
				const color = resolveAnnotationColor(ann.color);
				if (ann.kind === 'highlight') {
					const fg = pickReadableFg(color);
					md += `<span style="background-color:${color};color:${fg};padding:0 2px;border-radius:2px">${t}</span>\n\n`;
				} else {
					const style = ann.kind === 'wavy' ? 'wavy' : 'solid';
					md += `<span style="text-decoration:underline;text-decoration-color:${color};text-decoration-style:${style}">${t}</span>\n\n`;
				}
				if (ann.comment) md += `${commentToQuote(ann.comment, plugin.settings.allowRemoteImages === true)}\n\n`;
				md += `---\n\n`;
			}
			for (const child of node.children) await appendGroup(child, depth + 1);
		};
		for (const root of groups) await appendGroup(root, 0);

		await plugin.app.vault.create(notePath, md);
		new Notice('笔记已导出', 2000);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		new Notice(`导出失败：${msg}`);
	}
}
