import { App, PluginSettingTab, Setting, DropdownComponent, Notice, requestUrl } from 'obsidian';
import type FleurEpubPlugin from './main';
import { PROMPT_PRESETS, getPromptPreset, getPresetPreview, isCustomPresetKey, ANNOTATION_DEFAULT_BASE_LIMIT, type PromptPresetKey } from './ai-prompts';
import { collectFolderPaths } from './folders';
import { FontLibraryModal } from './font-library';
import { ReaderTTS } from './tts';
import { synthesizeOnline } from './tts-online';
import {
	TTS_PROVIDERS,
	applyVoiceSelection,
	currentSelectionKey,
	isCloudProvider,
	providerApiKey,
	providerConfig,
	providerPreset,
	providerReady,
	providerSecretKey,
	setProviderConfig,
} from './tts-providers';
import { getFleurDictBridge } from './dict-bridge';
import { WordbookManagerModal } from './wordbook-manager-modal';
import { DEEPSEEK_DEFAULT_MODEL, deepSeekThinkingParam } from './deepseek-model';
import { checkAiRequestEndpoint, loadBoundAiKeyHost, loadBoundTtsKeyHost, saveBoundAiKeyHost, saveBoundTtsKeyHost, validateAiEndpoint } from './net-guard';

/** 阅读背景主题：浅色 / 深色 / 暖黄 / 豆绿 / 自定义背景图（微信读书式四色 + 上传图） */
export type ReaderTheme = 'light' | 'dark' | 'sepia' | 'green' | 'custom';

/** 对照翻译引擎：AI（大模型，支持文言→白话）/ 微软机翻（免密钥、快、零 token） */
export type TranslationEngineKind = 'ai' | 'microsoft';

/** 分页翻页效果：平移（slide）/ 淡入淡出（fade）/ 缩放（zoom）/ 无动画（none） */
export type PageTurnStyle = 'slide' | 'fade' | 'zoom' | 'none';

/** 独立生词本词条（dictSyncWordbook = false 时写入 settings.wordbook） */
export interface WordbookItem {
	word: string;
	/** 查询得到的释义（可能为空：查询失败/离线时也允许落词） */
	meaning: string;
	phonetic: string;
	/** 查词时的原文上下文（选段） */
	context?: string;
	/** 落词时间（ISO） */
	addedAt: string;
}

/** 侧边栏批注排序：document = 行文顺序（按 CFI 在正文中的位置）/ time = 批注创建时间 */
export type AnnotationSortKind = 'document' | 'time';

export interface FleurEpubSettings {
	fontSize: number;
	flow: 'scrolled' | 'paginated';
	/** 翻页模式分栏数：1 = 单栏（默认），2 = 双栏 */
	columns: 1 | 2;
	/**
	 * 桌面端脚注弹卡（默认开）。开启后桌面端点击书内脚注引用（注码/「注」图标）弹注解
	 * 内容卡（微信读书式，与移动端同源逻辑）；关闭则保持原行为——跳转到注解所在位置。
	 * 移动端不受此项影响（始终弹卡）。
	 */
	footnotePopupOnDesktop: boolean;
	/**
	 * 一次性迁移标记（无 UI）：脚注弹卡早期版本默认关闭，老 data.json 里的 `false`
	 * 只是当年的默认值而非用户选择。见 main.ts loadSettings 的升级逻辑。
	 */
	linkPopupMigrated?: boolean;
	// ── 阅读外观（顶栏 Aa 面板，微信读书式） ──
	/** 背景主题 */
	theme: ReaderTheme;
	/** 分页模式翻页效果（平移 / 淡入淡出 / 缩放 / 无动画） */
	pageTurnStyle: PageTurnStyle;
	/**
	 * 自定义阅读背景图，双槽（theme = 'custom' 时取 customBgIdx 指向的槽）。
	 * 每槽存压缩后的 JPEG data URI（导入时 canvas 缩到最长边 ≤1600px、质量 0.8）：
	 * 阅读 iframe 是 srcdoc（opaque origin），app:// URL 不可靠，沿用字体库
	 * 验证过的 base64 data URI 管线；随 settings 走 Remotely Save 同步不丢图。
	 */
	customBgs: string[];
	/** 当前激活的自定义背景槽位（0 / 1；越界或空槽时回退浅色底） */
	customBgIdx: number;
	/** 页边距基准（px，foliate renderer margin 属性；项已在 Aa 面板拆为上下边距，此项保留作内部基准值） */
	pageMargin: number;
	/** 左边距（px，在对称页边距基础上的额外偏移；与右边距独立） */
	marginLeft: number;
	/** 右边距（px，在对称页边距基础上的额外偏移；与左边距独立） */
	marginRight: number;
	/** 上边距（px）：渲染器顶部内边距，正文上方留白（与下边距独立） */
	marginTop: number;
	/** 下边距（px）：渲染器底部内边距，正文下方留白（与上边距独立） */
	marginBottom: number;
	/**
	 * 左右外侧留白（%，foliate `gap` 属性）：0 = 正文顶满窗口，7 = 默认（现状）。
	 *
	 * 这是「左右边距滑块拉到底仍有一圈白边」的解药：面板里的左/右边距只能**加**
	 * 在渲染器上，压不掉 foliate 内建的那圈（窄屏来自 `--_gap: 7%`，
	 * 宽屏单栏主要来自 `--_max-inline-size: 720px` 的行宽上限）。
	 * 宽屏下单靠 gap 压不动上限，故 applyOuterGap() 会同时按本值放宽行宽上限。
	 */
	outerGap: number;
	/** 行距（行高倍数） */
	lineHeight: number;
	/** 段间距（em） */
	paraSpacing: number;
	/**
	 * 字间距（em）：0 = 紧排，0.01 = 默认（改造前的硬编码值，逐像素不变）。
	 *
	 * 汉字方块字天然字面率高，适度字距能显著改善长文可读性；单位用 em 使字距
	 * 随字号等比缩放。作用于 html 后由 body 与全部后代继承，h1 另加 .01em。
	 */
	letterSpacing: number;
	/**
	 * 单词间距（em）：0 = 默认（CSS `normal`），仅对含空格的拉丁文可见。
	 *
	 * 中文正文没有词间空格，此项对中文无影响；主要服务于英文原著、混排段落
	 * 与双语对照译文。**可为负**（下限 −0.3em）：部分中文字体自带的拉丁空格过宽
	 * （如部分中文字体 0.5em，是常规拉丁字体的两倍），英文词距会明显偏宽，需负值修正。
	 * 0 时不输出该声明，保证默认态样式表与旧版字面一致。
	 */
	wordSpacing: number;
	/** 首行排版：true = 首行缩进两字（默认）/ false = 首行顶格（不缩进） */
	paraIndent: boolean;
	/** 正文字体（CSS font-family 栈；'' = 跟随 Obsidian 全局文本字体） */
	fontFamily: string;
	/** 正文字重：300 细 / 400 常规（默认）/ 500 中等 / 700 粗 */
	fontWeight: number;
	// ── AI（对齐 fleur-pdf 字段命名，便于同源配置） ──
	/** 对照翻译引擎（ai = 走下方 AI 配置；microsoft = 微软机翻，免密钥） */
	translationEngine: TranslationEngineKind;
	/** AI 提供商（deepseek / zhipu / moonshot / qwen / doubao / minimax / openai / custom） */
	aiProvider: string;
	apiKey: string;
	/** 密钥保存位置：system=系统钥匙串（默认），vault=data.json 明文随 vault 同步。 */
	secretStorageMode: 'system' | 'vault';
	baseUrl: string;
	model: string;
	/** DeepSeek 深度思考（默认关，优先速度与温度生效；仅官方 DeepSeek 端点下发 thinking 参数） */
	deepseekThinking: boolean;
	temperature: number;
	promptPreset: PromptPresetKey;
	/** 三个自定义提示词槽（对应 promptPreset 的 custom-1/2/3） */
	customPrompts: string[];
	/** 侧边栏批注场景的基准字数上限 */
	annotationLimit: number;
	/** 侧边栏批注组内排序：document = 行文顺序 / time = 批注时间（默认） */
	annotationSort: AnnotationSortKind;
	/** 高亮（批注）默认颜色：hex 值（设置页调色盘）；旧版短暂存过颜色键，读取时兼容解析 */
	highlightColor: string;
	/** 划线（直线）默认颜色：hex 值（设置页调色盘）；旧版短暂存过颜色键，读取时兼容解析 */
	underlineColor: string;
	/** 划线（波浪线）默认颜色：hex 值（设置页调色盘）；旧版短暂存过颜色键，读取时兼容解析 */
	wavyColor: string;
	/** AI 浮窗位置记忆（桌面端） */
	aiPanelPos?: { left: number; top: number };
	/** AI 浮窗位置记忆（移动端拖拽后的左上角与宽度；下次打开优先出现在该位置） */
	aiPanelPosMobile?: { left: number; top: number; width?: number };
	/** 批注编辑弹窗宽度记忆（h 已废弃：高度改为随内容自适应，按钮行永远可见） */
	annPopSize?: { w: number; h: number };
	/** 批注笔记导出文件夹（vault 内相对路径；'' = 根目录，默认 FleurEpub） */
	noteFolder: string;
	/**
	 * 批注/进度数据目录（vault 内相对路径，默认 FleurEpub/data）。
	 * 仅当 syncDataToVault 开启时使用；默认值两端一致很关键——data.json 不同步，
	 * 若跟随 noteFolder 等自定义值固化，另一端会算出不同目录导致同步失效。
	 */
	dataDir: string;
	/**
	 * 跨设备同步批注数据（默认关）。开启后数据写入 Vault 内 dataDir（随同步插件
	 * 跨设备），并自动把配置目录里的旧数据迁移过去；关闭则维持旧行为（存配置目录）。
	 * 每台设备需分别开启。
	 */
	syncDataToVault: boolean;
	/** 听书声源：系统 TTS voiceURI（'' = 跟随章节语言自动选系统默认） */
	ttsVoiceURI: string;
	/**
	 * 听书引擎：system = 系统内置语音（免费离线；安卓 WebView 无此 API）；
	 * online = 在线语音合成（任意 OpenAI 兼容 /audio/speech 接口，需网络与密钥）。
	 * 系统引擎不可用的平台（安卓）会自动按 online 处理。
	 */
	ttsEngine: 'system' | 'online';
	/** 在线语音提供商预设键（openai / siliconflow / doubao / qwen / custom） */
	ttsOnlineProvider: string;
	/** 在线语音接口 Base URL（OpenAI 兼容，末尾不带 /；豆包/千问使用固定端点，此项仅自定义时生效） */
	ttsOnlineBaseUrl: string;
	/** 旧版单一在线语音密钥（仅作迁移与兼容回退，新配置按提供商分字段保存） */
	ttsOnlineApiKey: string;
	/** 各提供商的独立密钥（与 AI 密钥同策略存储） */
	ttsOpenaiApiKey: string;
	ttsSiliconflowApiKey: string;
	ttsDoubaoApiKey: string;
	ttsQwenApiKey: string;
	/** 腾讯云双密钥：SecretId 随请求头发出，SecretKey 只在本机签名 */
	ttsTencentSecretId: string;
	ttsTencentSecretKey: string;
	ttsCustomApiKey: string;
	/** 在线语音模型（如 tts-1 / FunAudioLLM/CosyVoice2-0.5B / qwen3-tts-flash） */
	ttsOnlineModel: string;
	/**
	 * 各在线语音提供商的接口地址与模型覆盖（按 provider 分键）。
	 * 缺省值来自 TTS_PROVIDERS 预设；自定义服务仍沿用上方 ttsOnlineBaseUrl/Model。
	 */
	ttsProviderConfigs: Record<
		string,
		{ baseUrl?: string; model?: string; channel?: 'standard' | 'agentplan' }
	>;
	/** 在线语音音色 id */
	ttsOnlineVoice: string;
	// ── 词典查词（桥接 FleurDict，需 FleurDict ≥ 1.5.12；未安装时相关按钮不渲染） ──
	/** 查词来源（fleur-epub 内查词固定用此选项，不读取 FleurDict 的设置） */
	dictSource: 'youdao' | 'free-dict';
	/** 内置查词弹窗位置/尺寸记忆（对齐 FleurDict：拖拽/缩放后持久化，下次打开恢复） */
	dictPopupRect?: { left: number; top: number; width: number; height: number };
	/** 生词本同步：true = 写入 FleurDict 词库（联动闪卡/词高亮/欧路同步）；false = 存 fleur-epub 独立生词本（wordbook） */
	dictSyncWordbook: boolean;
	/** 独立生词本（仅 dictSyncWordbook = false 时写入；存 data.json，跨设备随配置目录） */
	wordbook: WordbookItem[];
	/**
	 * 独立生词本跨设备同步（默认关）。开启后 wordbook 双向合并到 Vault 内
	 * `${dataDir}/wordbook.json`（随同步插件跨设备；删除走墓碑防复活），
	 * data.json 仍作本机运行时数据与回退。每台设备需分别开启。
	 */
	wordbookSync: boolean;
	/** WordWise 生词注释：开启后在正文生词上方绘制简要注释（词库 = FleurDict + 独立生词本合并） */
	wordwiseEnabled: boolean;
	/** 允许渲染 Markdown 批注/AI 回答/导出笔记中的远程图片（默认拦截，防追踪像素或意外外联） */
	allowRemoteImages: boolean;
	/** 听书语速（播放器可调，持久化） */
	ttsRate: number;
}

export const DEFAULT_SETTINGS: FleurEpubSettings = {
	fontSize: 16,
	flow: 'scrolled',
	columns: 1,
	footnotePopupOnDesktop: true,
	theme: 'light',
	pageTurnStyle: 'slide',
	customBgs: ['', ''],
	customBgIdx: 0,
	pageMargin: 36,
	marginLeft: 0,
	marginRight: 0,
	marginTop: 0,
	marginBottom: 0,
	outerGap: 7,
	lineHeight: 1.9,
	paraSpacing: 0.85,
	letterSpacing: 0.01,
	wordSpacing: 0,
	paraIndent: true,
	fontFamily: '',
	fontWeight: 400,
	translationEngine: 'microsoft',
	aiProvider: 'deepseek',
	apiKey: '',
	secretStorageMode: 'system',
	dictSource: 'youdao',
	dictSyncWordbook: true,
	wordbook: [],
	wordwiseEnabled: false,
	allowRemoteImages: false,
	baseUrl: 'https://api.deepseek.com/v1',
	// deepseek-chat / deepseek-reasoner 已于 2026-07-24 停用（请求报 Model Not Exist）；
	// 现行默认模型是 deepseek-flash（DeepSeek-V4.1-Flash），旧配置由 loadSettings 自动迁移
	model: DEEPSEEK_DEFAULT_MODEL,
	deepseekThinking: false,
	temperature: 0.7,
	promptPreset: 'default',
	customPrompts: ['', '', ''],
	annotationLimit: 250,
	annotationSort: 'time',
	highlightColor: '#dd6a58',
	underlineColor: '#c0492f',
	wavyColor: '#ab8de8',
	noteFolder: 'FleurEpub',
	dataDir: 'FleurEpub/data',
	syncDataToVault: false,
	wordbookSync: false,
	ttsVoiceURI: '',
	ttsRate: 1,
	ttsEngine: 'system',
	ttsOnlineProvider: 'openai',
	ttsOnlineBaseUrl: 'https://api.openai.com/v1',
	ttsOnlineApiKey: '',
	ttsOpenaiApiKey: '',
	ttsSiliconflowApiKey: '',
	ttsDoubaoApiKey: '',
	ttsQwenApiKey: '',
	ttsTencentSecretId: '',
	ttsTencentSecretKey: '',
	ttsCustomApiKey: '',
	ttsOnlineModel: 'tts-1',
	ttsOnlineVoice: 'alloy',
	ttsProviderConfigs: {},
};

/** 预置 AI 提供商默认端点与模型（默认 DeepSeek，覆盖国内主流大模型 + OpenAI 通用兜底） */
const PROVIDER_DEFAULTS: Record<string, { baseUrl: string; model: string }> = {
	deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: DEEPSEEK_DEFAULT_MODEL },
	zhipu: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4' },
	moonshot: { baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
	qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
	doubao: { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-pro-32k' },
	minimax: { baseUrl: 'https://api.minimax.chat/v1', model: 'abab6.5s-chat' },
	openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
};

/**
 * 填写密钥时是否自动绑定主机：
 * - 已有绑定：仅当当前端点主机与绑定一致（不覆盖既有绑定）；
 * - 无绑定：仅当端点恰为该提供商官方预设主机（认可官方地址，不认可同步来的自定义地址）。
 * 自定义端点必须在设置里主动编辑 Base URL 完成绑定，避免被同步篡改的地址借用新填密钥。
 */
function shouldBindKeyHost(bound: string | null, host: string, presetBaseUrl: string): boolean {
	if (bound) return bound === host;
	const preset = validateAiEndpoint(presetBaseUrl);
	return preset.ok && preset.host === host;
}

export class FleurEpubSettingTab extends PluginSettingTab {
	plugin: FleurEpubPlugin;

	constructor(app: App, plugin: FleurEpubPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		// display() 会整份重建容器；部分设置项 onChange 里会触发重渲染（如切换朗读引擎），
		// 不记位置的话页面会跳回顶部。这里先找到实际滚动的祖先容器，重建后恢复。
		const scroller = this.findScrollParent(containerEl);
		const savedTop = scroller?.scrollTop ?? 0;
		containerEl.empty();

		new Setting(containerEl)
			.setName('正文字号（px）')
			.setDesc('重新打开书籍后生效')
			.addText((text) =>
				text
					.setPlaceholder('16')
					.setValue(String(this.plugin.settings.fontSize))
					.onChange(async (v) => {
						const n = parseInt(v, 10);
						if (!Number.isNaN(n) && n >= 10 && n <= 40) {
							this.plugin.settings.fontSize = n;
							await this.plugin.saveSettings();
						}
					}),
			);

		new Setting(containerEl)
			.setName('默认阅读模式')
			.setDesc('滚动 = 连续流式；翻页 = 电子书分页（阅读页顶栏可随时切换）')
			.addDropdown((drop) =>
				drop
					.addOption('scrolled', '滚动')
					.addOption('paginated', '翻页')
					.setValue(this.plugin.settings.flow)
					.onChange(async (v) => {
						this.plugin.settings.flow = v === 'paginated' ? 'paginated' : 'scrolled';
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName('翻页分栏')
			.setDesc('翻页模式下每页显示单栏或双栏（对已打开的书即时生效；滚动模式不适用）')
			.addDropdown((drop) =>
				drop
					.addOption('1', '单栏')
					.addOption('2', '双栏')
					.setValue(String(this.plugin.settings.columns))
					.onChange(async (v) => {
						this.plugin.settings.columns = v === '2' ? 2 : 1;
						await this.plugin.saveSettings();
						this.plugin.getActiveReader()?.applyColumnLayout();
					}),
			);

		new Setting(containerEl)
			.setName('脚注弹卡（桌面端）')
			.setDesc('开启后点击书内注码/「注」图标弹注解内容卡（微信读书式，默认开启）；关闭则点击后跳转到注解所在位置。移动端始终弹卡，不受此项影响。')
			.addToggle((tg) =>
				tg
					.setValue(this.plugin.settings.footnotePopupOnDesktop)
					.onChange(async (v) => {
						this.plugin.settings.footnotePopupOnDesktop = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName('背景主题')
			.setDesc('阅读背景与配套文字配色；「自定义」双槽背景图在阅读页顶栏「Aa」面板或移动端背景面板上传（右上角 × 或右键删除；可随时调整字号/行距/段距/上下边距/左右边距/字体）')
			.addDropdown((drop) =>
				drop
					.addOption('light', '浅色')
					.addOption('dark', '深色')
					.addOption('sepia', '暖黄')
					.addOption('green', '豆绿')
					.addOption('custom', '自定义（上传背景图）')
					.setValue(this.plugin.settings.theme)
					.onChange(async (v) => {
						this.plugin.settings.theme = v as typeof this.plugin.settings.theme;
						await this.plugin.saveSettings();
						this.plugin.getActiveReader()?.applyReaderStyles();
					}),
			);

		// ── 在线字体库管理（下载入口在阅读页字体下拉，此处管理已下载字体） ──
		new Setting(containerEl)
			.setName('在线字体库')
			.setDesc('管理已下载的开源字体（SIL OFL 1.1，存于 .fleur-epub-fonts/）。下载请到阅读页「Aa」面板的字体列表。')
			.addButton((btn) =>
				btn.setButtonText('管理').onClick(() => {
					new FontLibraryModal(this.plugin, () => {
						this.plugin.getActiveReader()?.applyReaderStyles();
					}).open();
				}),
			);

		// ── 批注（侧边栏排序等） ──
		new Setting(containerEl).setName('批注').setHeading();

		// 旧版（同版本早期构建）下拉存储的颜色键 → hex，仅供回显迁移；新版本一律存 hex
		const LEGACY_COLOR_HEX: Record<string, string> = {
			yellow: '#f2c14e', green: '#7bc47f', blue: '#64a6e8', pink: '#ef8a8a',
			purple: '#ab8de8', red: '#dd6a58', orangered: '#c0492f',
		};
		const toHex = (v: string | undefined): string =>
			(v && (LEGACY_COLOR_HEX[v] ?? (/^#[0-9a-fA-F]{3,8}$/.test(v) ? v : undefined))) ?? '';

		new Setting(containerEl)
			.setName('高亮默认颜色')
			.setDesc('「批注」与高亮色点创建的高亮标注使用的默认颜色')
			.addColorPicker((cp) =>
				cp.setValue(toHex(this.plugin.settings.highlightColor) || '#dd6a58').onChange(async (v) => {
					this.plugin.settings.highlightColor = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('直线默认颜色')
			.setDesc('选区工具条「U」创建的直线标注使用的颜色')
			.addColorPicker((cp) =>
				cp.setValue(toHex(this.plugin.settings.underlineColor) || '#c0492f').onChange(async (v) => {
					this.plugin.settings.underlineColor = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('波浪线默认颜色')
			.setDesc('选区工具条「~」创建的波浪线标注使用的颜色')
			.addColorPicker((cp) =>
				cp.setValue(toHex(this.plugin.settings.wavyColor) || '#ab8de8').onChange(async (v) => {
					this.plugin.settings.wavyColor = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('侧边栏批注排序')
			.setDesc('同一章节内批注的排列方式：行文顺序 = 按标注在正文中的先后位置排列，适合通读回顾；批注时间 = 按创建先后排列（默认）')
			.addDropdown((drop) =>
				drop
					.addOption('time', '按批注时间（创建先后）')
					.addOption('document', '按行文顺序（上下文先后）')
					.setValue(this.plugin.settings.annotationSort ?? 'time')
					.onChange(async (v) => {
						this.plugin.settings.annotationSort = v === 'document' ? 'document' : 'time';
						await this.plugin.saveSettings();
						// 立即刷新已打开的侧边栏批注 tab
						this.plugin.refreshShelf();
					}),
			);

		// ── 笔记导出（对齐 fleur-pdf：扫描 vault 文件夹下拉选择，导出时自动建目录） ──
		new Setting(containerEl).setName('笔记导出').setHeading();

		// 直接枚举 vault 里的文件夹（**含空文件夹**），与 fleur-pdf 同款做法。
		// ⚠️ 不要改回「从 getAllLoadedFiles 的路径反推祖先目录」——那个写法只能由后代
		// 反推祖先，空文件夹（以及只含 .DS_Store 之类隐藏文件的文件夹）永远推不出来，
		// 表现为「点击下拉看不到空文件夹」。两个漏点说明见 src/folders.ts。
		// getAllFolders() @since 1.6.6（本插件 minAppVersion 1.7.2），默认不含根目录，
		// 所以根选项单独加。
		const folderSet = new Set<string>(['']);
		for (const p of collectFolderPaths(this.app.vault.getAllFolders().map((f) => f.path))) {
			folderSet.add(p);
		}

		new Setting(containerEl)
			.setName('导出文件夹')
			.setDesc('批注笔记的存放位置（默认 FleurEpub，导出时自动创建）')
			.addDropdown((drop) => {
				drop.addOption('', 'Vault 根目录');
				// 当前设置值（如默认 FleurEpub）尚未创建时也要出现在选项里，避免回显错位
				const current = this.plugin.settings.noteFolder ?? '';
				if (current && !folderSet.has(current)) folderSet.add(current);
				for (const folder of Array.from(folderSet).sort()) {
					if (folder) drop.addOption(folder, folder);
				}
				drop.setValue(current).onChange(async (value) => {
					this.plugin.settings.noteFolder = value;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName('跨设备同步批注数据')
			.setDesc(
				'开启后，批注、高亮与阅读进度改存到 Vault 内 FleurEpub/data 目录，可被 Remotely Save 等同步插件同步到其他设备（旧数据自动迁过去，原位置保留作备份）。' +
					'需在每台设备上分别开启；关闭则数据存回配置目录，Vault 内已同步的副本保留不动。',
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.syncDataToVault ?? false).onChange(async (v) => {
					this.plugin.settings.syncDataToVault = v;
					if (v) {
						// 先迁移再持久化：确保首次开启时 Vault 目录里就是完整数据
						await this.plugin.migrateDataDirIntoVault();
					}
					await this.plugin.saveSettings();
				}),
			);

		// ── 对照翻译（引擎选择；微软机翻免密钥，AI 走下方 AI 配置） ──
		// ── 词典查词（桥接 FleurDict） ──
		new Setting(containerEl).setName('词典查词（FleurDict）').setHeading();

		const dictAvailable = getFleurDictBridge(this.plugin.app) != null;
		const dictHint = containerEl.createEl('p', {
			text: dictAvailable
				? '已检测到 FleurDict：阅读页选中单词 / 短语可查词（含 AI 详解、加入生词本），选中句子可 AI 翻译。'
				: '未检测到 FleurDict（或版本低于 1.5.12）：安装并启用后，阅读页会自动出现查词入口；未安装不影响其他功能。',
			cls: 'setting-item-description',
		});

		new Setting(containerEl)
			.setName('查词来源')
			.setDesc('选中单词 / 短语查词时使用的词典（只影响 fleur-epub 内的查词）')
			.addDropdown((drop) =>
				drop
					.addOption('youdao', '有道词典（英汉释义）')
					.addOption('free-dict', 'Free Dictionary（英文释义）')
					.setValue(this.plugin.settings.dictSource)
					.onChange(async (v) => {
						this.plugin.settings.dictSource = v === 'free-dict' ? 'free-dict' : 'youdao';
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName('生词本与 FleurDict 同步')
			.setDesc('开启 = 加入生词本时写入 FleurDict 词库（闪卡复习、生词高亮、欧路同步全链路生效）；关闭 = 存入 fleur-epub 独立生词本，与 FleurDict 互不影响')
			.addToggle((t) =>
				t.setValue(this.plugin.settings.dictSyncWordbook).onChange(async (v) => {
					this.plugin.settings.dictSyncWordbook = v;
					await this.plugin.saveSettings();
					this.display();
				}),
			);

		// 独立生词本条目始终显示：同步关闭时是主词库；同步开启时也可能有历史遗留
		// 词条（开同步前落的词「保留不动」，仍需管理入口），为空且同步开则只提示。
		{
			const count = this.plugin.settings.wordbook.length;
			const desc = this.plugin.settings.dictSyncWordbook
				? count > 0
					? `另有 ${count} 条历史词条存于本插件（开启同步前落的词，保留不动；新查的词已写入 FleurDict）`
					: '为空（开启同步中：新查的词将写入 FleurDict 词库）'
				: `当前 ${count} 词（存于本插件 data.json；勾选上方同步后新查的词将写入 FleurDict，已有词条保留不动）`;
			const entry = new Setting(containerEl).setName('独立生词本').setDesc(desc);
			// 同步开 + 独立词库为空 → 无可管理内容，不给按钮
			if (count > 0) {
				entry.addButton((b) =>
					b.setButtonText('管理').onClick(() => {
						new WordbookManagerModal(this.plugin).open();
					}),
				);
			}
		}

		// ── 独立生词本跨设备同步（与 FleurDict 同步互不相干：只管本插件的独立词库） ──
		new Setting(containerEl)
			.setName('生词本跨设备同步')
			.setDesc(
				'开启后，独立生词本双向同步到 Vault 内 FleurEpub/data/wordbook.json，可被 Remotely Save / iCloud 等同步到其他设备（增删改全同步，删除走墓碑不会复活；data.json 保留作本机回退）。' +
					'需在每台设备上分别开启；仅 dictSyncWordbook 关闭（独立词库）时有意义。',
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.wordbookSync ?? false).onChange(async (v) => {
					this.plugin.settings.wordbookSync = v;
					await this.plugin.saveSettings();
					if (v) {
						// 首次开启即迁移：把本机 data.json 里的存量词条合并进 vault 文件
						const changed = await this.plugin.wordbookSync.pullAndMerge('local-change');
						if (changed) this.plugin.app.workspace.trigger('fleur-epub:wordbook-changed');
					}
				}),
			);

		// ── 隐私与安全 ──
		new Setting(containerEl).setName('隐私与安全').setHeading();
		new Setting(containerEl)
			.setName('允许 Markdown 远程图片')
			.setDesc('默认关闭：批注 / AI 回答 / 导出笔记中的 http(s) 图片会被替换为占位文本，渲染时不向第三方图片主机发起请求（防追踪像素与 IP 暴露）。开启后按普通 Markdown 加载远程图片')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.allowRemoteImages === true).onChange(async (v) => {
					this.plugin.settings.allowRemoteImages = v;
					await this.plugin.saveSettings();
				}),
			);

		// ── 对照翻译 ──
		new Setting(containerEl).setName('对照翻译').setHeading();

		new Setting(containerEl)
			.setName('翻译引擎')
			.setDesc('微软机翻：免密钥、速度快、不消耗 AI 额度，但不支持文言文→白话（文言段落会保持原样）；AI 翻译：质量更高且支持文言文，需在下方配置 API Key')
			.addDropdown((drop) =>
				drop
					.addOption('ai', 'AI 翻译（支持文言文）')
					.addOption('microsoft', '微软机翻（免费快速）')
					.setValue(this.plugin.settings.translationEngine ?? 'ai')
					.onChange(async (v) => {
						this.plugin.settings.translationEngine = v === 'microsoft' ? 'microsoft' : 'ai';
						await this.plugin.saveSettings();
					}),
			);

		// ── AI 配置（与 fleur-pdf 对齐：多提供商 + 提示词详情预览 + 测试连接） ──
		new Setting(containerEl).setName('AI 配置').setHeading();

		// 预置提供商默认值见模块级 PROVIDER_DEFAULTS

		new Setting(containerEl)
			.setName('AI 提供商')
			.setDesc('选择 AI 服务提供商（均为 OpenAI 兼容接口；切换后自动填入该家的 Base URL 与默认模型）')
			.addDropdown((drop) =>
				drop
					.addOption('deepseek', 'DeepSeek（默认）')
					.addOption('zhipu', '智谱 AI · GLM')
					.addOption('moonshot', '月之暗面 · Kimi')
					.addOption('qwen', '阿里 · 通义千问')
					.addOption('doubao', '字节 · 豆包（火山方舟）')
					.addOption('minimax', 'MiniMax')
					.addOption('openai', 'OpenAI / 其他兼容接口')
					.setValue(this.plugin.settings.aiProvider)
					.onChange(async (value) => {
						this.plugin.settings.aiProvider = value;
						const defaults = PROVIDER_DEFAULTS[value];
						if (defaults) {
							this.plugin.settings.baseUrl = defaults.baseUrl;
							this.plugin.settings.model = defaults.model;
							// 用户主动切换提供商 → 把 API Key 绑定到新端点主机
							const ep = validateAiEndpoint(defaults.baseUrl);
							if (ep.ok) saveBoundAiKeyHost(ep.host);
						}
						await this.plugin.saveSettings();
						this.display(); // 重渲染以同步 Base URL 与模型显示
					}),
			);

		// 密钥存储位置
		const secretSection = containerEl.createDiv('fleurepub-settings-section');
		new Setting(secretSection).setHeading().setName('密钥存储');

		secretSection.createEl('p', {
			text: '决定 API Key 保存在哪里。切换后密钥会自动搬到新位置，不会丢失，也不需要重新填写。',
			cls: 'setting-item-description',
		});

		new Setting(secretSection)
			.setName('密钥保存位置')
			.setDesc(
				this.plugin.secretStorageAvailable
					? '系统钥匙串更安全，但密钥不进 vault，因此每台设备都要各自填写一次；data.json 可随 vault 同步给多台设备共用，代价是密钥以明文保存在仓库中。'
					: '当前 Obsidian 版本不支持系统钥匙串，密钥只能明文保存在 data.json。',
			)
			.addDropdown((dropdown) => {
				dropdown.addOption('system', '系统钥匙串（推荐）');
				dropdown.addOption('vault', 'data.json（随 vault 同步）');
				dropdown.setValue(this.plugin.secretBackend);
				if (!this.plugin.secretStorageAvailable) {
					dropdown.setDisabled(true);
				}
				dropdown.onChange(async (value) => {
					const mode = value === 'vault' ? 'vault' : 'system';
					const result = await this.plugin.setSecretStorageMode(mode);
					if (!result.ok) {
						new Notice('FleurEPUB：密钥移入系统钥匙串失败，已保持原设置');
					} else if (mode === 'vault') {
						new Notice('FleurEPUB：密钥将以明文保存在 data.json，并随 vault 同步');
					} else {
						new Notice('FleurEPUB：密钥已移入系统钥匙串，data.json 中不再保存明文');
					}
					// 重新渲染，让密钥说明与警告同步更新
					this.display();
				});
			});

		if (this.plugin.secretStorageAvailable && this.plugin.secretBackend === 'vault') {
			secretSection.createEl('p', {
				text: '注意：当前为明文存储。密钥会随 Obsidian Sync / iCloud / OneDrive 上传到云端，请确认你接受这一点。',
				cls: 'setting-item-description mod-warning',
			});
		}

		new Setting(containerEl)
			.setName('API Key')
			.setDesc(this.secretDesc())
			.addText((text) => {
				text
					.setPlaceholder('sk-…')
					.setValue(this.plugin.settings.apiKey)
					.onChange(async (v) => {
						this.plugin.settings.apiKey = v.trim();
						// 填写 Key 不无条件信任当前 Base URL：仅已有绑定且主机一致，或端点恰为官方预设主机时绑定
						if (this.plugin.settings.apiKey) {
							const ep = validateAiEndpoint(this.plugin.settings.baseUrl);
							const preset = PROVIDER_DEFAULTS[this.plugin.settings.aiProvider]?.baseUrl ?? '';
							if (ep.ok && shouldBindKeyHost(loadBoundAiKeyHost(), ep.host, preset)) {
								saveBoundAiKeyHost(ep.host);
							}
						}
						await this.plugin.saveSettings();
					});
				text.inputEl.type = 'password';
				text.inputEl.autocomplete = 'off';
			});

		new Setting(containerEl)
			.setName('Base URL')
			.setDesc(`OpenAI 兼容接口地址（必须 https；本机 localhost 可用 http；地址与 API Key 主机绑定，防密钥被改道）。当前绑定主机：${loadBoundAiKeyHost() ?? '未绑定（修改 Base URL 确认新端点后绑定）'}`)
			.addText((text) => {
				text
					.setPlaceholder('https://api.deepseek.com/v1')
					.setValue(this.plugin.settings.baseUrl)
					.onChange(async (v) => {
						const ep = validateAiEndpoint(v);
						if (!ep.ok) return; // 非法/非 https 值不落盘；失焦时提示并还原
						this.plugin.settings.baseUrl = ep.url;
						// 用户主动修改 Base URL → 视为确认新端点，更新主机绑定
						saveBoundAiKeyHost(ep.host);
						await this.plugin.saveSettings();
					});
				text.inputEl.addEventListener('blur', () => {
					// 必须校验输入框当前文本：非法输入不会落盘，settings.baseUrl 仍是旧值
					const ep = validateAiEndpoint(text.inputEl.value);
					if (!ep.ok) {
						new Notice(`FleurEPUB：${ep.error}`);
						text.setValue(this.plugin.settings.baseUrl);
					}
				});
			});

		new Setting(containerEl)
			.setName('模型')
			.setDesc('使用的 AI 模型（豆包填推理接入点 ID）')
			.addText((text) =>
				text
					.setPlaceholder(DEEPSEEK_DEFAULT_MODEL)
					.setValue(this.plugin.settings.model)
					.onChange(async (v) => {
						this.plugin.settings.model = v.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName('AI 温度')
			.setDesc('控制输出的随机性。值越高（如 1.0）越多样，值越低（如 0.1）越保守；开启下方「深度思考」时该设置不生效')
			.addSlider((slider) =>
				slider
					.setLimits(0, 1, 0.1)
					.setValue(this.plugin.settings.temperature)
					.setDynamicTooltip()
					.onChange(async (v) => {
						this.plugin.settings.temperature = v;
						await this.plugin.saveSettings();
					}),
			);

		// DeepSeek 深度思考：官方 V4 系模型默认开启思考，会拖慢首字并让温度失效，这里默认关闭、留给用户自选
		new Setting(containerEl)
			.setName('深度思考（DeepSeek）')
			.setDesc('默认关闭以保证回答速度。开启后 DeepSeek 官方模型（deepseek-flash / deepseek-v4-pro）会先思考再作答，内容更严谨，但首字更慢、消耗更多 token，且「AI 温度」不生效；仅对官方 DeepSeek 端点生效，其它提供商不受影响')
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.deepseekThinking === true)
					.onChange(async (v) => {
						this.plugin.settings.deepseekThinking = v;
						await this.plugin.saveSettings();
					}),
			);

		// 提示词模式（预设选项卡 + 详情区展示完整提示词）
		// 切换模式时只重绘下方详情区，不重建整个面板（避免设置窗口自行滚动）
		let dropdownComp: DropdownComponent | null = null;

		new Setting(containerEl)
			.setName('提示词模式')
			.setDesc('选择 AI 生成批注时的角色定位，下方展示完整提示词，可随时切换')
			.addDropdown((drop) => {
				dropdownComp = drop;
				for (const p of PROMPT_PRESETS) drop.addOption(p.key, p.label);
				drop
					.setValue(this.plugin.settings.promptPreset)
					.onChange(async (value) => {
						this.plugin.settings.promptPreset = value as PromptPresetKey;
						await this.plugin.saveSettings();
						renderPromptDetail();
					});
			});

		const promptDetailEl = containerEl.createDiv('fleur-epub-setting-prompt-detail');

		const renderPromptDetail = () => {
			promptDetailEl.empty();
			const preset = getPromptPreset(this.plugin.settings.promptPreset) ?? PROMPT_PRESETS[0];
			const baseLimit = this.plugin.settings.annotationLimit || ANNOTATION_DEFAULT_BASE_LIMIT;

			if (isCustomPresetKey(this.plugin.settings.promptPreset)) {
				// 三个自定义槽位（对齐 FleurAnnotation）：当前选中的槽位加高亮提示
				const activeSlot = this.plugin.settings.promptPreset === 'custom-1' ? 1
					: this.plugin.settings.promptPreset === 'custom-2' ? 2 : 3;
				for (let i = 1; i <= 3; i++) {
					new Setting(promptDetailEl)
						.setName(`自定义提示词 ${i}${i === activeSlot ? '（当前使用）' : ''}`)
						.setDesc(i === 1 ? '留空则回落到「默认」模式' : '')
						.setClass('fleur-epub-setting-block')
						.addTextArea((ta) => {
							ta.setPlaceholder('在此写下你自己的系统提示词。例如：你是一位……请根据用户选中的文本……')
								.setValue(this.plugin.settings.customPrompts[i - 1] ?? '')
								.onChange(async (value) => {
									this.plugin.settings.customPrompts[i - 1] = value;
									await this.plugin.saveSettings();
								});
							ta.inputEl.setCssStyles({ width: '100%', minHeight: i === activeSlot ? '170px' : '90px' });
						});
				}
			} else {
				const previewSetting = new Setting(promptDetailEl)
					.setName('当前提示词（完整内容）')
					.setDesc(`仅侧边栏批注受 ${baseLimit} 字限制（原文过长自动放宽），正文「询问 AI」不限。`);

				const previewWrap = previewSetting.controlEl.createDiv('fleur-epub-setting-prompt-block');
				const preview = previewWrap.createDiv('fleur-epub-setting-prompt-preview');
				preview.textContent = getPresetPreview(preset, baseLimit);

				previewSetting.addExtraButton((btn) =>
					btn
						.setIcon('pencil')
						.setTooltip('以此为基础改为自定义 1')
						.onClick(async () => {
							this.plugin.settings.promptPreset = 'custom-1';
							this.plugin.settings.customPrompts[0] = preset.body;
							await this.plugin.saveSettings();
							dropdownComp?.setValue('custom-1');
							renderPromptDetail();
						}),
				);
			}
		};

		renderPromptDetail();

		// 侧边栏 AI 批注字数上限（正文「询问 AI」不受此限制）
		new Setting(containerEl)
			.setName('批注字数上限')
			.setDesc('侧边栏「AI 生成批注」的输出基准字数。选中原文较长时上限会自动放宽；正文「询问 AI」不设字数限制')
			.addSlider((slider) =>
				slider
					.setLimits(100, 600, 10)
					.setValue(this.plugin.settings.annotationLimit || ANNOTATION_DEFAULT_BASE_LIMIT)
					.setDynamicTooltip()
					.onChange(async (v) => {
						this.plugin.settings.annotationLimit = v;
						await this.plugin.saveSettings();
						renderPromptDetail();
					}),
			);

		// 测试连接
		const testSetting = new Setting(containerEl);
		testSetting.setName('测试连接');
		testSetting.setDesc('验证 API 配置是否正确');
		testSetting.addButton((btn) => {
			btn.setButtonText('测试').onClick(async () => {
				const { baseUrl, apiKey, model, deepseekThinking } = this.plugin.settings;
				// 与正文请求共用端点护栏（https + API Key 主机绑定），避免测试连接绕过校验
				const endpoint = checkAiRequestEndpoint({
					baseUrl,
					apiKey,
					boundHost: loadBoundAiKeyHost(),
					requireBinding: this.plugin.secretBackend === 'system' && this.plugin.secretStorageAvailable,
				});
				if (!endpoint.ok) {
					new Notice(`FleurEPUB：${endpoint.error}`, 5000);
					btn.setButtonText('✗ 配置未通过');
					btn.buttonEl.addClass('fleur-epub-setting-test-error');
					window.setTimeout(() => {
						btn.setButtonText('测试');
						btn.buttonEl.removeClass('fleur-epub-setting-test-error');
					}, 3000);
					return;
				}
				btn.setButtonText('测试中...');
				btn.setDisabled(true);
				try {
					// 与正文请求一致：DeepSeek 默认关闭思考模式，避免「测试连接」也卡在思考上
					const payload: Record<string, unknown> = {
						model,
						messages: [{ role: 'user', content: 'hi' }],
						max_tokens: 5,
					};
					const thinking = deepSeekThinkingParam(endpoint.url, model, deepseekThinking === true);
					if (thinking) payload.thinking = thinking.thinking;
					const response = await requestUrl({
						url: `${endpoint.url}/chat/completions`,
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							Authorization: `Bearer ${apiKey}`,
						},
						body: JSON.stringify(payload),
					});
					if (response.status >= 200 && response.status < 300) {
						btn.setButtonText('✓ 连接成功');
						btn.buttonEl.addClass('fleur-epub-setting-test-success');
					} else {
						btn.setButtonText(`✗ 失败 (${response.status})`);
						btn.buttonEl.addClass('fleur-epub-setting-test-error');
					}
				} catch (_e) {
					btn.setButtonText('✗ 网络错误');
					btn.buttonEl.addClass('fleur-epub-setting-test-error');
				}
				window.setTimeout(() => {
					btn.setButtonText('测试');
					btn.setDisabled(false);
					btn.buttonEl.removeClass('fleur-epub-setting-test-success', 'fleur-epub-setting-test-error');
				}, 3000);
			});
		});
		// ── 听书（统一声音 / 云端密钥） ──
		new Setting(containerEl).setName('听书').setHeading();

		const settings = this.plugin.settings;
		const systemTtsOk = ReaderTTS.supported();
		const systemVoices = this.systemVoices();
		// Chrome 首次 getVoices() 常为空，声源到达后重绘一次（只挂一次）
		if (systemTtsOk && !systemVoices.length) {
			const onVoices = () => {
				window.speechSynthesis?.removeEventListener?.('voiceschanged', onVoices);
				this.display();
			};
			window.speechSynthesis?.addEventListener?.('voiceschanged', onVoices);
		}

		new Setting(containerEl)
			.setName('默认朗读声音')
			.setDesc(
				systemTtsOk
					? '系统声音免费离线；云端声音更自然，需填写对应密钥。播放器里也可随时切换。'
					: '当前平台不提供系统声音；请选择云端声音并填写对应密钥。播放器里也可随时切换。',
			)
			.addDropdown((drop) => {
				const seen = new Set<string>();
				const add = (value: string, label: string) => {
					if (seen.has(value)) return;
					seen.add(value);
					drop.addOption(value, label);
				};
				if (systemTtsOk) {
					add('system:', '系统 · 自动（跟随章节语言）');
					for (const v of systemVoices) {
						add(`system:${v.voiceURI}`, `系统 · ${v.name}（${v.lang}）`);
					}
				}
				for (const preset of Object.values(TTS_PROVIDERS)) {
					for (const v of preset.voices) {
						add(
							`${preset.id}:${v.id}`,
							`${preset.shortLabel} · ${v.label}${v.note ? `（${v.note}）` : ''}`,
						);
					}
				}
				add('custom:', '自定义 · 下方 OpenAI 兼容接口');
				const current = currentSelectionKey(settings);
				// 旧配置的自定义音色保留为可选项，避免下拉显示空白
				if (!seen.has(current)) {
					add(current, this.describeTtsSelection(settings, systemVoices));
				}
				drop.setValue(current).onChange(async (value) => {
					const sep = value.indexOf(':');
					const provider = value.slice(0, sep);
					const voiceId = value.slice(sep + 1);
					if (provider === 'system') {
						applyVoiceSelection(settings, 'system', voiceId);
					} else if (provider === 'custom') {
						settings.ttsEngine = 'online';
						settings.ttsOnlineProvider = 'custom';
						if (!settings.ttsOnlineModel.trim()) settings.ttsOnlineModel = TTS_PROVIDERS.custom.model;
						if (!settings.ttsOnlineVoice.trim()) settings.ttsOnlineVoice = 'alloy';
					} else if (isCloudProvider(provider)) {
						applyVoiceSelection(settings, provider, voiceId);
					}
					await this.plugin.saveSettings();
					this.display();
				});
			});

		if (!systemTtsOk && settings.ttsEngine === 'system') {
			containerEl.createEl('p', {
				text: '提示：本平台无法使用系统声音，实际朗读会自动改用云端声音（需下方配置）。',
				cls: 'setting-item-description mod-warning',
			});
		}

		// ── 在线语音服务：每家一张可展开卡，接口与模型预填官方默认值 ──
		// 密钥按提供商独立保存；接口/模型也可每家单独覆盖，互不串号。
		new Setting(containerEl).setName('在线语音服务').setHeading();
		containerEl.createEl('p', {
			text: '内置服务已按官方文档预填接口与模型，通常只需填写密钥。密钥与 AI 密钥同一存储位置（系统钥匙串 / data.json），各设备需分别填写。',
			cls: 'setting-item-description',
		});

		const keyFields: Record<
			'openai' | 'siliconflow' | 'doubao' | 'qwen' | 'tencent',
			| 'ttsOpenaiApiKey'
			| 'ttsSiliconflowApiKey'
			| 'ttsDoubaoApiKey'
			| 'ttsQwenApiKey'
			| 'ttsTencentSecretId'
		> = {
			openai: 'ttsOpenaiApiKey',
			siliconflow: 'ttsSiliconflowApiKey',
			doubao: 'ttsDoubaoApiKey',
			qwen: 'ttsQwenApiKey',
			tencent: 'ttsTencentSecretId',
		};

		const doubaoKeyHint = (channel: string): string =>
			channel === 'agentplan'
				? '使用火山方舟 Agent Plan 控制台创建的套餐专属 API Key；语音技术控制台的 Key 与普通方舟推理 Key 都不通用。'
				: '使用火山引擎「语音技术 → API Key 管理」里的 API Key；它只适用于标准通道，方舟推理 Key 不能填在这里。';

		for (const provider of ['openai', 'siliconflow', 'doubao', 'qwen', 'tencent'] as const) {
			const preset = TTS_PROVIDERS[provider];
			const field = keyFields[provider];
			const secretField = preset.secretKeyField as 'ttsTencentSecretKey' | undefined;
			const active = settings.ttsOnlineProvider === provider;
			const card = containerEl.createEl('details', { cls: 'fleur-epub-provider-card' });
			if (active) card.setAttr('open', '');
			const summary = card.createEl('summary', { cls: 'fleur-epub-provider-summary' });
			summary.createSpan({ cls: 'fleur-epub-provider-name', text: preset.label });
			if (active) summary.createSpan({ cls: 'fleur-epub-provider-tag', text: '当前使用' });
			const configured = providerReady(settings, provider);
			const state = summary.createSpan({
				cls: `fleur-epub-provider-state${configured ? ' is-ready' : ''}`,
				text: configured ? '已配置' : '未配置',
			});
			const body = card.createDiv('fleur-epub-provider-body');
			const config = providerConfig(settings, provider);
			let keyDescEl: HTMLElement | null = null;
			const refreshState = () => {
				const ready = providerReady(settings, provider);
				state.setText(ready ? '已配置' : '未配置');
				state.toggleClass('is-ready', ready);
			};

			// 豆包有两条同协议但不同端点/密钥的通道，必须让用户明确选，避免把
			// AgentPlan 套餐 Key 打到标准语音端点（或反过来）后得到 401。
			if (provider === 'doubao') {
				const channel = config.channel ?? 'standard';
				new Setting(body)
					.setName('接入方式')
					.setDesc(
						'标准通道拼 /api/v3/tts/unidirectional；AgentPlan 通道拼 /api/v3/plan/tts/unidirectional。两边的密钥不通用。',
					)
					.addDropdown((drop) => {
						drop
							.addOption('standard', '豆包语音合成（标准）')
							.addOption('agentplan', '火山方舟 Agent Plan')
							.setValue(channel)
							.onChange(async (v) => {
								setProviderConfig(settings, provider, {
									channel: v === 'agentplan' ? 'agentplan' : 'standard',
								});
								await this.plugin.saveSettings();
								keyDescEl?.setText(doubaoKeyHint(v));
							});
					});
			}

			// 旧版单一密钥曾用于 OpenAI 兼容系：首次展示时带入，编辑后写入新字段
			const currentKey =
				settings[field] || (provider === 'openai' ? settings.ttsOnlineApiKey : '');
			const apiKeySetting = new Setting(body)
				.setName(preset.keyLabel ?? 'API Key')
				.setDesc(
					provider === 'doubao'
						? doubaoKeyHint(config.channel ?? 'standard')
						: (preset.hint ?? ''),
				)
				.addText((text) => {
					text
						.setPlaceholder(preset.keyPlaceholder ?? 'sk-…')
						.setValue(currentKey)
						.onChange(async (v) => {
							settings[field] = v.trim();
							// 填写密钥：仅已有绑定且主机一致，或端点恰为该提供商官方预设主机时自动绑定
							if (v.trim()) {
								const ep = validateAiEndpoint(providerConfig(settings, provider).baseUrl);
								if (ep.ok && shouldBindKeyHost(loadBoundTtsKeyHost(provider), ep.host, preset.baseUrl)) {
									saveBoundTtsKeyHost(provider, ep.host);
								}
							}
							await this.plugin.saveSettings();
							refreshState();
						});
					text.inputEl.type = 'password';
					text.inputEl.autocomplete = 'off';
					text.inputEl.spellcheck = false;
				});
			keyDescEl = apiKeySetting.descEl;

			// 双密钥服务（腾讯云）：SecretKey 只在本机参与 TC3 签名，从不发出。
			if (secretField) {
				new Setting(body)
					.setName('SecretKey')
					.setDesc('与 SecretId 配对；只在本机参与签名，不会写进请求头、URL 或笔记。')
					.addText((text) => {
						text
							.setPlaceholder('SecretKey')
							.setValue(settings[secretField])
							.onChange(async (v) => {
								settings[secretField] = v.trim();
								await this.plugin.saveSettings();
								refreshState();
							});
						text.inputEl.type = 'password';
						text.inputEl.autocomplete = 'off';
						text.inputEl.spellcheck = false;
					});
			}

			const endpointHint =
				provider === 'doubao'
					? '标准通道自动拼 /api/v3/tts/unidirectional，AgentPlan 通道自动拼 /api/v3/plan/tts/unidirectional'
					: provider === 'qwen'
						? '请求自动拼到 /api/v1/services/aigc/multimodal-generation/generation'
						: provider === 'tencent'
							? 'TextToVoice 接口，POST 到该地址，TC3-HMAC-SHA256 签名'
							: '请求自动拼到 /audio/speech';
			new Setting(body)
				.setName('接口地址')
				.setDesc(`默认 ${preset.baseUrl}，${endpointHint}；使用自建代理时可改（必须 https，本机 localhost 例外）`)
				.addText((text) => {
					text
						.setPlaceholder(preset.baseUrl)
						.setValue(config.baseUrl)
						.onChange(async (v) => {
							const raw = v.trim().replace(/\/+$/, '');
							const ep = validateAiEndpoint(raw || preset.baseUrl);
							if (!ep.ok) return; // 非 https / 非法值不落盘，失焦时提示并还原
							setProviderConfig(settings, provider, { baseUrl: raw });
							// 用户主动修改地址 → 视为确认新端点，更新该提供商的密钥主机绑定
							saveBoundTtsKeyHost(provider, ep.host);
							await this.plugin.saveSettings();
						});
					text.inputEl.addEventListener('blur', () => {
						const typed = text.inputEl.value.trim().replace(/\/+$/, '');
						const ep = validateAiEndpoint(typed || preset.baseUrl);
						if (!ep.ok) {
							new Notice(`FleurEPUB：${ep.error}`);
							text.setValue(providerConfig(settings, provider).baseUrl);
						}
					});
				});

			// 模型改为下拉：预设值来自官方文档，不再让用户凭记忆手填
			new Setting(body)
				.setName('模型')
				.setDesc(
					provider === 'doubao'
						? '豆包语音合成 2.0 的资源 ID，决定计费与可用音色。'
						: provider === 'tencent'
							? 'TextToVoice 接口版本（固定 2019-08-23）。'
							: '服务商当前可用的语音模型。',
				)
				.addDropdown((drop) => {
					const ids = new Set<string>();
					for (const m of preset.models) {
						drop.addOption(m.id, m.label);
						ids.add(m.id);
					}
					// 旧配置或手填值不在预设里时也要能回显
					if (config.model && !ids.has(config.model)) {
						drop.addOption(config.model, config.model);
					}
					drop.setValue(config.model).onChange(async (v) => {
						setProviderConfig(settings, provider, { model: v });
						await this.plugin.saveSettings();
					});
				});
		}

		// 自定义服务：任意 OpenAI 兼容 /audio/speech，接口与模型由用户给出
		{
			const active = settings.ttsOnlineProvider === 'custom';
			const configured = Boolean(providerApiKey(settings, 'custom'));
			const card = containerEl.createEl('details', { cls: 'fleur-epub-provider-card' });
			if (active) card.setAttr('open', '');
			const summary = card.createEl('summary', { cls: 'fleur-epub-provider-summary' });
			summary.createSpan({ cls: 'fleur-epub-provider-name', text: '自定义 · OpenAI 兼容' });
			if (active) summary.createSpan({ cls: 'fleur-epub-provider-tag', text: '当前使用' });
			const state = summary.createSpan({
				cls: `fleur-epub-provider-state${configured ? ' is-ready' : ''}`,
				text: configured ? '已配置' : '未配置',
			});
			summary.createSpan({
				cls: 'fleur-epub-provider-hint',
				text: '仅 OpenAI 兼容 /audio/speech；方舟 AgentPlan 请用「豆包」卡',
			});
			const body = card.createDiv('fleur-epub-provider-body');
			const customConfig = providerConfig(settings, 'custom');

			new Setting(body)
				.setName('API Key')
				.setDesc('仅自定义接口使用；不借用其他提供商的密钥')
				.addText((text) => {
					text
						.setPlaceholder('sk-…')
						.setValue(settings.ttsCustomApiKey)
						.onChange(async (v) => {
							settings.ttsCustomApiKey = v.trim();
							if (v.trim()) {
								const ep = validateAiEndpoint(providerConfig(settings, 'custom').baseUrl);
								if (ep.ok && shouldBindKeyHost(loadBoundTtsKeyHost('custom'), ep.host, '')) {
									saveBoundTtsKeyHost('custom', ep.host);
								}
							}
							await this.plugin.saveSettings();
							const ready = Boolean(v.trim());
							state.setText(ready ? '已配置' : '未配置');
							state.toggleClass('is-ready', ready);
						});
					text.inputEl.type = 'password';
					text.inputEl.autocomplete = 'off';
				});

			new Setting(body)
				.setName('接口地址')
				.setDesc('Base URL，末尾不带斜杠（必须 https，本机 localhost 例外）')
				.addText((text) => {
					text
						.setPlaceholder('https://example.com/v1')
						.setValue(customConfig.baseUrl)
						.onChange(async (v) => {
							const raw = v.trim().replace(/\/+$/, '');
							const ep = validateAiEndpoint(raw);
							if (!ep.ok) return; // 自定义地址必填且必须 https（本机 localhost 例外）
							settings.ttsOnlineBaseUrl = raw;
							saveBoundTtsKeyHost('custom', ep.host);
							await this.plugin.saveSettings();
						});
					text.inputEl.addEventListener('blur', () => {
						const ep = validateAiEndpoint(text.inputEl.value.trim());
						if (!ep.ok) {
							new Notice(`FleurEPUB：${ep.error}`);
							text.setValue(providerConfig(settings, 'custom').baseUrl);
						}
					});
				});

			new Setting(body)
				.setName('模型')
				.setDesc('由服务商文档给出，例如 tts-1')
				.addText((text) =>
					text
						.setPlaceholder('tts-1')
						.setValue(customConfig.model)
						.onChange(async (v) => {
							settings.ttsOnlineModel = v.trim();
							await this.plugin.saveSettings();
						}),
				);

			new Setting(body)
				.setName('音色 id')
				.setDesc('由服务商文档给出，例如 alloy 或自定义音色名')
				.addText((text) =>
					text
						.setPlaceholder('alloy')
						.setValue(settings.ttsOnlineVoice)
						.onChange(async (v) => {
							settings.ttsOnlineVoice = v.trim();
							await this.plugin.saveSettings();
						}),
				);
		}

		// 试听：系统声音直接念；云端合成一句话，验证地址 / 密钥 / 模型 / 音色是否都对
		const ttsTest = new Setting(containerEl);
		ttsTest.setName('试听当前声音');
		ttsTest.setDesc(`${this.describeTtsSelection(settings, systemVoices)} · 合成并播放一句话`);
		ttsTest.addButton((btn) => {
			btn.setButtonText('试听').setCta().onClick(async () => {
				btn.setDisabled(true);
				btn.setButtonText('合成中…');
				try {
					if (settings.ttsEngine === 'system') {
						if (!systemTtsOk) throw new Error('当前平台不支持系统声音');
						const u = new SpeechSynthesisUtterance('这是一段试听语音，配置正常。');
						const voice = systemVoices.find((v) => v.voiceURI === settings.ttsVoiceURI);
						if (voice) {
							u.voice = voice;
							u.lang = voice.lang;
						}
						window.speechSynthesis.speak(u);
					} else {
						const provider = settings.ttsOnlineProvider;
						const config = providerConfig(settings, provider);
						const blob = await synthesizeOnline(
							{
								provider,
								baseUrl: config.baseUrl,
								apiKey: providerApiKey(settings, provider),
								secretKey: providerSecretKey(settings, provider),
								model: config.model,
								channel: config.channel,
								voice: settings.ttsOnlineVoice,
								lang: navigator.language,
								requireKeyBinding: this.plugin.secretBackend === 'system' && this.plugin.secretStorageAvailable,
							},
							'这是一段试听语音，配置正常。',
						);
						const url = URL.createObjectURL(blob);
						const audio = new Audio(url);
						audio.onended = () => URL.revokeObjectURL(url);
						await audio.play();
					}
					btn.setButtonText('✓ 播放中');
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					new Notice(`FleurEPUB：${msg}`, 5000);
					btn.setButtonText('✗ 失败');
				}
				window.setTimeout(() => {
					btn.setButtonText('试听');
					btn.setDisabled(false);
				}, 2600);
			});
		});

		// ── 高级（开发向开关）── 已随「移动端调试模式」移除，暂无剩余条目

		if (scroller) {
			scroller.scrollTop = savedTop;
			// 重建后浏览器可能还有一帧异步布局，下一帧再兜底一次
			requestAnimationFrame(() => {
				scroller.scrollTop = savedTop;
			});
		}
	}

	/** 系统声源：只取中英文，同名变体去重，最多 16 个（下拉不宜过长） */
	private systemVoices(): SpeechSynthesisVoice[] {
		try {
			const all = window.speechSynthesis?.getVoices?.() ?? [];
			const seen = new Set<string>();
			return all
				.filter((v) => /^(zh|en)/i.test(v.lang))
				.filter((v) => {
					const key = v.name.replace(/\s*\([^)]*\)\s*/g, '').trim().toLowerCase();
					if (seen.has(key)) return false;
					seen.add(key);
					return true;
				})
				.slice(0, 16);
		} catch (_e) {
			return [];
		}
	}

	/** 当前声音的一句话描述（下拉兜底项与试听说明共用） */
	private describeTtsSelection(
		settings: FleurEpubSettings,
		systemVoices: SpeechSynthesisVoice[],
	): string {
		if (settings.ttsEngine === 'system') {
			const voice = systemVoices.find((v) => v.voiceURI === settings.ttsVoiceURI);
			return voice ? `系统 · ${voice.name}` : '系统 · 自动';
		}
		const preset = providerPreset(settings.ttsOnlineProvider);
		if (!preset) return '在线声音';
		const voice = preset.voices.find((v) => v.id === settings.ttsOnlineVoice);
		return voice
			? `${preset.shortLabel} · ${voice.label}`
			: `${preset.shortLabel} · ${settings.ttsOnlineVoice || '未选音色'}`;
	}

	/**
	 * 向上找第一个可滚动祖先。注意必须从 el 自身开始找：Obsidian 的设置页
	 * 滚动容器就是 containerEl 本身（框架给它挂了 .vertical-tab-content 类，
	 * overflow-y: auto），从 parentElement 找起会漏掉它，导致恢复失效。
	 */
	private findScrollParent(el: HTMLElement): HTMLElement | null {
		let p: HTMLElement | null = el;
		while (p) {
			const oy = getComputedStyle(p).overflowY;
			if (oy === 'auto' || oy === 'scroll') return p;
			p = p.parentElement;
		}
		return null;
	}

	/**
	 * 描述密钥当前保存在哪里，措辞与「密钥保存位置」设置保持一致。
	 */
	private secretDesc(): string {
		if (!this.plugin.secretStorageAvailable) {
			return 'API Key。当前 Obsidian 版本不支持系统钥匙串，将以明文保存在 data.json。';
		}
		return this.plugin.secretBackend === 'system'
			? 'API Key。已保存在系统钥匙串，不会写入 data.json，也不会随 vault 同步。'
			: 'API Key。当前以明文保存在 data.json，会随 vault 同步到其他设备。';
	}
}
