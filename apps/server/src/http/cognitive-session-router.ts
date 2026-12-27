import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  COGNITIVE_SESSION_API_ROUTES,
  GRAPH_API_ROUTES,
  type LearningSessionResponse,
  type ReadingProgressResponse,
} from '@qiandu/shared';
import { readBookTakeaways } from '../cognitive/book-takeaways-service.ts';
import {
  applyGraphCorrection,
  readHiddenGraphItems,
  resolveGraphCorrection,
} from '../cognitive/graph-corrections-service.ts';
import { readBookGraph } from '../cognitive/graph-service.ts';
import { createLearningSessionService } from '../cognitive/learning-session-service.ts';
import { createPreReadingService } from '../cognitive/pre-reading-service.ts';
import {
  createReadingProgressService,
  sessionError,
  type SessionContext,
} from '../cognitive/reading-progress-service.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import {
  parseProgress,
  parseStart,
  parseSubmission,
  parseUpdate,
  validId,
} from './cognitive-session-input.ts';
import {
  parseApplyGraphCorrection,
  parseResolveMergeCorrection,
} from './graph-correction-input.ts';
import { readJsonBody } from './json-body.ts';
import { decodePathSegment } from './library-router.ts';

export function matchRoute(pathname: string, template: string) {
  const parts = pathname.split('/');
  const pattern = template.split('/');
  if (
    parts.length !== pattern.length ||
    !pattern.every(
      (part, index) => part.startsWith(':') || part === parts[index],
    )
  )
    return null;
  return pattern.flatMap((part, index) => {
    if (!part.startsWith(':')) return [];
    const id = decodePathSegment(parts[index] ?? '', part);
    if (!validId(id)) sessionError(400, `Invalid ${part}.`);
    return [id];
  });
}

export async function handleCognitiveSessionRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  search: URLSearchParams,
  context: SessionContext,
  respond: ApiResponseHelpers,
  hooks?: {
    readonly onProgressUpserted?: (
      bookId: string,
      chapterId: string | null,
    ) => void;
  },
) {
  const graph = matchRoute(pathname, GRAPH_API_ROUTES.bookGraph);
  const takeaways = matchRoute(
    pathname,
    COGNITIVE_SESSION_API_ROUTES.bookTakeaways,
  );
  const graphCorrections = matchRoute(
    pathname,
    GRAPH_API_ROUTES.applyCorrection,
  );
  const graphResolve = matchRoute(pathname, GRAPH_API_ROUTES.resolveCorrection);
  const graphHidden = matchRoute(pathname, GRAPH_API_ROUTES.hiddenNodes);
  const progress = matchRoute(pathname, COGNITIVE_SESSION_API_ROUTES.progress);
  const start = matchRoute(pathname, COGNITIVE_SESSION_API_ROUTES.sessions);
  const active = matchRoute(pathname, COGNITIVE_SESSION_API_ROUTES.active);
  const update = matchRoute(pathname, COGNITIVE_SESSION_API_ROUTES.session);
  const chapter = matchRoute(pathname, COGNITIVE_SESSION_API_ROUTES.preReading);
  if (
    !graph &&
    !takeaways &&
    !graphCorrections &&
    !graphResolve &&
    !graphHidden &&
    !progress &&
    !start &&
    !active &&
    !update &&
    !chapter
  )
    return false;
  if (search.size) sessionError(400, 'Unexpected query parameters.');
  const read = method === 'GET' || method === 'HEAD';
  function unsupported(): never {
    return sessionError(405, 'Unsupported session method.');
  }
  const send = (payload: unknown) =>
    respond.sendJson(res, 200, payload, { headOnly: method === 'HEAD' });
  if (graph) {
    if (!read) unsupported();
    send(readBookGraph(context, graph[0]!));
  } else if (takeaways) {
    if (!read) unsupported();
    send(readBookTakeaways(context.db, takeaways[0]!));
  } else if (graphHidden) {
    if (!read) unsupported();
    send(readHiddenGraphItems(context.db, graphHidden[0]!));
  } else if (graphCorrections) {
    if (method !== 'POST') unsupported();
    send(
      applyGraphCorrection(
        context,
        graphCorrections[0]!,
        parseApplyGraphCorrection(await readJsonBody(req)),
      ),
    );
  } else if (graphResolve) {
    if (method !== 'POST') unsupported();
    send(
      resolveGraphCorrection(
        context,
        graphResolve[0]!,
        graphResolve[1]!,
        parseResolveMergeCorrection(await readJsonBody(req)),
      ),
    );
  } else if (progress) {
    const service = createReadingProgressService(context);
    let record: ReadingProgressResponse['progress'];
    if (read) record = service.getProgress(progress[0]!);
    else if (method === 'PUT') {
      record = service.upsertProgress(
        progress[0]!,
        parseProgress(await readJsonBody(req)),
      );
      hooks?.onProgressUpserted?.(
        progress[0]!,
        record?.currentChapterId ?? null,
      );
    } else unsupported();
    send({ progress: record } satisfies ReadingProgressResponse);
  } else if (chapter) {
    const service = createPreReadingService(context);
    if (read) send(service.getChapterPreReading(chapter[0]!, chapter[1]!));
    else if (method === 'POST')
      send(
        service.submitChapterPreReading(
          chapter[0]!,
          chapter[1]!,
          parseSubmission(await readJsonBody(req)),
        ),
      );
    else unsupported();
  } else {
    const service = createLearningSessionService(context);
    let session: LearningSessionResponse['session'];
    if (start && method === 'POST')
      session = service.startOrResumeSession({
        ...parseStart(await readJsonBody(req)),
        bookId: start[0]!,
      });
    else if (active && read) session = service.getActiveSession(active[0]!);
    else if (update && method === 'PATCH')
      session = service.updateOrCloseSession(
        update[0]!,
        parseUpdate(await readJsonBody(req)),
      );
    else unsupported();
    send({ session } satisfies LearningSessionResponse);
  }
  return true;
}
