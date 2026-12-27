import React from 'react';
import { createRoot } from 'react-dom/client';
import type { BookGraphResponse } from '@qiandu/shared';
import { GraphView } from '../src/components/GraphPage.tsx';
import '../src/styles/index.css';

const longObjectStatement =
  '智人并非孤立于动物界之外，而是属于人科巨猿家族，与黑猩猩的血缘最接近，两者在远古时期拥有共同的母猿祖先。';
const longChapterTitle =
  '第一部分：认知革命与虚构故事如何让大规模陌生人合作成为可能（完整标题展示）';
const longClusterClaim =
  '智人依靠虚构故事跨越了个体经验的边界，在没有血缘关系的前提下建立起规模庞大的信任网络与分工协作体系，这正是认知革命与后续农业革命、科学革命能够接连展开的底层驱动力，也是其他灵长类无法复制的演化分水岭。';

const graph: BookGraphResponse = {
  bookId: 'book-graph-test',
  mode: 'cognitive',
  targetRetention: 0.8,
  redThreshold: 0.6,
  vacationPausedAt: null,
  chapters: [
    {
      chapterId: 'ch-1',
      chapterIndex: 0,
      title: longChapterTitle,
      level: 1,
      sectionKind: 'content',
      structureState: 'available',
      read: true,
    },
    {
      chapterId: 'ch-2',
      chapterIndex: 1,
      title: '第二章：待备课章节占位',
      level: 1,
      sectionKind: 'content',
      structureState: 'missing',
      read: false,
    },
  ],
  clusters: [
    {
      id: 'cluster-long',
      bookId: 'book-graph-test',
      createdAt: '2026-01-01T00:00:00Z',
      chapterId: 'ch-1',
      clusterSeq: 0,
      claim: longClusterClaim,
      anchors: [],
      unitIds: [],
      childObjectIds: ['obj-long', 'obj-short'],
      childSnapshots: [],
      importance: 1,
      stale: false,
      isOrphaned: false,
      updatedAt: '2026-01-01T00:00:00Z',
      coverage: 0.5,
      hasRed: true,
      hasYellow: false,
    },
  ],
  objects: [
    {
      id: 'obj-long',
      bookId: 'book-graph-test',
      createdAt: '2026-01-01T00:00:00Z',
      chapterId: 'ch-1',
      chapterSeq: 0,
      objectType: 'claim',
      statement: longObjectStatement,
      anchors: [],
      status: 'scheduled',
      importance: 1,
      isOrphaned: false,
      stateVersion: 1,
      updatedAt: '2026-01-01T00:00:00Z',
      masteryScore: 48,
      masteryColor: 'red',
      needsRelearn: false,
      postponedUntilAt: null,
      inFreezeWindow: false,
      exempt: false,
      retrievability: 0.48,
      lastVerdict: 'partial',
      dueAt: null,
      waitingForAdmission: false,
      reviewHistory: [],
    },
    {
      id: 'obj-short',
      bookId: 'book-graph-test',
      createdAt: '2026-01-01T00:00:00Z',
      chapterId: 'ch-1',
      chapterSeq: 1,
      objectType: 'concept',
      statement: '共同祖先演化分支',
      anchors: [],
      status: 'scheduled',
      importance: 1,
      isOrphaned: false,
      stateVersion: 1,
      updatedAt: '2026-01-01T00:00:00Z',
      masteryScore: 88,
      masteryColor: 'green',
      needsRelearn: false,
      postponedUntilAt: null,
      inFreezeWindow: false,
      exempt: false,
      retrievability: 0.88,
      lastVerdict: 'hit',
      dueAt: null,
      waitingForAdmission: false,
      reviewHistory: [],
    },
  ],
  edges: [],
};

createRoot(document.querySelector('#root')!).render(
  <GraphView graph={graph} />,
);
