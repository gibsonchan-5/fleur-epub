/**
 * 自定义背景 swatch 的小 SVG 图标（「+」上传占位 / 「×」删除角标）。
 *
 * 用 DOM API 逐个创建节点，而不是把 SVG 字符串写入 HTML 注入属性：
 * 与旧字符串版本生成的节点、属性、尺寸完全一致，且满足社区审核的
 * 「不安全 HTML 赋值」审查规则。
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

function appendSvg(
	container: Element,
	size: number,
	strokeWidth: string,
	pathD: string,
): void {
	const svg = document.createElementNS(SVG_NS, 'svg');
	const attrs: Array<[string, string]> = [
		['viewBox', '0 0 24 24'],
		['width', String(size)],
		['height', String(size)],
		['fill', 'none'],
		['stroke', 'currentColor'],
		['stroke-width', strokeWidth],
		['stroke-linecap', 'round'],
	];
	for (const [k, v] of attrs) svg.setAttribute(k, v);
	const path = document.createElementNS(SVG_NS, 'path');
	path.setAttribute('d', pathD);
	svg.appendChild(path);
	container.appendChild(svg);
}

/** 「×」删除角标（默认 10px / 线宽 2.6；桌面 Aa 面板与移动端背景面板共用同一形状） */
export function appendCustomBgDeleteIcon(
	container: Element,
	size = 10,
	strokeWidth = '2.6',
): void {
	appendSvg(container, size, strokeWidth, 'M6 6l12 12M18 6L6 18');
}

/** 「+」上传占位图标（默认 12px / 线宽 2.2；尺寸由调用方按面板决定） */
export function appendCustomBgPlusIcon(
	container: Element,
	size = 12,
	strokeWidth = '2.2',
): void {
	appendSvg(container, size, strokeWidth, 'M12 5v14M5 12h14');
}
