// DeepSeek 默认模型、思考模式参数与旧配置迁移测试：
// deepseek-chat / deepseek-reasoner 已于 2026-07-24 官方停用，默认与老配置都应落到 deepseek-flash；
// 现役模型默认开启思考，这里要求默认显式关闭（保速度），仅在用户开启且为官方端点时才下发 enabled。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	DEEPSEEK_DEFAULT_MODEL,
	deepSeekThinkingParam,
	isDeepSeekOfficialChat,
	isOfficialDeepSeekEndpoint,
	migrateLegacyDeepSeekModel,
} from '../src/deepseek-model.ts';

test('DeepSeek 默认模型为 deepseek-flash', () => {
	assert.equal(DEEPSEEK_DEFAULT_MODEL, 'deepseek-flash');
});

test('官方端点上的 deepseek-chat 迁移为 deepseek-flash', () => {
	const s = { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' };
	assert.equal(migrateLegacyDeepSeekModel(s), true);
	assert.equal(s.model, 'deepseek-flash');
});

test('官方端点上的 deepseek-reasoner 迁移为 deepseek-flash', () => {
	const s = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner' };
	assert.equal(migrateLegacyDeepSeekModel(s), true);
	assert.equal(s.model, 'deepseek-flash');
});

test('现役模型与其它模型不受迁移影响', () => {
	for (const model of ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash', 'qwen-plus']) {
		const s = { baseUrl: 'https://api.deepseek.com/v1', model };
		assert.equal(migrateLegacyDeepSeekModel(s), false, model);
		assert.equal(s.model, model, model);
	}
});

test('自定义 / 代理端点保持原模型名', () => {
	for (const baseUrl of ['https://my-proxy.example.com/v1', 'https://api.deepseek.com.evil.test/v1', '']) {
		const s = { baseUrl, model: 'deepseek-chat' };
		assert.equal(migrateLegacyDeepSeekModel(s), false, baseUrl);
		assert.equal(s.model, 'deepseek-chat', baseUrl);
	}
});

test('仅官方 DeepSeek 端点 + DeepSeek 模型才下发 thinking 参数', () => {
	assert.equal(isOfficialDeepSeekEndpoint('https://api.deepseek.com/v1'), true);
	assert.equal(isOfficialDeepSeekEndpoint('https://API.DEEPSEEK.COM/v1'), true);
	assert.equal(isOfficialDeepSeekEndpoint('https://api.deepseek.com.evil.test/v1'), false);
	assert.equal(isOfficialDeepSeekEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1'), false);
	assert.equal(isOfficialDeepSeekEndpoint(''), false);

	assert.equal(isDeepSeekOfficialChat('https://api.deepseek.com/v1', 'deepseek-flash'), true);
	assert.equal(isDeepSeekOfficialChat('https://api.deepseek.com/v1', 'deepseek-v4-pro'), true);
	assert.equal(isDeepSeekOfficialChat('https://api.deepseek.com/v1', 'qwen-plus'), false);
	assert.equal(isDeepSeekOfficialChat('https://my-proxy.example.com/v1', 'deepseek-flash'), false);
});

test('思考模式默认关闭：官方端点下发 disabled，用户开启后才下发 enabled', () => {
	assert.deepEqual(
		deepSeekThinkingParam('https://api.deepseek.com/v1', 'deepseek-flash', false),
		{ thinking: { type: 'disabled' } },
	);
	assert.deepEqual(
		deepSeekThinkingParam('https://api.deepseek.com/v1', 'deepseek-v4-pro', true),
		{ thinking: { type: 'enabled' } },
	);
});

test('其它提供商 / 代理端点不带 thinking 字段', () => {
	assert.equal(deepSeekThinkingParam('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-plus', false), null);
	assert.equal(deepSeekThinkingParam('https://api.deepseek.com/v1', 'qwen-plus', false), null);
	assert.equal(deepSeekThinkingParam('https://my-proxy.example.com/v1', 'deepseek-flash', true), null);
	assert.equal(deepSeekThinkingParam('', 'deepseek-flash', false), null);
});
