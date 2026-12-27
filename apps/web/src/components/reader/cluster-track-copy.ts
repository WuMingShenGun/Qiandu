// Reader-facing copy for argument-cluster margin tracks. GLOSSARY.md asks
// reader UI to call an argument cluster 「论点」 and avoid the single-character
// 「论点」; the compact `论点 N` badge stays a visual identifier.
export function clusterTrackTitle(clusterNumber: number): string {
  return `论点 ${clusterNumber} 范围 · 点击查看本部分伴读`;
}

export function clusterTrackAriaLabel(clusterNumber: number): string {
  return `查看论点 ${clusterNumber} 对应部分伴读`;
}
