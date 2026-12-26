/**
 * 批注文本展示清洗工具
 *
 * 批注的存储形态是「作者写下的原文」：AI 写入的批注带完整 Markdown（标题 / 列表 / 引用 / 表格），
 * 手写批注通常是纯文本。展示层据此分流（见 annotation-render.ts）：
 *   · 含 Markdown 结构 → 富文本渲染，不暴露源码；
 *   · 纯文本 → 保持原样（保留换行），不做任何 Markdown 解释。
 *
 * 本模块只保留「就地压平成一行纯文本」的能力，给预览类场景用
 * （移动端批注列表的 60 字摘要、导出笔记里的纯文本兜底）。
 * 同时批注中不出现原文——AI 模型习惯在开头写「**批注：×××（原文关键词）**」当标题，
 * 存储与展示前统一去掉该头部行（用户手写批注不受影响，除非真写了「批注：」开头的标题行）。
 */

/**
 * 批注正文是否夹带 Markdown 结构。
 *
 * 判据只看「有明确标记意义的写法」，避免把普通中文句子误判：
 * 标题 / 引用 / 列表 / 表格 / 代码块 / 分割线 / 加粗。
 * 单独出现的 * 或 _ 不算——手写批注里的星号多为修饰，按 Markdown 渲染反而丢字。
 */
export function hasMarkdownSyntax(s: string): boolean {
	if (!s) return false;
	return (
		/^[ \t]{0,3}#{1,6}[ \t]/m.test(s) || // 标题
		/^[ \t]{0,3}>/m.test(s) || // 引用
		/^[ \t]{0,3}(?:[-*+]|\d+[.)])[ \t]/m.test(s) || // 列表
		/^[ \t]*\|.*\|[ \t]*$/m.test(s) || // 表格行
		/^[ \t]{0,3}(?:```|~~~)/m.test(s) || // 代码块
		/^[ \t]{0,3}(?:-{3,}|\*{3,}|_{3,})[ \t]*$/m.test(s) || // 分割线
		/\*\*[^*\n]+\*\*/.test(s) // 加粗
	);
}

/** 轻量去 Markdown 标记（压平成纯文本：用于预览摘要与纯文本兜底，不用于富文本展示） */
export function stripMarkdown(s: string): string {
	return s
		.replace(/```[\s\S]*?```/g, (m) => m.replace(/```[a-z]*\n?|```/g, ''))
		.replace(/`([^`]*)`/g, '$1')
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/(\*\*|__)(.*?)\1/g, '$2')
		.replace(/(\*|_)(.*?)\1/g, '$2')
		.replace(/^#{1,6}\s+/gm, '')
		.replace(/^[ \t]*\|?[ \t:|-]+\|[ \t:|-]*$/gm, '') // 表格分隔行
		.replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_m, inner: string) =>
			inner.split('|').map((c) => c.trim()).filter(Boolean).join(' ')) // 表格单元格
		.replace(/^[ \t]{0,3}>[ \t]?/gm, '') // 引用
		.replace(/^[ \t]{0,3}(?:[-*+]|\d+[.)])[ \t]+/gm, '') // 列表符号
		.replace(/^[ \t]{0,3}(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '') // 分割线
		.replace(/==/g, '')
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

/** 去掉开头的「批注：×××」标题行（含 **加粗** 变体）；整条都是标题时保持原样不动 */
export function stripAnnotationHeader(s: string): string {
	// 整行吃掉：旧写法在惰性匹配下只吃掉「批注：」四个字，标题文字会残留进正文
	const t = s
		.replace(/^[ \t]*(?:\*\*|__)?[ \t]*批注[ \t]*[：:][^\n]*(?:\n+|$)/, '')
		.trim();
	return t || s.trim();
}

/** 展示 / 存储前的综合清洗：先去 Markdown 标记，再去 AI 标题行 */
export function cleanAnnotationText(s: string): string {
	return stripAnnotationHeader(stripMarkdown(s));
}

/** HTML 文本转义：导出笔记里把选中文本等不可信内容拼进 HTML 标签前必须调用 */
export function escapeHtmlText(s: string): string {
	return String(s ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/**
 * 导出文件名清洗：去掉控制字符、零宽/双向控制符、路径分隔符与文件系统保留字符，
 * 剥掉开头/结尾的点，限制长度；防止 `../`、`/` 或空名造成越界路径/写入失败。
 */
export function sanitizeExportFileName(name: string, fallback = '未命名'): string {
	let s = String(name ?? '')
		.replace(/[\u0000-\u001f\u007f-\u009f<>:"/\\|?*]/g, ' ')
		.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
		.replace(/\s+/g, ' ')
		.replace(/^[. ]+/, '')
		.replace(/[. ]+$/g, '')
		.trim();
	if (!s) s = fallback;
	if (s.length > 80) s = s.slice(0, 80).trim();
	if (!s || /^\.+$/.test(s)) s = fallback;
	return s;
}

/** 导出文件夹清洗：只保留 vault 内相对路径段，丢弃 `.`/`..`/盘符/空段，杜绝路径穿越 */
export function sanitizeVaultFolder(folder: string): string {
	const raw = String(folder ?? '').replace(/\\/g, '/');
	return raw
		.split('/')
		.map((p) => p.trim())
		.filter((p) => p && p !== '.' && p !== '..' && !/^[a-zA-Z]:$/.test(p))
		.join('/');
}

/**
 * 自定义背景 data URI 白名单校验：仅允许常见光栅图 base64。
 * 设置随 data.json 同步/可能被篡改，值会被拼入章节样式表 url("...")，
 * 不合法的一律忽略，避免 CSS 注入。
 */
export function isSafeCustomBgUri(raw: string): boolean {
	if (typeof raw !== 'string') return false;
	return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(raw);
}

/**
 * CSS 字体栈清洗：阻断注入新声明/规则所需的标点与控制字符，
 * 仅保留字体名、引号、逗号、空白等常规字符；清洗后为空则退回通用衬线栈。
 */
export function sanitizeCssFontStack(stack: string): string {
	let out = '';
	for (const ch of String(stack ?? '')) {
		const code = ch.charCodeAt(0);
		if (code < 0x20 || code === 0x7f || ';{}<>\\()'.includes(ch)) {
			out += ' ';
			continue;
		}
		out += ch;
	}
	const cleaned = out.replace(/\s+/g, ' ').trim();
	return cleaned || '"Songti SC", "STSong", "SimSun", serif';
}

/** Markdown 远程图片语法（http/https）→ 拦截占位文本 */
const REMOTE_IMAGE_MD_RE = /!\[([^\]]*)\]\(\s*<?(https?:\/\/[^\s)>]+)>?(?:\s+["'][^"']*["'])?\s*\)/gi;

export function stripRemoteMarkdownImages(md: string): string {
	return String(md ?? '').replace(REMOTE_IMAGE_MD_RE, (_m, alt: string) =>
		`[已拦截远程图片${alt ? `：${alt}` : ''}]`);
}

/** Markdown 渲染后把远程 <img> 换成占位文本（本地 data:/app:// 图片不受影响） */
export function blockRemoteImagesInDom(root: HTMLElement): void {
	const imgs = Array.from(root.querySelectorAll('img'));
	for (const img of imgs) {
		const src = img.getAttribute('src') ?? '';
		if (!/^https?:\/\//i.test(src)) continue;
		const alt = (img.getAttribute('alt') ?? '').trim();
		const placeholder = root.ownerDocument.createElement('span');
		placeholder.className = 'fleur-epub-remote-img-blocked';
		placeholder.textContent = `[已拦截远程图片${alt ? `：${alt}` : ''}]`;
		img.replaceWith(placeholder);
	}
}

/** CSV 单元格转义：防公式注入（= + - @ 开头前置单引号）+ 标准引号/换行转义 */
export function csvEscapeCell(raw: string): string {
	let s = String(raw ?? '');
	if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
	return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
