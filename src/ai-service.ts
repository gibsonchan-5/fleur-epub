/**
 * AI 服务 - 使用原生 fetch 实现真正的流式输出
 * SSE streaming 需要原生 fetch，无法使用 Obsidian 的 requestUrl
 */
import type FleurEpubPlugin from './main';
import { deepSeekThinkingParam } from './deepseek-model';
import { checkAiRequestEndpoint, loadBoundAiKeyHost } from './net-guard';

export class AIService {
  constructor(private plugin: FleurEpubPlugin) {}

  async streamChat(
    messages: Array<{ role: string; content: string }>,
    onChunk: (content: string) => void,
    onDone?: () => void,
    onError?: (error: string) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const { apiKey, baseUrl, model, temperature, deepseekThinking } = this.plugin.settings;

    if (!apiKey) {
      onError?.('请先在设置中配置 API Key');
      return;
    }

    // 端点护栏：必须 https（本机 localhost 例外）；钥匙串里的 Key 只发往本机确认绑定过的主机
    const endpoint = checkAiRequestEndpoint({
      baseUrl,
      apiKey,
      boundHost: loadBoundAiKeyHost(),
      requireBinding: this.plugin.secretBackend === 'system' && this.plugin.secretStorageAvailable,
    });
    if (!endpoint.ok) {
      onError?.(endpoint.error);
      return;
    }
    const url = `${endpoint.url}/chat/completions`;

    // DeepSeek 现役模型默认开启思考（先输出 reasoning_content、拖慢首字且温度失效）；
    // 这里显式按设置下发 thinking：默认 disabled 保速度，用户在设置里开启「深度思考」才 enabled。
    // 仅官方 DeepSeek 端点 + DeepSeek 模型才带该字段，其它兼容接口不受影响。
    const payload: Record<string, unknown> = {
      model,
      messages,
      stream: true,
      temperature
    };
    const thinking = deepSeekThinkingParam(endpoint.url, model, deepseekThinking === true);
    if (thinking) payload.thinking = thinking.thinking;

    try {
      // Obsidian's requestUrl does not support SSE streaming; native fetch is required.
      // （此处原有一条 `eslint-disable-next-line no-restricted-syntax`，但审核配置并未启用该规则，
      //  留着反而会被 `reportUnusedDisableDirectives: error` 判为「未使用的禁用指令」而报错，故移除。）
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify(payload),
        signal
      });

      if (!response.ok) {
        // 响应体截断后回显：避免把上游长文本/内部细节整段呈现到界面
        const errorText = (await response.text()).slice(0, 300);
        onError?.(`请求失败 (${response.status}): ${errorText}`);
        return;
      }

      const reader = response.body?.getReader();
      if (!reader) {
        onError?.('无法读取响应流');
        return;
      }

      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        if (signal?.aborted) {
          void reader.cancel();
          return;
        }
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data: ')) continue;

          const data = trimmed.slice(6);
          if (data === '[DONE]') {
            onDone?.();
            return;
          }

          try {
            const parsed = JSON.parse(data);
            const choice = parsed.choices?.[0];
            if (choice?.delta?.content) {
              onChunk(choice.delta.content);
            }
          } catch {
            // 忽略 JSON 解析错误
          }
        }
      }

      if (signal?.aborted) return;
      onDone?.();
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') return;
      const errorMsg = err instanceof Error ? err.message : '网络请求失败';
      onError?.(errorMsg);
    }
  }
}
