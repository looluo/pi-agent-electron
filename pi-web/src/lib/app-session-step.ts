export interface SessionStepRow {
  family: { root: { id: string } };
}

export function adjacentSessionRow<T extends SessionStepRow>(
  rows: readonly T[],
  selectedRootId: string | null | undefined,
  delta: 1 | -1,
): T | null {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const row of rows) {
    const id = row.family.root.id;
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(row);
  }
  if (unique.length < 2) return null;
  const currentIndex = selectedRootId == null
    ? -1
    : unique.findIndex((row) => row.family.root.id === selectedRootId);
  const nextIndex = currentIndex === -1
    ? (delta === 1 ? 0 : unique.length - 1)
    : (currentIndex + delta + unique.length) % unique.length;
  return unique[nextIndex] ?? null;
}
