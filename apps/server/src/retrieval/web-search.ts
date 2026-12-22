import type {
  WebSearchProviderRecord,
  WebSearchTestResponse,
  WebSourceCitation,
} from '@qiandu/shared';
import { ModelServiceError } from '../models/errors.ts';
import { createWebProviderStore } from './web-provider-store.ts';
import { requestText } from './outbound.ts';
import {
  invalid,
  requestService,
  searchConfigured,
  upstream,
  type ServiceDeps,
} from './service-config.ts';

function pageUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 8192 || !URL.canParse(value))
    return null;
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) &&
    !url.username &&
    !url.password
    ? url
    : null;
}
type WebResult = Pick<
  WebSourceCitation,
  'title' | 'url' | 'snippet' | 'providerName'
>;
export function createWebSearchService(deps: ServiceDeps) {
  const store = createWebProviderStore(deps);
  let revision = new AbortController();
  function invalidate() {
    revision.abort();
    revision = new AbortController();
    return null;
  }
  deps.db.function('web_search_changed', invalidate);
  deps.db
    .exec(`CREATE TEMP TRIGGER IF NOT EXISTS search_ai_changed AFTER UPDATE OF ai_enabled ON runtime_settings
    WHEN NEW.ai_enabled IS NOT OLD.ai_enabled BEGIN SELECT web_search_changed(); END;`);
  function enabled() {
    return (
      deps.db
        .prepare('SELECT ai_enabled FROM runtime_settings WHERE id=1')
        .get()?.ai_enabled === 1
    );
  }
  async function query(
    provider: WebSearchProviderRecord,
    query: string,
    limit: number,
    test = false,
    cancellation?: AbortSignal,
  ): Promise<WebResult[]> {
    const signal = cancellation
      ? AbortSignal.any([revision.signal, cancellation])
      : revision.signal;
    const stillCurrent = () => !signal.aborted && (test || enabled());
    const key = store.key(provider.id);
    const exa = provider.preset === 'exa';
    const deep = provider.preset === 'deepseek-search';
    if ((exa || deep) && !key) invalid('请先配置搜索源密钥。');
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (key && provider.authHeader)
      headers[provider.authHeader] = [provider.authPrefix, key]
        .filter(Boolean)
        .join(' ');
    const url = new URL(
      provider.baseUrl + (exa ? '/search' : deep ? '/v1/tools/search' : ''),
    );
    const method = provider.httpMethod;
    let body: string | undefined;
    if (method === 'GET') {
      url.searchParams.set('q', query);
      url.searchParams.set('limit', String(limit));
    } else
      body = JSON.stringify(
        exa
          ? {
              query,
              numResults: limit,
              contents: { text: { maxCharacters: 1200 } },
            }
          : deep
            ? { query, count: limit }
            : { query, limit },
      );
    const payload = (await requestService(
      url.href,
      { method, headers, body, signal, current: stillCurrent },
      deps,
    ).catch((error) => {
      if (signal.aborted) return null;
      throw error;
    })) as { results?: unknown } | null;
    if (!stillCurrent()) return [];
    const rows = Array.isArray(payload) ? payload : payload?.results;
    if (!Array.isArray(rows)) upstream('搜索源没有返回 results 数组。');
    const results: WebResult[] = [];
    const clean = (text: string) =>
      deps.redactor.redact(
        key
          ? text
              .replaceAll(key, '[REDACTED]')
              .replaceAll(encodeURIComponent(key), '[REDACTED]')
          : text,
      );
    let fetches = 0;
    for (const row of rows.slice(0, limit)) {
      const page = pageUrl(row?.url);
      if (!page || typeof row.title !== 'string') continue;
      let snippet =
        [row.summary, row.snippet, row.text, row.content].find(
          (value) => typeof value === 'string' && value.trim(),
        ) ?? '';
      if (deep && provider.enableFetch && fetches < 3) {
        if (!stillCurrent()) return [];
        fetches++;
        try {
          const pageText = await requestText(page, undefined, signal);
          const text = pageText
            .replace(/<[^<>]*>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (text) snippet = text;
        } catch {
          if (!stillCurrent()) return [];
          deps.logger.warn('网页正文抓取失败，已保留搜索摘要。');
        }
      }
      results.push({
        url: clean(page.href),
        title: clean(row.title).slice(0, 300),
        snippet: clean(snippet).slice(0, 1200),
        providerName: clean(provider.displayName),
      });
    }
    if (rows.length && !results.length)
      upstream('搜索结果缺少有效的网址或标题。');
    return stillCurrent() ? results : [];
  }
  async function search(text: string, limit = 8, signal?: AbortSignal) {
    if (signal?.aborted || !enabled() || !text.trim()) return [];
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      text.length > 2048
    )
      invalid();
    const providers = store
      .list()
      .filter(
        (provider) =>
          provider.enabled &&
          searchConfigured(
            provider.baseUrl,
            provider.hasApiKey,
            provider.preset,
          ),
      );
    const provider = providers.find((item) => item.isDefault) ?? providers[0];
    if (!provider) return [];
    if (provider.preset === 'deepseek-search' && Array.from(text).length > 128)
      invalid('DeepSeek 检索词不能超过 128 个字符。');
    return query(provider, text, limit, false, signal);
  }
  async function test(id: string): Promise<WebSearchTestResponse> {
    const { signal } = revision;
    const results = await query(store.get(id), '潜读', 10, true);
    if (signal.aborted)
      throw new ModelServiceError({
        statusCode: 409,
        category: 'network',
        code: 'SUBMISSION_CONFLICT',
        message: '搜索配置已变更，请重试连接测试。',
      });
    return { ok: true, resultCount: results.length };
  }
  return {
    get: store.get,
    list: store.list,
    save(...args: Parameters<typeof store.save>) {
      const provider = store.save(...args);
      invalidate();
      return provider;
    },
    remove(id: string) {
      const deleted = store.remove(id);
      invalidate();
      return deleted;
    },
    stop: invalidate,
    test,
    search,
  };
}
export type WebSearchService = ReturnType<typeof createWebSearchService>;
