// AI 端点护栏测试：
// · Base URL 必须 https（仅本机 localhost / 127.0.0.1 / [::1] 允许 http）；
// · 系统钥匙串里的 Key 只发往本机 localStorage 绑定过的主机，同步改 baseUrl 不会改绑定。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	AI_KEY_HOST_STORAGE_KEY,
	TTS_KEY_HOST_STORAGE_PREFIX,
	checkAiRequestEndpoint,
	checkTtsRequestEndpoint,
	isLocalHost,
	loadBoundAiKeyHost,
	loadBoundTtsKeyHost,
	saveBoundAiKeyHost,
	saveBoundTtsKeyHost,
	validateAiEndpoint,
} from '../src/net-guard.ts';

test('validateAiEndpoint：https 端点通过并归一化（去尾斜杠）', () => {
	const r = validateAiEndpoint('  https://api.deepseek.com/v1/  ');
	assert.equal(r.ok, true);
	if (r.ok) {
		assert.equal(r.url, 'https://api.deepseek.com/v1');
		assert.equal(r.host, 'api.deepseek.com');
	}
});

test('validateAiEndpoint：本机 http 允许（localhost / 127.0.0.1 / [::1]）', () => {
	for (const [raw, host] of [
		['http://localhost:11434/v1', 'localhost:11434'],
		['http://127.0.0.1:8080/v1', '127.0.0.1:8080'],
		['http://[::1]:8080/v1', '[::1]:8080'],
	]) {
		const r = validateAiEndpoint(raw);
		assert.equal(r.ok, true, raw);
		if (r.ok) assert.equal(r.host, host);
	}
	assert.equal(isLocalHost('LOCALHOST'), true);
	assert.equal(isLocalHost('192.168.1.10'), false);
});

test('validateAiEndpoint：远程 http、内嵌凭据、查询串、非法地址一律拒绝', () => {
	const bad = [
		'http://api.deepseek.com/v1', // 远程明文
		'http://192.168.1.10:11434/v1', // 局域网明文
		'https://' + ['user', 'pass'].join(':') + '@' + 'api.deepseek.com/v1', // 内嵌凭据（拼接字面量避免被扫描器当成邮箱）
		'https://api.deepseek.com/v1?api_key=x',
		'https://api.deepseek.com/v1#frag',
		'ftp://api.deepseek.com/v1',
		'not a url',
		'',
	];
	for (const raw of bad) {
		const r = validateAiEndpoint(raw);
		assert.equal(r.ok, false, raw);
		if (!r.ok) assert.ok(r.error.length > 0);
	}
});

test('checkAiRequestEndpoint：钥匙串模式严格校验主机绑定', () => {
	const base = 'https://api.deepseek.com/v1';
	// 匹配 → 通过
	let r = checkAiRequestEndpoint({ baseUrl: base, apiKey: 'sk-test', boundHost: 'api.deepseek.com', requireBinding: true });
	assert.equal(r.ok, true);
	// 同步来的 baseUrl 被改成其它主机 → 拒绝（即使仍是 https）
	r = checkAiRequestEndpoint({ baseUrl: 'https://evil.example.com/v1', apiKey: 'sk-test', boundHost: 'api.deepseek.com', requireBinding: true });
	assert.equal(r.ok, false);
	if (!r.ok) assert.match(r.error, /绑定/);
	// 绑定丢失（localStorage 被清空）→ 拒绝，必须重新在设置里确认
	r = checkAiRequestEndpoint({ baseUrl: base, apiKey: 'sk-test', boundHost: null, requireBinding: true });
	assert.equal(r.ok, false);
	// 没填 Key 时不做主机比对（也不会发请求）
	r = checkAiRequestEndpoint({ baseUrl: 'https://evil.example.com/v1', apiKey: '', boundHost: 'api.deepseek.com', requireBinding: true });
	assert.equal(r.ok, true);
	// 端点本身非法（http 远程）→ 即使绑定匹配也拒绝
	r = checkAiRequestEndpoint({ baseUrl: 'http://api.deepseek.com/v1', apiKey: 'sk-test', boundHost: 'api.deepseek.com', requireBinding: true });
	assert.equal(r.ok, false);
});

test('checkAiRequestEndpoint：明文存 data.json 的模式（requireBinding=false）不做主机绑定', () => {
	const r = checkAiRequestEndpoint({
		baseUrl: 'https://proxy.example.com/v1',
		apiKey: 'sk-test',
		boundHost: 'api.deepseek.com',
		requireBinding: false,
	});
	assert.equal(r.ok, true);
	if (r.ok) assert.equal(r.url, 'https://proxy.example.com/v1');
});

test('主机绑定的本地读写：使用独立 key，且存储异常不抛出', () => {
	const mem = new Map<string, string>();
	const storage = {
		getItem: (k: string) => mem.get(k) ?? null,
		setItem: (k: string, v: string) => { mem.set(k, v); },
	};
	assert.equal(loadBoundAiKeyHost(storage), null);
	saveBoundAiKeyHost('  API.DeepSeek.com ', storage);
	assert.equal(mem.get(AI_KEY_HOST_STORAGE_KEY), 'api.deepseek.com');
	assert.equal(loadBoundAiKeyHost(storage), 'api.deepseek.com');
	const broken = {
		getItem: () => { throw new Error('denied'); },
		setItem: () => { throw new Error('denied'); },
	};
	assert.equal(loadBoundAiKeyHost(broken), null);
	assert.doesNotThrow(() => saveBoundAiKeyHost('api.deepseek.com', broken));
});

test('TTS 端点护栏：https 校验 + 每个提供商独立的主机绑定', () => {
	const ok = checkTtsRequestEndpoint({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-tts', boundHost: 'api.openai.com', requireBinding: true });
	assert.equal(ok.ok, true);
	// 同步来的接口地址被改到其它 https 主机 → 拒绝
	const bad = checkTtsRequestEndpoint({ baseUrl: 'https://evil.example.com/v1', apiKey: 'sk-tts', boundHost: 'api.openai.com', requireBinding: true });
	assert.equal(bad.ok, false);
	if (!bad.ok) assert.match(bad.error, /绑定/);
	// 远程 http 一律拒绝（即使绑定匹配）
	const http = checkTtsRequestEndpoint({ baseUrl: 'http://api.openai.com/v1', apiKey: 'sk-tts', boundHost: 'api.openai.com', requireBinding: true });
	assert.equal(http.ok, false);
	if (!http.ok) assert.match(http.error, /https|不安全/);
	// 明文存 data.json 模式不做主机绑定
	const vaultMode = checkTtsRequestEndpoint({ baseUrl: 'https://proxy.example.com/v1', apiKey: 'sk-tts', boundHost: 'api.openai.com', requireBinding: false });
	assert.equal(vaultMode.ok, true);

	const mem = new Map<string, string>();
	const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } };
	saveBoundTtsKeyHost('OpenAI', ' API.OpenAI.com ', storage);
	assert.equal(mem.get(TTS_KEY_HOST_STORAGE_PREFIX + 'openai'), 'api.openai.com');
	assert.equal(loadBoundTtsKeyHost('openai', storage), 'api.openai.com');
	assert.equal(loadBoundTtsKeyHost('custom', storage), null);
});
