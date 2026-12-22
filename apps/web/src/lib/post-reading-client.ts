import {
  buildPostReadingRoute,
  buildPostReadingStepRoute,
  buildPostReadingModeRoute,
  buildFreeRecallSubmitRoute,
  buildFreeRecallConfirmRoute,
  buildFreeRecallPreviewAdjustRoute,
  type PostReadingStateResponse,
  type PostReadingModeRequest,
  type PostReadingStepRequest,
  type PendingRecallVerdict,
  type SubmitFreeRecallRequest,
  type ConfirmFreeRecallRequest,
  type ConfirmFreeRecallResponse,
  type PreviewFreeRecallAdjustRequest,
  type PreviewFreeRecallAdjustResponse,
} from '@qiandu/shared';
import { cognitiveRequest } from './cognitive-session-client.ts';
import { post } from './checkpoint-client.ts';

export const postReadingClient = {
  get: (bookId: string, chapterId: string, signal?: AbortSignal) =>
    cognitiveRequest<PostReadingStateResponse>(
      buildPostReadingRoute(bookId, chapterId),
      signal,
    ),
  mode: post<PostReadingModeRequest, PostReadingStateResponse>(
    buildPostReadingModeRoute,
  ),
  submit: post<SubmitFreeRecallRequest, PendingRecallVerdict>(
    buildFreeRecallSubmitRoute,
  ),
  preview: post<
    PreviewFreeRecallAdjustRequest,
    PreviewFreeRecallAdjustResponse
  >(buildFreeRecallPreviewAdjustRoute),
  confirm: post<ConfirmFreeRecallRequest, ConfirmFreeRecallResponse>(
    buildFreeRecallConfirmRoute,
  ),
  step: (
    bookId: string,
    chapterId: string,
    input: PostReadingStepRequest,
    { signal, keepalive }: { signal?: AbortSignal; keepalive?: boolean } = {},
  ) =>
    cognitiveRequest<PostReadingStateResponse>(
      buildPostReadingStepRoute(bookId, chapterId),
      signal,
      'POST',
      input,
      keepalive,
    ),
};
