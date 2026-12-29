import type {
  CapabilityReasonCode,
  ChapterConflictReason,
} from '@qiandu/shared';

interface ApiErrorMessageInput {
  code?: string | null;
  reason?: string | null;
  status?: number;
  rawMessage?: string | null;
  retryAfterSeconds?: number | null;
  lockedUntil?: string | null;
  fallback?: string;
}
const visionRequiredMessage =
  '当前对话模型不支持图片识别，请在模型设置中选用支持视觉输入的模型。';
export const reasonText: Record<
  CapabilityReasonCode | 'vision_required',
  string
> = {
  vision_required: visionRequiredMessage,
  ai_off: '全局 AI 已关闭',
  book_not_authorized: '本书未授权原文外发',
  provider_not_configured: '尚未配置模型接入点',
  acp_auth_required: 'ACP 接入点需要登录',
  model_unavailable: '当前模型不可用',
  feature_disabled: '回顾功能未启用',
  auth_missing: '请先登录',
};
const messages: Record<string, string> = {
  vision_required: visionRequiredMessage,
  INTERNAL_ERROR: '服务暂时出了问题，请稍后重试',
  NOT_FOUND: '没有找到请求的内容',
  VALIDATION_ERROR: '提交的信息有误，请检查后重试',
  UNAUTHORIZED: '请先登录后再继续',
  FORBIDDEN: '当前账号没有权限执行此操作',
  RATE_LIMITED: '请求太频繁，请稍后再试',
  MODEL_UNAVAILABLE: '当前没有可用的 AI 模型',
  UPSTREAM_ERROR: 'AI 服务暂时不可用，请稍后重试',
  TASK_FAILED: '任务未能完成，请重试',
  ANCHOR_RELOCATE_FAILED: '原文出处发生变化，请重新定位',
  QUALITY_GATE_FAILED: '内容质量检查未通过，请重试',
  SUBMISSION_CONFLICT: '这项操作正在处理中，请稍后再试',
  book_not_readable: '请等待书籍解析完成后再试。',
  pages_not_extracted: '本书尚未完成页面提取，请等待解析完成后再试。',
  active_job: '当前书籍正在执行任务，请先等待完成或取消后再试。',
  needs_clear_prep: '当前数据需要确认清理旧备课后再继续。',
  needs_clear_learning_history:
    '当前数据需要确认清空学习记录与旧备课后再继续。',
  chapter_operation_in_progress: '本书正在执行章节维护操作，请稍候。',
  BACKUP_NEWER_THAN_APP: '该备份来自更高版本的潜读，请先升级程序后再恢复',
  MAINTENANCE_RESTORING: '正在执行数据备份热恢复，请稍候几秒再试',
  ai_off: '全局 AI 功能已关闭',
  auth_missing: '请先登录',
  book_not_authorized: '本书尚未开启原文外发',
  provider_not_configured: '尚未配置可用的 AI 服务',
  acp_auth_required: 'AI 服务需要完成登录授权',
  feature_disabled: '此功能当前未启用',
  model_unavailable: '当前没有可用的 AI 模型',
  IDLE_TIMEOUT: '服务响应时间较长，请重试',
  HARD_TIMEOUT: '任务处理超时，请重试',
  TIMEOUT: '任务处理超时，请重试',
  HTTP_400: '请求内容有误',
  HTTP_401: '登录状态已失效，请重新登录',
  HTTP_403: '当前账号没有权限执行此操作',
  HTTP_429: '请求太频繁，请稍后再试',
  HTTP_5XX: '服务暂时不可用，请稍后重试',
  INVALID_JSON: '服务返回的数据无法读取',
  SCHEMA_VALIDATION_FAILED: '服务返回的数据格式有误',
  ACCOUNT_LOCKED: '账号暂时锁定，请稍后再试',
  INVALID_CREDENTIALS: '用户名或密码不正确',
  QUOTA_EXHAUSTED: '今日可用额度已用完',
  LEASE_EXPIRED: '操作等待时间已过，请重试',
  QC_REPAIR_FAILED: '内容修复失败，请重试',
  STRUCTURE_ANCHOR_INVALID: '原文出处无法确认，请重试',
  PREP_FAILED: '备课失败，可重试',
  PREP_TIMEOUT: '备课处理超时，可重试',
  PARSE_FAILED: '文档解析失败，请重试',
  OCR_FAILED: '文字识别失败，请重试',
  ACP_QUOTA_EXHAUSTED: 'AI 服务额度已用完',
  ACP_TOOL_CALL_FORBIDDEN: 'AI 服务拒绝了这项操作',
  HTTP_TOOL_CALL_FORBIDDEN: 'AI 服务拒绝了这项操作',
  INVALID_REQUEST: '请求内容有误，请检查后重试',
  NOT_AUTHORIZED: '当前账号没有权限执行此操作',
};
const chapterConflictReasons: readonly ChapterConflictReason[] = [
  'book_not_readable',
  'pages_not_extracted',
  'active_job',
  'needs_clear_prep',
  'needs_clear_learning_history',
  'chapter_operation_in_progress',
];
function formatLockedUntil(lockedUntil: string): string {
  const parsed = new Date(lockedUntil);
  if (Number.isNaN(parsed.getTime())) return lockedUntil;
  return parsed.toLocaleString('zh-CN', { hour12: false });
}
function statusFallbackKey(status?: number): string | null {
  if (status == null) return null;
  if (status >= 500) return 'HTTP_5XX';
  if (status === 400 || status === 401 || status === 403 || status === 429)
    return `HTTP_${status}`;
  return null;
}
export function errorReasonMessage(reason: unknown): string | null {
  return typeof reason === 'string' && reason in reasonText
    ? reasonText[reason as keyof typeof reasonText]
    : null;
}
export function localizedErrorText(input: {
  readonly reason?: unknown;
  readonly code?: unknown;
  readonly status?: number;
  readonly fallback?: string;
}): string {
  const reasonMessage = errorReasonMessage(input.reason);
  if (reasonMessage) return reasonMessage;
  const code = typeof input.code === 'string' ? input.code : '';
  if (code && messages[code]) return messages[code];
  const statusKey = statusFallbackKey(input.status);
  if (statusKey) return messages[statusKey]!;
  return input.fallback ?? '请求失败，请稍后重试';
}
export function formatApiErrorMessage(input: ApiErrorMessageInput): {
  userMessage: string;
  rawDetail: string | null;
} {
  const key =
    input.reason === 'vision_required'
      ? input.reason
      : input.code || input.reason || '';
  let userMessage =
    input.code === 'SUBMISSION_CONFLICT' &&
    input.reason &&
    input.reason !== 'vision_required'
      ? (messages[input.reason] ??
        input.rawMessage ??
        messages.SUBMISSION_CONFLICT)
      : messages[key];
  if (
    input.code === 'SUBMISSION_CONFLICT' &&
    chapterConflictReasons.includes(input.reason as ChapterConflictReason) &&
    input.rawMessage?.trim()
  ) {
    userMessage = input.rawMessage;
  }
  if (
    key === 'SUBMISSION_CONFLICT' &&
    input.rawMessage?.includes('5-second undo window has expired')
  ) {
    userMessage = '5 秒撤销窗口已过期，无法撤销删除';
  } else if (
    key === 'SUBMISSION_CONFLICT' &&
    input.reason === undefined &&
    input.rawMessage &&
    !input.rawMessage.includes('5-second undo window has expired')
  ) {
    userMessage = input.rawMessage;
  } else if (key === 'RATE_LIMITED' && input.retryAfterSeconds != null) {
    userMessage = '请求太频繁，请等待 ' + input.retryAfterSeconds + ' 秒后再试';
  } else if (key === 'ACCOUNT_LOCKED' && input.lockedUntil) {
    userMessage = `账号暂时锁定，请在 ${formatLockedUntil(input.lockedUntil)} 后再试`;
  }
  if (!userMessage) {
    const statusKey = statusFallbackKey(input.status);
    if (statusKey) userMessage = messages[statusKey];
  }
  if (!userMessage) userMessage = input.fallback ?? '请求失败，请稍后重试';
  const raw = [input.code, input.reason, input.rawMessage]
    .filter(Boolean)
    .join('：');
  return { userMessage, rawDetail: raw || null };
}
