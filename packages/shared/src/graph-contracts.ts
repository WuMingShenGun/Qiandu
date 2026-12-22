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
} as const;
export const buildBookGraphRoute = (bookId: string) =>
  `/v1/books/${encodeURIComponent(bookId)}/graph`;
export interface GraphCluster extends ArgumentClusterRecord {
  coverage: number;
  hasRed: boolean;
  hasYellow: boolean;
}
export interface GraphObject extends KnowledgeObjectRecord {
  masteryScore: number | null;
  masteryColor: 'gray' | 'red' | 'yellow' | 'green';
  needsRelearn: boolean;
  retrievability: number | null;
  lastVerdict: PointVerdict | null;
  dueAt: string | null;
  waitingForAdmission: boolean;
  reviewHistory: readonly ReviewLogRecord[];
}
export interface BookGraphResponse {
  bookId: string;
  mode: ReadingMode;
  targetRetention: number;
  redThreshold: number;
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
  edges: readonly KnowledgeEdgeRecord[];
}
