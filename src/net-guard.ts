/**
 * AI 端点安全护栏：协议校验 + API Key 主机绑定。
 *
 * 背景：AI 配置（baseUrl）随 data.json 在设备间同步，而 API Key 默认存在本机
 * 系统钥匙串。若同步副本被篡改，仅改 baseUrl 就能让本机把钥匙串里的 Key
 * 发给第三方。这里把 Key 绑定到「用户在本机主动确认过的主机」（localStorage，
 * 不随 vault 同步）：同步改 baseUrl 不会改变绑定，请求直接被拒绝；
 * 用户在本机设置页主动修改 Base URL / 重新填写 Key 时才会更新绑定。
 */

/** 本机回环地址（允许 http，仅用于本机 Ollama / 本地代理） */
export function isLocalHost(hostname: string): boolean {
	const h = String(hostname || '').toLowerCase();
	return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

export type EndpointCheck =
	| { ok: true; url: string; host: string }
	| { ok: false; error: string };

/** 校验并归一化 AI 接口 Base URL（必须 https；本机 localhost 允许 http；禁止内嵌凭据/查询串） */
export function validateAiEndpoint(raw: string | undefined): EndpointCheck {
	const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
	if (!trimmed) return { ok: false, error: 'AI 接口地址为空' };
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { ok: false, error: 'AI 接口地址不是合法的 URL' };
	}
	if (parsed.username || parsed.password) {
		return { ok: false, error: 'AI 接口地址不能内嵌账号或密码' };
	}
	const isHttps = parsed.protocol === 'https:';
	const isLocalHttp = parsed.protocol === 'http:' && isLocalHost(parsed.hostname);
	if (!isHttps && !isLocalHttp) {
		return {
			ok: false,
			error: parsed.protocol === 'http:'
				? 'AI 接口地址必须使用 https（仅本机 localhost 允许 http）'
				: 'AI 接口地址只支持 http(s)',
		};
	}
	if (parsed.search || parsed.hash) {
		return { ok: false, error: 'AI 接口地址不能带查询参数或锚点' };
	}
	const url = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
	return { ok: true, url, host: parsed.host.toLowerCase() };
}

/**
 * 发起 AI 请求前的完整校验：
 * - 端点必须是合法 https（本机 http 例外）；
 * - 仅当密钥存于系统钥匙串（requireBinding=true）且已填写 Key 时检查主机绑定；
 *   Key 明文存 data.json（vault 模式）时两者本就同处一个文件，不额外绑定。
 */
export function checkAiRequestEndpoint(opts: {
	baseUrl: string;
	apiKey: string;
	boundHost: string | null;
	requireBinding: boolean;
}): EndpointCheck {
	const ep = validateAiEndpoint(opts.baseUrl);
	if (!ep.ok) return ep;
	if (opts.requireBinding && opts.apiKey.trim() && opts.boundHost !== ep.host) {
		return {
			ok: false,
			error: 'AI 接口地址与 API Key 绑定的主机不一致，为保护密钥已拒绝发送请求。'
				+ '若你并未修改过 Base URL，请勿继续；确认要更换端点，请到设置里重新保存 Base URL 以完成绑定（填写密钥不会自动认可未绑定地址）。',
		};
	}
	return ep;
}

/** 设备本地存储键（不随 vault 同步）：记录用户主动确认过的 AI 端点主机 */
export const AI_KEY_HOST_STORAGE_KEY = 'fleur-epub-ai-key-host';

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): StorageLike | null {
	try {
		return typeof window !== 'undefined' ? window.localStorage ?? null : null;
	} catch {
		return null;
	}
}

export function loadBoundAiKeyHost(storage: StorageLike | null = defaultStorage()): string | null {
	try {
		const v = storage?.getItem(AI_KEY_HOST_STORAGE_KEY);
		const trimmed = typeof v === 'string' ? v.trim().toLowerCase() : '';
		return trimmed || null;
	} catch {
		return null;
	}
}

export function saveBoundAiKeyHost(host: string, storage: StorageLike | null = defaultStorage()): void {
	try {
		const h = String(host || '').trim().toLowerCase();
		if (h) storage?.setItem(AI_KEY_HOST_STORAGE_KEY, h);
	} catch {
		/* storage 不可用：请求会因无绑定被拒绝，提示用户重新保存配置 */
	}
}

/** 听书云语音密钥的端点绑定：每个提供商一个 localStorage 键（同样不随 vault 同步） */
export const TTS_KEY_HOST_STORAGE_PREFIX = 'fleur-epub-tts-key-host-';

function ttsStorageKey(provider: string): string {
	return TTS_KEY_HOST_STORAGE_PREFIX + String(provider || '').trim().toLowerCase();
}

export function loadBoundTtsKeyHost(provider: string, storage: StorageLike | null = defaultStorage()): string | null {
	try {
		const v = storage?.getItem(ttsStorageKey(provider));
		const trimmed = typeof v === 'string' ? v.trim().toLowerCase() : '';
		return trimmed || null;
	} catch {
		return null;
	}
}

export function saveBoundTtsKeyHost(provider: string, host: string, storage: StorageLike | null = defaultStorage()): void {
	try {
		const h = String(host || '').trim().toLowerCase();
		if (h) storage?.setItem(ttsStorageKey(provider), h);
	} catch {
		/* 同上 */
	}
}

/** 听书云语音请求前的端点护栏：https（本机 localhost 例外）+ 密钥主机绑定（钥匙串模式） */
export function checkTtsRequestEndpoint(opts: {
	baseUrl: string;
	apiKey: string;
	boundHost: string | null;
	requireBinding: boolean;
}): EndpointCheck {
	const ep = validateAiEndpoint(opts.baseUrl);
	if (!ep.ok) return { ok: false, error: `朗读接口地址不安全：${ep.error}` };
	if (opts.requireBinding && opts.apiKey.trim() && opts.boundHost !== ep.host) {
		return {
			ok: false,
			error: '朗读接口地址与密钥绑定的主机不一致，为保护密钥已拒绝发送请求。'
				+ '若你并未修改过接口地址，请勿继续；确认要更换端点，请到设置里重新保存该提供商的接口地址以完成绑定（填写密钥不会自动认可未绑定地址）。',
		};
	}
	return ep;
}
