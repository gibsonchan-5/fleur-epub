// 密钥存储测试：钥匙串迁移失败/不可用时必须能被上层识别（用于显式警告，不再静默明文）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { hydrateSecrets, plaintextSecretFields, resolveBackend } from '../src/secret-store.ts';

test('plaintextSecretFields 只报非空字符串密钥字段', () => {
	const fields = plaintextSecretFields({
		apiKey: 'sk-x',
		ttsOpenaiApiKey: '',
		ttsQwenApiKey: 'q-x',
		ttsDoubaoApiKey: null as unknown as string,
		model: 'deepseek-flash',
	});
	assert.deepEqual(fields, ['apiKey', 'ttsQwenApiKey']);
});

test('钥匙串写入失败：明文留存但仍报告 failed（不静默）', async () => {
	const app = {
		secretStorage: {
			getSecret: () => null,
			setSecret: () => { throw new Error('keychain locked'); },
		},
	};
	const settings: Record<string, unknown> = { apiKey: 'sk-test' };
	const res = await hydrateSecrets(app as never, settings, { apiKey: 'sk-test' }, 'system');
	assert.equal(res.available, true);
	assert.deepEqual(res.migrated, []);
	assert.deepEqual(res.failed, ['apiKey']);
	// 内存中仍需保留 Key，避免丢失
	assert.equal(settings.apiKey, 'sk-test');
});

test('钥匙串不可用但选择了 system：明文留存并报告 failed', async () => {
	const settings: Record<string, unknown> = { apiKey: 'sk-test' };
	const res = await hydrateSecrets({} as never, settings, { apiKey: 'sk-test' }, 'system');
	assert.equal(res.available, false);
	assert.deepEqual(res.failed, ['apiKey']);
	assert.equal(resolveBackend({} as never, 'system'), 'vault');
});

test('钥匙串迁移成功：migrated 记录字段，failed 为空', async () => {
	const store = new Map<string, string>();
	const app = {
		secretStorage: {
			getSecret: (id: string) => store.get(id) ?? null,
			setSecret: (id: string, v: string) => { store.set(id, v); },
		},
	};
	const settings: Record<string, unknown> = {};
	const res = await hydrateSecrets(app as never, settings, { apiKey: 'sk-test' }, 'system');
	assert.equal(res.available, true);
	assert.deepEqual(res.migrated, ['apiKey']);
	assert.deepEqual(res.failed, []);
	assert.equal(settings.apiKey, 'sk-test');
});

test('用户主动选择 vault 模式：不写钥匙串也不报 failed', async () => {
	const settings: Record<string, unknown> = { apiKey: 'sk-test' };
	const res = await hydrateSecrets({} as never, settings, { apiKey: 'sk-test' }, 'vault');
	assert.deepEqual(res.failed, []);
	assert.equal(settings.apiKey, 'sk-test');
});
