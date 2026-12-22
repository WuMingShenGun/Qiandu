import type { ApiErrorBody } from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';

interface ErrorEnvelope {
  readonly error?: Partial<ApiErrorBody['error']>;
}

/**
 * Turns a non-2xx structured API response into the shared client error,
 * preserving every actionable field (reason, retry hints, model switch).
 */
async function apiErrorFromResponse(
  response: Response,
  fallbackMessage = `Request failed with HTTP ${response.status}`,
): Promise<ApiClientError> {
  const parsed = (await response
    .json()
    .catch(() => null)) as ErrorEnvelope | null;
  return new ApiClientError({
    ...parsed?.error,
    status: response.status,
    message: parsed?.error?.message ?? fallbackMessage,
  });
}

interface SseReadOptions {
  readonly interruptedMessage?: string;
}

/**
 * Reads an SSE response, invoking `onEvent` for each frame and treating
 * `isTerminal` events as a complete stream. A stream that ends without a
 * terminal event throws so callers can surface a recoverable interruption.
 */
export async function readSseStream<Event extends { readonly type: string }>(
  response: Response,
  onEvent: (event: Event) => void,
  isTerminal: (event: Event) => boolean,
  options?: SseReadOptions,
): Promise<void> {
  if (!response.ok) throw await apiErrorFromResponse(response);
  if (!response.body) throw new Error('SSE response body is missing.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let terminal = false;
  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const eventName = /^event:\s*(.+)$/m.exec(frame)?.[1]?.trim();
      const data = /^data:\s*(.+)$/m.exec(frame)?.[1];
      if (eventName && data) {
        const parsed = JSON.parse(data) as Event;
        if (isTerminal(parsed)) terminal = true;
        onEvent(parsed);
      }
      boundary = buffer.indexOf('\n\n');
    }
    if (done) break;
  }
  if (!terminal)
    throw new Error(options?.interruptedMessage ?? '连接中断，请重试。');
}
