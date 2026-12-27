type TermGroup = '阅读流程' | '内容结构' | '学习反馈' | '图谱与复习';
interface TermGlossaryEntry {
  key: string;
  label: string;
  summary: string;
  group: TermGroup;
}
export const termGlossary: TermGlossaryEntry[] = [
  {
    key: 'argument',
    label: '论点',
    summary: '一段内容中可以独立理解和回顾的核心主张。',
    group: '内容结构',
  },
  {
    key: 'knowledge',
    label: '知识点',
    summary: '值得记住、理解或之后复习的一条具体信息。',
    group: '内容结构',
  },
  {
    key: 'orphan',
    label: '孤立知识点',
    summary: '暂时没有归入章节结构的知识点，仍可单独查看和学习。',
    group: '内容结构',
  },
  {
    key: 'review',
    label: '回顾',
    summary: '用问题或提示重新想起已经读过的内容。',
    group: '阅读流程',
  },
  {
    key: 'prep',
    label: '备课',
    summary: '阅读前整理书籍内容、章节结构和学习材料的过程。',
    group: '阅读流程',
  },
  {
    key: 'pre-reading',
    label: '读前',
    summary: '开始阅读前，用来建立关注方向的简短准备。',
    group: '阅读流程',
  },
  {
    key: 'post-reading',
    label: '读后',
    summary: '读完一章后，用来回想和整理收获的环节。',
    group: '阅读流程',
  },
  {
    key: 'consolidation',
    label: '沉淀',
    summary: '把刚读过的内容整理成自己的理解和收获。',
    group: '阅读流程',
  },
  {
    key: 'mastery',
    label: '掌握度',
    summary: '根据近期回顾表现估算一条知识点保持得有多稳。',
    group: '学习反馈',
  },
  {
    key: 'retrieval-probability',
    label: '回忆概率',
    summary: '系统估计你此刻能想起一条知识点的可能性。',
    group: '学习反馈',
  },
  {
    key: 'target-retention',
    label: '目标保持率',
    summary: '你希望在下一次回顾时仍能想起内容的目标水平。',
    group: '学习反馈',
  },
  {
    key: 'coverage',
    label: '覆盖率',
    summary: '已经回顾到的重点内容占全部重点内容的比例。',
    group: '学习反馈',
  },
  {
    key: 'source',
    label: '原文出处',
    summary: '这条内容在书中对应的页码或原文位置。',
    group: '图谱与复习',
  },
  {
    key: 'chapter-group',
    label: '章节归类',
    summary: '知识点在书籍章节中的组织位置。',
    group: '图谱与复习',
  },
  {
    key: 'irrelevant',
    label: '不相关',
    summary: '与当前书籍或阅读目标关系很小的内容。',
    group: '图谱与复习',
  },
  {
    key: 'disabled',
    label: '停用',
    summary: '暂时从学习和回顾安排中移除，但仍保留记录。',
    group: '图谱与复习',
  },
];
export function getTermGlossaryEntry(key: string) {
  return termGlossary.find((entry) => entry.key === key || entry.label === key);
}
