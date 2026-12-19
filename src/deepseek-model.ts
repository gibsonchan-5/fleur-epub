/**
 * DeepSeek 模型名、思考模式参数与旧配置迁移。
 * 背景：DeepSeek 官方已停用 deepseek-chat / deepseek-reasoner（2026-07-24 下线，请求会报
 * Model Not Exist），现役正式模型名为 deepseek-flash（DeepSeek-V4.1-Flash）与 deepseek-v4-pro。
 * 现役模型默认开启思考模式（effort=high），会拖慢首字、让 temperature 失效，故默认显式关闭。
 */
export const DEEPSEEK_DEFAULT_MODEL = 'deepseek-flash';

const LEGACY_DEEPSEEK_MODELS = new Set(['deepseek-chat', 'deepseek-reasoner']);

/** 是否官方 DeepSeek 端点（*.deepseek.com）；自定义 / 代理端点可能不支持 thinking 参数 */
export function isOfficialDeepSeekEndpoint(baseUrl?: string): boolean {
	let host = '';
	try {
		host = new URL(String(baseUrl ?? '').trim()).hostname.toLowerCase();
	} catch {
		return false;
	}
	return host === 'api.deepseek.com' || host.endsWith('.deepseek.com');
}

/** 官方 DeepSeek 端点 + DeepSeek 官方模型名（deepseek-flash / deepseek-v4-pro 等）才下发思考模式参数 */
export function isDeepSeekOfficialChat(baseUrl?: string, model?: string): boolean {
	const m = typeof model === 'string' ? model.trim().toLowerCase() : '';
	if (!m.startsWith('deepseek-')) return false;
	return isOfficialDeepSeekEndpoint(baseUrl);
}

/**
 * DeepSeek 思考模式请求参数：
 * - enabled=false（默认）：显式 `{ type: 'disabled' }`，恢复快速直答、temperature 生效；
 * - enabled=true ：`{ type: 'enabled' }`，用户主动选择深度思考；
 * - 非官方端点 / 非 DeepSeek 模型返回 null（不下发该字段，避免其它提供商拒收未知参数）。
 */
export function deepSeekThinkingParam(
	baseUrl: string | undefined,
	model: string | undefined,
	enabled: boolean,
): { thinking: { type: 'enabled' | 'disabled' } } | null {
	if (!isDeepSeekOfficialChat(baseUrl, model)) return null;
	return { thinking: { type: enabled ? 'enabled' : 'disabled' } };
}

/**
 * 老配置里若仍留着已停用的 DeepSeek 旧模型名，自动改为 deepseek-flash，
 * 避免升级后请求直接报 Model Not Exist。仅限官方 DeepSeek 端点（*.deepseek.com）；
 * 自定义 / 代理端点可能仍自行托管旧名，保持原样。返回是否发生了迁移。
 */
export function migrateLegacyDeepSeekModel(settings: { baseUrl?: string; model?: string }): boolean {
	const model = typeof settings.model === 'string' ? settings.model.trim() : '';
	if (!LEGACY_DEEPSEEK_MODELS.has(model)) return false;
	if (!isOfficialDeepSeekEndpoint(settings.baseUrl)) return false;
	settings.model = DEEPSEEK_DEFAULT_MODEL;
	return true;
}
