export function createLatestServiceRequest() {
  let sequence = 0;
  let controller: AbortController | null = null;
  function cancel() {
    sequence++;
    controller?.abort();
  }
  function start() {
    cancel();
    const current = ++sequence;
    const request = new AbortController();
    controller = request;
    return {
      signal: request.signal,
      isCurrent: () => current === sequence && !request.signal.aborted,
    };
  }
  return { start, cancel };
}
