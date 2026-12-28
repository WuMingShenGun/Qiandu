import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type {
  CapabilitiesResponse,
  ChatMessageRecord,
  ChatScope,
  ChatThreadRecord,
  ChatStreamEvent,
  ModelCatalogEntry,
  ReasoningLevel,
  SendChatMessageRequest,
  SelectionContext,
  TierModelDefaultSlot,
} from '@qiandu/shared';
import { chatClient } from '../../lib/chat-client.ts';
import { capabilitiesClient } from '../../lib/capabilities-client.ts';
import { modelsClient } from '../../lib/models-client.ts';
import { ApiClientError } from '../../lib/auth-client.ts';
import {
  chooseModel as nextModelChoice,
  chooseReasoning as nextReasoningChoice,
  resolveModelSelector,
  usableModels,
  type ModelChoice,
} from '../shared/model-defaults.ts';
import { reasonText } from '../reader/checkpoint-ui-state.ts';
import type { Destination } from './DialogueDrawerProvider.tsx';

const newId = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
export function describeDialogueError(error: unknown) {
  if (
    error instanceof ApiClientError &&
    error.reason &&
    error.reason !== 'feature_disabled'
  )
    return reasonText[error.reason as keyof typeof reasonText] ?? error.message;
  if (
    error instanceof ApiClientError &&
    error.status === 400 &&
    error.rawMessage.includes('Reasoning level')
  )
    return '所选模型不支持该思考档，请更换后重试。';
  return error instanceof Error ? error.message : '请求失败，请重试。';
}
export function mergePrefillDraft(
  currentDraft: string,
  prefillDraft: string,
): string {
  const incoming = prefillDraft.trim();
  if (!incoming) return currentDraft;
  const existing = currentDraft.trim();
  if (!existing) return incoming;
  if (existing === incoming) return currentDraft;
  return `${existing}\n\n${incoming}`;
}

export type Dialogue = ReturnType<typeof useDialogue>;

export function useDialogue(
  initial: Destination,
  readerBook?: string,
  page?: number,
) {
  const [thread, setThread] = useState<ChatThreadRecord>();
  const [threads, setThreads] = useState<ChatThreadRecord[]>([]);
  const [messages, setMessages] = useState<ChatMessageRecord[]>([]);
  const [caps, setCaps] = useState<CapabilitiesResponse>();
  const [models, setModels] = useState<readonly ModelCatalogEntry[]>([]);
  const [routingDefaults, setRoutingDefaults] = useState<
    readonly TierModelDefaultSlot[] | null
  >(null);
  const [model, setModel] = useState('');
  const [reasoning, setReasoning] = useState<ReasoningLevel>();
  const [scope, setScope] = useState<ChatScope>(
    readerBook ? 'book' : 'library',
  );
  const [notes, setNotes] = useState(false);
  const [web, setWeb] = useState(false);
  const [draft, setDraft] = useState('');
  const [focusDraftSeq, setFocusDraftSeq] = useState(0);
  const [partial, setPartial] = useState('');
  const [partialThought, setPartialThought] = useState('');
  const [searchingQueries, setSearchingQueries] = useState<readonly string[]>(
    [],
  );
  const [pending, setPending] = useState<SendChatMessageRequest>();
  const [destination, setDestination] = useState<Destination>(initial);
  const [optionsEdited, setOptionsEdited] = useState(false);
  const [busy, setBusy] = useState<'opening' | 'sending' | 'forking' | null>(
    'opening',
  );
  const [error, setError] = useState('');
  const [empty, setEmpty] = useState('');
  const [threadFilter, setThreadFilterValue] = useState<'book' | 'all'>(
    readerBook ? 'book' : 'all',
  );
  const destinationRef = useRef<Destination>(initial);
  const filterRef = useRef<'book' | 'all'>(readerBook ? 'book' : 'all');
  const listSeq = useRef(0);
  const listAbort = useRef<AbortController | null>(null);
  const active = useRef<AbortController | null>(null);
  const hasBookFilter = !!readerBook;
  const kind = thread?.kind ?? destination.kind;
  const bookId = thread
    ? (thread.bookId ?? undefined)
    : destination.kind === 'selection_query'
      ? destination.bookId
      : readerBook;
  const selection: SelectionContext | undefined =
    thread?.selectionContext ??
    (destination.kind === 'selection_query' ? destination : undefined);
  const free = caps?.features.freeChat;
  const currentPage =
    scope === 'book' && bookId && readerBook === bookId ? page : undefined;
  const retryPage = scope === 'book' ? pending?.physicalPage : undefined;
  const blocked = !caps
    ? '正在检查 AI 权限'
    : !free?.available
      ? reasonText[free?.reason ?? 'model_unavailable']
      : kind !== 'free_chat' &&
          caps.features.prep.reason === 'book_not_authorized'
        ? reasonText.book_not_authorized
        : thread?.openingTrace?.noteId && !free.sub.noteSearch.available
          ? '请在访问与隐私中允许 AI 读取笔记'
          : '';
  const selector = resolveModelSelector({
    task: 'chat',
    choice: { model: model || undefined, reasoningLevel: reasoning },
    slots: routingDefaults,
    models,
  });
  const choice: ModelChoice = {
    model: model || undefined,
    reasoningLevel: selector.reasoningLevel,
  };

  function applyDestination(next: Destination) {
    destinationRef.current = next;
    setDestination(next);
  }
  function remember(value: ChatThreadRecord) {
    setThread(value);
    setThreads((old) => {
      if (
        filterRef.current === 'book' &&
        readerBook &&
        value.bookId !== readerBook
      )
        return old.filter((item) => item.id !== value.id);
      return [value, ...old.filter((item) => item.id !== value.id)];
    });
    setScope(value.scope);
  }
  function resetConversation(next: Destination) {
    applyDestination(next);
    setThread(undefined);
    setMessages([]);
    setDraft('');
    setPartial('');
    setPartialThought('');
    setSearchingQueries([]);
    setPending(undefined);
    setError('');
    setEmpty('');
    setOptionsEdited(false);
    setModel('');
    setReasoning(undefined);
    setScope(readerBook ? 'book' : 'library');
    setNotes(false);
    setWeb(false);
  }
  function abortActive() {
    active.current?.abort();
    active.current = null;
  }
  async function run(
    status: NonNullable<typeof busy>,
    work: (signal: AbortSignal) => Promise<void>,
    replace = false,
  ) {
    if (active.current) {
      if (!replace) return;
      active.current.abort();
      active.current = null;
    }
    const controller = new AbortController();
    active.current = controller;
    setBusy(status);
    setError('');
    try {
      await work(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setError(describeDialogueError(failure));
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(null);
      }
    }
  }
  function cancel() {
    if (thread && pending)
      void chatClient
        .cancel(thread.id, pending.requestId)
        .catch(() => undefined);
    active.current?.abort();
    active.current = null;
    setBusy(null);
    setError('已停止生成');
    setPartial('');
    setPartialThought('');
    setSearchingQueries([]);
  }
  async function execute(
    input: SendChatMessageRequest,
    signal: AbortSignal,
    selected?: SelectionContext,
    selectionBookId?: string,
  ) {
    setPending(input);
    setOptionsEdited(false);
    setPartial('');
    setPartialThought('');
    setSearchingQueries([]);
    let conversation = thread;
    if (!conversation && !selected) {
      conversation = (
        await chatClient.createThread(
          {
            kind: 'free_chat',
            scope,
            bookId,
            title: input.content.slice(0, 32),
          },
          signal,
        )
      ).thread;
      signal.throwIfAborted();
      remember(conversation);
    }
    let completedId = '';
    const onEvent = (event: ChatStreamEvent) => {
      if (signal.aborted) return;
      if (event.type === 'web_search') setSearchingQueries(event.queries);
      else if (event.type === 'thought_delta') {
        setSearchingQueries([]);
        setPartialThought((previous) => previous + event.text);
      } else if (event.type === 'text_delta') {
        setSearchingQueries([]);
        setPartial((previous) => previous + event.text);
      } else if (event.type === 'done') completedId = event.message.threadId;
      else {
        setSearchingQueries([]);
        setError(event.type === 'error' ? event.message : '已停止生成');
      }
    };
    const selectionTarget = selectionBookId ?? bookId;
    if (selected && selectionTarget)
      await chatClient.selectionQuery(
        selectionTarget,
        { ...input, physicalPage: selected.physicalPage },
        onEvent,
        signal,
      );
    else if (conversation)
      await chatClient.sendMessage(conversation.id, input, onEvent, signal);
    signal.throwIfAborted();
    if (!completedId) {
      setSearchingQueries([]);
      return;
    }
    const result = await chatClient.getThread(completedId, signal);
    signal.throwIfAborted();
    remember(result.thread);
    setMessages(result.messages);
    setPending(undefined);
    setPartial('');
    setPartialThought('');
    setSearchingQueries([]);
  }
  function send(retry = false) {
    const selected = kind === 'selection_query' ? selection : undefined;
    const content =
      selected?.content ?? (retry ? pending?.content : draft.trim());
    if (!content || busy || blocked || thread?.locked) return;
    if (retry && pending && !optionsEdited) {
      void run('sending', (signal) => execute(pending, signal, selected));
      return;
    }
    const input: SendChatMessageRequest = {
      content,
      requestId: newId(),
      ...selector.request,
      physicalPage: selected?.physicalPage,
      ...(kind === 'free_chat'
        ? {
            scope,
            physicalPage: retry ? retryPage : currentPage,
            useNoteSearch: notes,
            useWebSearch: web,
          }
        : {}),
    };
    if (!retry) setDraft('');
    void run('sending', (signal) => execute(input, signal, selected));
  }
  function fork() {
    if (!thread?.locked) return;
    void run('forking', async (signal) => {
      const result = await chatClient.forkFreeChat(thread.id, signal);
      signal.throwIfAborted();
      remember(result.thread);
      setMessages([]);
    });
  }
  function restoreHistory(
    history: {
      readonly thread: ChatThreadRecord;
      readonly messages: ChatMessageRecord[];
    },
    available: readonly ModelCatalogEntry[],
  ) {
    applyDestination({ kind: 'free_chat' });
    remember(history.thread);
    setMessages(history.messages);
    setPartial('');
    setPartialThought('');
    setSearchingQueries([]);
    const last = history.messages.at(-1);
    const options = last?.requestOptions;
    const choiceId = last?.modelMeta?.catalogModelId ?? options?.model;
    const previous = available.find((item) => item.id === choiceId);
    if (previous) {
      setModel(previous.id);
    }
    const level = last?.modelMeta?.reasoningLevel ?? options?.reasoningLevel;
    if (level && (!choiceId || previous?.reasoningLevels.includes(level)))
      setReasoning(level);
    if (!history.thread.locked && last?.role === 'user' && last.requestId) {
      setModel(options?.model ?? '');
      setReasoning(options?.reasoningLevel);
      if (options?.scope) setScope(options.scope);
      setNotes(!!options?.useNoteSearch);
      setWeb(!!options?.useWebSearch);
      setPending({
        ...options,
        requestId: last.requestId,
        content: last.content,
      });
      setError('上次回复尚未完成');
    }
  }
  async function loadBootstrap(
    signal: AbortSignal,
    historyBookId?: string | null,
  ): Promise<{
    readonly capabilities: CapabilitiesResponse;
    readonly available: readonly ModelCatalogEntry[];
  }> {
    const listRequest = ++listSeq.current;
    const filter = filterRef.current;
    const [list, capabilities, catalog, routing] = await Promise.all([
      chatClient.listThreads(
        filter === 'book' && readerBook ? readerBook : undefined,
        signal,
      ),
      capabilitiesClient.getCapabilities({
        bookId: historyBookId ?? readerBook,
        force: true,
        signal,
      }),
      modelsClient.listModels({ signal }),
      modelsClient.getTierRoutingDefaults(signal),
    ]);
    signal.throwIfAborted();
    setCaps(capabilities);
    if (listRequest === listSeq.current) setThreads(list.threads);
    const available = usableModels(catalog.models, capabilities);
    setModels(available);
    setRoutingDefaults(routing.slots);
    return { capabilities, available };
  }
  function applyPrefillDraft(prefillDraft: string) {
    if (!prefillDraft.trim()) return;
    setDraft((previous) => mergePrefillDraft(previous, prefillDraft));
    setFocusDraftSeq((previous) => previous + 1);
  }
  function open() {
    const current = destinationRef.current;
    if (current.kind === 'free_chat' && current.prefillDraft?.trim()) {
      applyPrefillDraft(current.prefillDraft);
    }
    void run('opening', async (signal) => {
      const history =
        current.kind === 'history'
          ? await chatClient.getThread(current.threadId, signal)
          : undefined;
      signal.throwIfAborted();
      const { capabilities, available } = await loadBootstrap(
        signal,
        history?.thread.bookId,
      );
      if (history) {
        restoreHistory(history, available);
      } else if (current.kind === 'reflective_dialogue') {
        const result = await chatClient.openReflectiveDialogue(
          current.bookId,
          current.chapterId ? { chapterId: current.chapterId } : {},
          signal,
        );
        signal.throwIfAborted();
        if (result.thread && result.openingMessage) {
          remember(result.thread);
          setMessages([result.openingMessage]);
        } else setEmpty(result.openingText);
      } else if (current.kind === 'selection_query') {
        if (!capabilities.features.prep.available) return;
        setBusy('sending');
        await execute(
          {
            content: current.content,
            physicalPage: current.physicalPage,
            requestId: newId(),
          },
          signal,
          current,
          current.bookId,
        );
      }
    });
  }
  function newChat() {
    abortActive();
    setBusy(null);
    resetConversation({ kind: 'free_chat' });
  }
  function openThread(threadId: string) {
    if (!threadId) return;
    void run(
      'opening',
      async (signal) => {
        resetConversation({ kind: 'free_chat' });
        const [history, capabilities] = await Promise.all([
          chatClient.getThread(threadId, signal),
          capabilitiesClient.getCapabilities({
            bookId: readerBook,
            force: true,
            signal,
          }),
        ]);
        signal.throwIfAborted();
        setCaps(capabilities);
        restoreHistory(history, models);
      },
      true,
    );
  }
  function startDestination(next: Destination) {
    const prefillDraft =
      next.kind === 'free_chat' ? (next.prefillDraft?.trim() ?? '') : '';
    if (prefillDraft) {
      const hadActive = !!active.current;
      abortActive();
      if (hadActive) setBusy(null);
      if (kind !== 'free_chat') {
        const preservedDraft = draft;
        resetConversation(next);
        setDraft(mergePrefillDraft(preservedDraft, prefillDraft));
      } else {
        applyDestination(next);
        setDraft((previous) => mergePrefillDraft(previous, prefillDraft));
      }
      setFocusDraftSeq((previous) => previous + 1);
      if (!caps && !active.current) {
        void run('opening', async (signal) => {
          await loadBootstrap(signal);
        });
      }
      return;
    }
    void run(
      'opening',
      async (signal) => {
        resetConversation(next);
        const history =
          next.kind === 'history'
            ? await chatClient.getThread(next.threadId, signal)
            : undefined;
        signal.throwIfAborted();
        const loaded = await loadBootstrap(signal, history?.thread.bookId);
        const capabilities = loaded.capabilities;
        const available = loaded.available;
        if (next.kind === 'reflective_dialogue') {
          const result = await chatClient.openReflectiveDialogue(
            next.bookId,
            next.chapterId ? { chapterId: next.chapterId } : {},
            signal,
          );
          signal.throwIfAborted();
          if (result.thread && result.openingMessage) {
            remember(result.thread);
            setMessages([result.openingMessage]);
          } else setEmpty(result.openingText);
        } else if (next.kind === 'selection_query') {
          if (!capabilities.features.prep.available) return;
          setBusy('sending');
          await execute(
            {
              content: next.content,
              physicalPage: next.physicalPage,
              requestId: newId(),
            },
            signal,
            next,
            next.bookId,
          );
        } else if (history) {
          restoreHistory(history, available);
        }
      },
      true,
    );
  }
  async function deleteThread(threadId: string) {
    const removingActive = thread?.id === threadId;
    if (removingActive) {
      abortActive();
      setBusy(null);
      setPartial('');
      setPartialThought('');
      setSearchingQueries([]);
      setPending(undefined);
      setError('');
    }
    try {
      await chatClient.deleteThread(threadId);
    } catch (failure) {
      if (!(failure instanceof ApiClientError && failure.status === 404))
        throw failure;
    }
    setThreads((old) => old.filter((item) => item.id !== threadId));
    if (removingActive) resetConversation({ kind: 'free_chat' });
  }
  function setThreadFilter(next: 'book' | 'all') {
    if (!hasBookFilter || next === filterRef.current) return;
    const previous = filterRef.current;
    filterRef.current = next;
    setThreadFilterValue(next);
    setError('');
    listAbort.current?.abort();
    const controller = new AbortController();
    listAbort.current = controller;
    const seq = ++listSeq.current;
    void chatClient
      .listThreads(
        next === 'book' && readerBook ? readerBook : undefined,
        controller.signal,
      )
      .then((list) => {
        if (seq === listSeq.current && !controller.signal.aborted)
          setThreads(list.threads);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted || seq !== listSeq.current) return;
        filterRef.current = previous;
        setThreadFilterValue(previous);
        setError(describeDialogueError(failure));
      });
  }
  function refreshCapabilities() {
    if (!caps) return open();
    void run('opening', async (signal) => {
      const [capabilities, catalog, routing] = await Promise.all([
        capabilitiesClient.getCapabilities({ bookId, force: true, signal }),
        modelsClient.listModels({ signal }),
        modelsClient.getTierRoutingDefaults(signal),
      ]);
      signal.throwIfAborted();
      setCaps(capabilities);
      setModels(usableModels(catalog.models, capabilities));
      setRoutingDefaults(routing.slots);
      if (pending) setError('上次回复尚未完成');
    });
  }
  const start = useEffectEvent(open);
  useLayoutEffect(() => {
    const timer = window.setTimeout(() => start(), 0);
    return () => {
      window.clearTimeout(timer);
      abortActive();
      listAbort.current?.abort();
    };
  }, []);
  return {
    thread,
    threads,
    threadFilter,
    setThreadFilter,
    hasBookFilter,
    messages,
    kind,
    bookId,
    currentPage,
    retryPage,
    selection,
    free,
    models,
    model,
    selectedModel: selector.effectiveModel,
    selector,
    choice,
    reasoning: selector.reasoningLevel,
    setReasoning: (value: ReasoningLevel | undefined) => {
      setOptionsEdited(true);
      const next = nextReasoningChoice({
        task: 'chat',
        choice,
        level: value,
        slots: routingDefaults,
        models,
      });
      setReasoning(next.reasoningLevel);
    },
    choose: (id: string) => {
      setOptionsEdited(true);
      const next = nextModelChoice({
        task: 'chat',
        choice,
        value: id,
        slots: routingDefaults,
        models,
      });
      setModel(next.model ?? '');
      setReasoning(next.reasoningLevel);
    },
    scope,
    setScope: (value: ChatScope) => {
      setOptionsEdited(true);
      setScope(value);
    },
    notes,
    setNotes: (value: boolean) => {
      setOptionsEdited(true);
      setNotes(value);
    },
    web,
    setWeb: (value: boolean) => {
      setOptionsEdited(true);
      setWeb(value);
    },
    draft,
    setDraft,
    focusDraftSeq,
    partial,
    partialThought,
    searchingQueries,
    pending,
    busy,
    error,
    empty,
    blocked,
    authorized: caps?.features.prep.reason !== 'book_not_authorized',
    cancel,
    send,
    fork,
    newChat,
    openThread,
    deleteThread,
    startDestination,
    retry: () => (pending ? send(true) : thread?.locked ? fork() : open()),
    refreshCapabilities,
  };
}
