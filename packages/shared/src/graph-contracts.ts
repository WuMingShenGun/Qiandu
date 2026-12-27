import type {
  ArgumentClusterRecord,
  KnowledgeObjectRecord,
  KnowledgeEdgeRecord,
  PointVerdict,
  ReviewLogRecord,
} from './cognitive-contracts.ts';
import type { ReadingMode, SectionKind } from './library-contracts.ts';
export const GRAPH_API_ROUTES = {
  bookGraph: '/v1/books/:bookId/graph',
  applyCorrection: '/v1/books/:bookId/graph/corrections',
  resolveCorrection:
    '/v1/books/:bookId/graph/corrections/:correctionId/resolve',
  hiddenNodes: '/v1/books/:bookId/graph/hidden',
} as const;
export const buildBookGraphRoute = (bookId: string) =>
  `/v1/books/${encodeURIComponent(bookId)}/graph`;
export const buildGraphCorrectionsRoute = (bookId: string) =>
  `/v1/books/${encodeURIComponent(bookId)}/graph/corrections`;
export const buildResolveGraphCorrectionRoute = (
  bookId: string,
  correctionId: string,
) =>
  `/v1/books/${encodeURIComponent(bookId)}/graph/corrections/${encodeURIComponent(correctionId)}/resolve`;
export const buildHiddenGraphItemsRoute = (bookId: string) =>
  `/v1/books/${encodeURIComponent(bookId)}/graph/hidden`;

export type GraphCorrectionLayer = 'l1' | 'l2';

export type ApplyGraphCorrectionRequest =
  | {
      kind: 'hide_node';
      targetLayer: GraphCorrectionLayer;
      targetId: string;
      cascadeChildren?: boolean;
    }
  | {
      kind: 'restore_node';
      correctionId?: string;
      targetLayer?: GraphCorrectionLayer;
      targetId?: string;
    }
  | { kind: 'deactivate_object'; objectId: string }
  | { kind: 'activate_object'; objectId: string }
  | {
      kind: 'delete_edge';
      targetLayer: GraphCorrectionLayer;
      fromId: string;
      toId: string;
      relationType: string;
    }
  | { kind: 'restore_edge'; correctionId: string }
  | {
      kind: 'merge_node';
      targetLayer: GraphCorrectionLayer;
      primaryId: string;
      secondaryId: string;
    };

export interface ResolveMergeCorrectionRequest {
  decision: 'confirm' | 'cancel';
}

export interface GraphMergePreview {
  targetLayer: GraphCorrectionLayer;
  keptId: string;
  mergedId: string;
  fsrsSourceId?: string | null;
  keptStability?: number | null;
  mergedStability?: number | null;
}

export interface ApplyGraphCorrectionResponse {
  correctionId: string | null;
  kind: ApplyGraphCorrectionRequest['kind'];
  mergePreview?: GraphMergePreview;
  affectedClusterIds: readonly string[];
}

export interface ResolveMergeCorrectionResponse {
  correctionId: string;
  status: 'applied' | 'revoked';
  mergePreview?: GraphMergePreview;
  affectedClusterIds: readonly string[];
}

export interface ManualHiddenNodeView {
  correctionId: string;
  targetLayer: GraphCorrectionLayer;
  targetId: string;
  statement: string;
  chapterId: string | null;
  chapterTitle: string | null;
  isCascadedChild: boolean;
  canRestore: true;
  createdAt: string;
}

export interface ManualDeletedEdgeView {
  correctionId: string;
  targetLayer: GraphCorrectionLayer;
  fromId: string;
  toId: string;
  relationType: string;
  canRestore: true;
  createdAt: string;
}

export interface DerivedExcludedNodeView {
  targetLayer: GraphCorrectionLayer;
  targetId: string;
  statement: string;
  chapterId: string;
  chapterTitle: string;
  source: 'non_content_chapter' | 'prep_disabled_chapter';
  canRestore: false;
}

export interface HiddenGraphItemsResponse {
  bookId: string;
  manualHiddenNodes: readonly ManualHiddenNodeView[];
  manualDeletedEdges: readonly ManualDeletedEdgeView[];
  derivedExcludedNodes: readonly DerivedExcludedNodeView[];
}

export interface PendingMergeConfirmationView {
  correctionId: string;
  targetLayer: GraphCorrectionLayer;
  primaryStatementSnapshot: string | null;
  secondaryStatementSnapshot: string | null;
  candidatePrimaryId: string | null;
  candidatePrimaryStatement: string | null;
  candidateSecondaryId: string | null;
  candidateSecondaryStatement: string | null;
  primaryOverlap: number;
  secondaryOverlap: number;
  reason: 'low_overlap' | 'ambiguous' | 'same_node' | 'unmatched';
  createdAt: string;
}

export interface GraphCluster extends ArgumentClusterRecord {
  cascadeChildCount?: number;
  coverage: number;
  hasRed: boolean;
  hasYellow: boolean;
}
export interface GraphObject extends KnowledgeObjectRecord {
  reviewStability?: number | null;
  masteryScore: number | null;
  masteryColor: 'gray' | 'red' | 'yellow' | 'green';
  needsRelearn: boolean;
  retrievability: number | null;
  lastVerdict: PointVerdict | null;
  dueAt: string | null;
  postponedUntilAt: string | null;
  inFreezeWindow: boolean;
  exempt: boolean;
  waitingForAdmission: boolean;
  reviewHistory: readonly ReviewLogRecord[];
}
export interface BookGraphResponse {
  bookId: string;
  mode: ReadingMode;
  targetRetention: number;
  redThreshold: number;
  vacationPausedAt: string | null;
  chapters: readonly {
    chapterId: string;
    chapterIndex: number;
    title: string;
    level: number;
    sectionKind: SectionKind;
    structureState: 'missing' | 'needs_ocr' | 'available';
    read: boolean;
  }[];
  clusters: readonly GraphCluster[];
  objects: readonly GraphObject[];
  disabledObjects?: readonly GraphObject[];
  edges: readonly KnowledgeEdgeRecord[];
  pendingMergeConfirmations?: readonly PendingMergeConfirmationView[];
}
