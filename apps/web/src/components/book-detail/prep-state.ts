import type {
  BookPrepResponse,
  BookPrepStatus,
  BookQaLanguage,
  BookSourceLanguage,
  ChapterPrepDetails,
  CapabilityReasonCode,
} from '@qiandu/shared';

export const bookStatusLabels: Record<BookPrepStatus, string> = {
  not_started: '未备课',
  queued: '等待备课',
  running: '备课中',
  partial: '备课部分完成',
  completed: '已备课',
  failed: '备课失败',
};

export const blockedReasons: Record<CapabilityReasonCode, string> = {
  ai_off: 'AI 已关闭，仍可阅读和查看学习记录。',
  book_not_authorized: '备课需要本书的原文外发授权。',
  auth_missing: '登录后可使用备课。',
  acp_auth_required: '请先在设置中登录模型服务。',
  feature_disabled: '当前未启用备课。',
  provider_not_configured: '请先在设置中配置模型服务。',
  model_unavailable: '暂无可用模型，请在设置中检查。',
};

export function hasPreparedStructure(
  chapter: Pick<
    BookPrepResponse['chapters'][number],
    'preparedAt' | 'objectCount' | 'clusterCount'
  >,
) {
  return (
    chapter.preparedAt !== null &&
    (chapter.objectCount > 0 || chapter.clusterCount > 0)
  );
}

export function hasExtractedKnowledge(
  chapter: Pick<
    BookPrepResponse['chapters'][number],
    'unitCount' | 'objectCount'
  >,
) {
  return chapter.unitCount > 0 && chapter.objectCount > 0;
}

export function chapterBadge(
  state: BookPrepResponse['chapters'][number]['chapterPrepState'],
) {
  switch (state.status) {
    case 'not_started':
      return '未备课';
    case 'ready':
      return '已备课';
    case 'partial_available':
      return `部分可用（${state.usableClusters}/${state.totalClusters} 个论点已就绪）`;
    case 'needs_ocr':
      return '需先 OCR';
    case 'failed':
      return '失败';
    default:
      return '备课中';
  }
}

export function languageHint(
  chapters: readonly Pick<
    ChapterPrepDetails,
    'qaLanguageUsed' | 'preparedAt'
  >[],
  language: BookQaLanguage,
  sourceLanguage: BookSourceLanguage,
) {
  if (sourceLanguage === 'zh') return null;
  const count = chapters.filter(
    (chapter) =>
      chapter.preparedAt &&
      chapter.qaLanguageUsed &&
      chapter.qaLanguageUsed !== language,
  ).length;
  return count
    ? `已有 ${count} 章按旧语言备课，如需改用新语言请手动重跑备课`
    : null;
}
