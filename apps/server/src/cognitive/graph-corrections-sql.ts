/**
 * SQL predicates excluding manually hidden or merged nodes (graph_corrections
 * with review_status='applied' AND revoked_at IS NULL).
 *
 * Uses COALESCE(json_extract(...), '[]') so missing/null cascadeObjectIds never
 * fails or drops rows under SQLite's json_each.
 */
export function visibleL2Sql(alias = 'ko'): string {
  return `NOT EXISTS (
    SELECT 1 FROM graph_corrections gc
    WHERE gc.book_id = ${alias}.book_id
      AND gc.review_status = 'applied'
      AND gc.revoked_at IS NULL
      AND (
        (gc.action_type = 'hide_node' AND gc.target_layer = 'l2' AND gc.target_id = ${alias}.id)
        OR (gc.action_type = 'merge_node' AND gc.target_layer = 'l2' AND gc.secondary_id = ${alias}.id)
        OR (
          gc.action_type = 'hide_node'
          AND gc.target_layer = 'l1'
          AND EXISTS (
            SELECT 1 FROM json_each(COALESCE(json_extract(gc.payload_json, '$.cascadeObjectIds'), '[]')) cid
            WHERE cid.value = ${alias}.id
          )
        )
      )
  )`;
}

export function visibleL1Sql(alias = 'ac'): string {
  return `NOT EXISTS (
    SELECT 1 FROM graph_corrections gc
    WHERE gc.book_id = ${alias}.book_id
      AND gc.review_status = 'applied'
      AND gc.revoked_at IS NULL
      AND (
        (gc.action_type = 'hide_node' AND gc.target_layer = 'l1' AND gc.target_id = ${alias}.id)
        OR (gc.action_type = 'merge_node' AND gc.target_layer = 'l1' AND gc.secondary_id = ${alias}.id)
      )
  )`;
}
