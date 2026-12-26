// 批注显示排序（桌面书架批注 tab、移动端批注 sheet 共用，保证两端与导出分组口径一致）。
// 行文顺序复用 vendored foliate-js 的 CFI compare：按 EPUB CFI 规范逐级比较路径步进与偏移，
// 范围 CFI 会先折算起点再比较，即文档位置先后。

import { compare as CFIcompare } from '../vendor/foliate-js/epubcfi.js';

/** 按文档位置比较两条 CFI（负 = a 在前，正 = b 在前；解析失败视为相等，保持原序） */
export function compareAnnotationCfi(a: string, b: string): number {
	try {
		// vendored epubcfi 为 JS 实现（无类型声明），结果收敛为 number
		const result = Number(CFIcompare(a, b));
		return Number.isFinite(result) ? result : 0;
	} catch {
		return 0;
	}
}

/** 批注显示排序：默认按创建时间升序；设置 annotationSort='document' 时按正文位置；同序保持原序 */
export function sortAnnotationsForDisplay<T extends { cfi: string; createdAt: number }>(
	list: readonly T[],
	byDocument: boolean,
): T[] {
	return list
		.slice()
		.sort((a, b) => (byDocument ? compareAnnotationCfi(a.cfi, b.cfi) : a.createdAt - b.createdAt));
}
