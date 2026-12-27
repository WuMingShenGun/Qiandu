import { useEffect, useRef, useState } from 'react';
import {
  buildBookGraphRoute,
  buildGraphCorrectionsRoute,
  buildResolveGraphCorrectionRoute,
  type BookGraphResponse,
  type ApplyGraphCorrectionRequest,
  type ResolveMergeCorrectionRequest,
} from '@qiandu/shared';
import { ApiClientError } from '../../lib/auth-client.ts';
import { libraryClient } from '../../lib/library-client.ts';
import { isGenuineNetworkError } from '../../lib/network-error.ts';

export function resolveGraphCorrectionErrorMessage(
  postError: unknown,
  saved: boolean,
  refreshFailed: boolean,
): string {
  if (refreshFailed) {
    if (saved) return '修改已保存，图谱刷新失败。';
    if (postError instanceof ApiClientError)
      return `${postError.userMessage}；图谱刷新失败，请重试后核对结果。`;
    return '图谱刷新失败，请重试后核对结果。';
  }
  if (postError instanceof ApiClientError) return postError.userMessage;
  if (isGenuineNetworkError(postError))
    return '未能确认操作结果，请核对已刷新的图谱。';
  return '未能确认操作结果，请核对已刷新的图谱。';
}

const messages: Record<ApplyGraphCorrectionRequest['kind'], string> = {
  hide_node: '已隐藏节点，可在「已隐藏」中恢复。',
  restore_node: '节点已恢复。',
  delete_edge: '已删除关系边，可在「已隐藏」中恢复。',
  restore_edge: '关系边已恢复。',
  deactivate_object: '已停用复习。',
  activate_object: '已恢复复习。',
  merge_node: '节点已合并。',
};

export function useGraphCorrections(initial: BookGraphResponse) {
  const [graph, setGraph] = useState(initial);
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [refreshFailed, setRefreshFailed] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const bookId = graph.bookId;
  async function submit(change?: {
    url: string;
    body: ApplyGraphCorrectionRequest | ResolveMergeCorrectionRequest;
    message: string;
  }) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setPending(true);
    setError('');
    setNotice('');
    // A lost POST response may still mean the write committed. Re-read before allowing another edit.
    let saved = false;
    let postError: unknown = null;
    if (change) {
      try {
        await libraryClient.requestJson(change.url, {
          method: 'POST',
          body: change.body,
          signal,
        });
        saved = true;
      } catch (failure) {
        if (signal.aborted) return;
        postError = failure;
      }
    }
    try {
      const latest = await libraryClient.requestJson<BookGraphResponse>(
        buildBookGraphRoute(bookId),
        { signal },
      );
      if (signal.aborted) return;
      setGraph(latest);
      setRevision((value) => value + 1);
      setRefreshFailed(false);
      if (change) {
        if (saved) setNotice(change.message);
        else
          setError(resolveGraphCorrectionErrorMessage(postError, saved, false));
      }
    } catch {
      if (signal.aborted) return;
      setRefreshFailed(true);
      setError(resolveGraphCorrectionErrorMessage(postError, saved, true));
    } finally {
      active.current = null;
      if (!signal.aborted) setPending(false);
    }
  }
  function correct(body: ApplyGraphCorrectionRequest) {
    void submit({
      url: buildGraphCorrectionsRoute(bookId),
      body,
      message: messages[body.kind],
    });
  }
  function resolve(
    id: string,
    decision: ResolveMergeCorrectionRequest['decision'],
  ) {
    void submit({
      url: buildResolveGraphCorrectionRoute(bookId, id),
      body: { decision },
      message: decision === 'confirm' ? '已延续合并。' : '已取消合并。',
    });
  }
  return {
    graph,
    revision,
    busy: pending || refreshFailed,
    notice,
    error,
    correct,
    resolve,
    retry: refreshFailed && !pending ? () => void submit() : undefined,
  };
}
