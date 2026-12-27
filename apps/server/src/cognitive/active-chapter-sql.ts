/** 参与备课、复习、图谱与分母计算的章节：正文且未被取消勾选。 */
export const ACTIVE_CHAPTER_SQL =
  "ch.section_kind='content' AND ch.prep_enabled=1";

/** 被隐藏的章节判定（非正文或取消勾选备课）。 */
export const INACTIVE_CHAPTER_SQL = `NOT (${ACTIVE_CHAPTER_SQL})`;

/** 可进入备课流水线的章节：活跃正文章且具有有效页范围。 */
export const PREPARABLE_CHAPTER_SQL = `${ACTIVE_CHAPTER_SQL} AND ch.prep_start_physical_page IS NOT NULL AND ch.prep_end_physical_page IS NOT NULL AND ch.prep_start_physical_page<=ch.prep_end_physical_page`;
