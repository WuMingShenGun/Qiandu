import type { ErrorCategory } from '@qiandu/shared';

export function getOcrTroubleshootingHint(
  errorCategory: ErrorCategory | undefined,
  message: string,
): string | null {
  const lower = message.toLowerCase();
  if (
    lower.includes('timeout') ||
    lower.includes('超时') ||
    lower.includes('timed out')
  ) {
    return '排查建议：可在下方「高级设置」中调大单次超时时间（如 180–300 秒）与轮询间隔，或配置自动回退引擎避免单页阻塞整本解析。';
  }
  if (
    lower.includes('429') ||
    lower.includes('10010') ||
    lower.includes('rate_limited') ||
    lower.includes('队列已满') ||
    lower.includes('限流')
  ) {
    return '排查建议：云端接口当前排队或限流，建议调大轮询间隔、稍后重试，或配置回退引擎（如本地 PP-OCRv6 / MinerU 4.5）。';
  }
  if (
    errorCategory === 'auth' ||
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('api key')
  ) {
    return '排查建议：请核对当前引擎的 API Key / Token 是否有效、未过期，且与所填服务地址匹配。';
  }
  if (errorCategory === 'model_unavailable') {
    return '排查建议：当前引擎尚未就绪或模型未下载完成，可切换至其他已就绪 OCR 引擎继续导入。';
  }
  if (errorCategory === 'upstream' || errorCategory === 'network') {
    return '排查建议：请检查本机网络与服务地址可达性；配置回退引擎后遇到上游异常可自动切换继续解析。';
  }
  return null;
}
