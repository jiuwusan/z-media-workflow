import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { SystemConfigServiceName } from '../model/system-config.entity';
import { isJsonObject } from '../util/rss-items';
import { SystemConfigService } from './system-config.service';

const invalidResponse = 'DeepSeek 识别响应不符合预期';
const truncatedResponse = 'DeepSeek 响应达到长度上限被截断';
const reasonerModel = /(?:^|\/)deepseek-reasoner(?=$|[-:@])/iu;
type DeepSeekConfig = { baseUrl: string | null; apiKey: string | null; defaultModel: string | null };

@Injectable()
export class DeepSeekService {
  /** 通过共享配置服务读取 DeepSeek 连接及默认模型。 */
  constructor(private readonly configs: SystemConfigService) {}

  /** 按调用方提供的提示词请求 DeepSeek 并返回结构化 JSON。 */
  async json(prompt: string, content: string): Promise<unknown> {
    const config = await this.configs.get<DeepSeekConfig>('integration.' + SystemConfigServiceName.DeepSeek);
    if (!config?.baseUrl || !config.apiKey || !config.defaultModel) {
      throw new ServiceUnavailableException('请先配置 DeepSeek 服务地址、API Key 和默认模型');
    }
    const signal = AbortSignal.timeout(30000);
    const requestBody: Record<string, unknown> = {
      model: config.defaultModel,
      messages: [{ role: 'system', content: prompt }, { role: 'user', content }],
      response_format: { type: 'json_object' },
      max_tokens: 8192,
      stream: false,
    };
    // 媒体识别与 RSS 标题解析均为短结构化 JSON 提取，除显式纯思考模型外默认关闭思考模式，避免 reasoning_tokens 耗尽配额导致截断。
    if (!reasonerModel.test(config.defaultModel.trim())) {
      requestBody.thinking = { type: 'disabled' };
    }
    let response: Response;
    try {
      response = await fetch(config.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        redirect: 'error',
        signal,
      });
    } catch {
      throw new ServiceUnavailableException(signal.aborted ? '连接 DeepSeek 超时' : '无法连接 DeepSeek');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ServiceUnavailableException('DeepSeek 返回 HTTP ' + response.status);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new ServiceUnavailableException(signal.aborted ? '读取 DeepSeek 响应超时' : invalidResponse);
    }
    const choice: unknown = isJsonObject(payload) && Array.isArray(payload.choices) ? payload.choices[0] : null;
    if (isJsonObject(choice) && choice.finish_reason === 'length') {
      throw new ServiceUnavailableException(truncatedResponse);
    }
    const message = isJsonObject(choice) && choice.finish_reason === 'stop' ? choice.message : null;
    if (!isJsonObject(message) || typeof message.content !== 'string' || message.content.length > 16000) {
      throw new ServiceUnavailableException(invalidResponse);
    }
    try {
      return JSON.parse(message.content) as unknown;
    } catch {
      throw new ServiceUnavailableException(invalidResponse);
    }
  }
}
