export type TopBlockLike = {
  id: string
  name: string
  area_id?: string | null
}

export type TopBlockProjectLike<T extends TopBlockLike = TopBlockLike> = {
  name: string
  top_block_id?: string | null
  blocks?: readonly T[]
}

/** Whether `block` is explicitly designated as the project's TOP (Full-chip) block. */
export function isExplicitTopBlock(
  project: TopBlockProjectLike | null | undefined,
  block: TopBlockLike | null | undefined,
): boolean {
  if (!project || !block) return false
  const explicitId = (project.top_block_id || '').trim()
  if (!explicitId) return false
  return block.id === explicitId || (Boolean(block.area_id) && block.area_id === explicitId)
}

/**
 * Determine whether `block` is the project's effective TOP (Full-chip) block.
 *
 * When `project.top_block_id` is explicitly designated, only that block matches.
 * Otherwise falls back to matching `block.name.trim() === project.name.trim()`.
 */
export function isProjectTopBlock(
  project: TopBlockProjectLike | null | undefined,
  block: TopBlockLike | null | undefined,
): boolean {
  if (!project || !block) return false
  const explicitId = (project.top_block_id || '').trim()
  if (explicitId) {
    return block.id === explicitId || (Boolean(block.area_id) && block.area_id === explicitId)
  }
  const pName = project.name.trim()
  const bName = block.name.trim()
  return Boolean(pName && bName && pName === bName)
}

/** Resolve the effective TOP block from a project's block list. */
export function findProjectTopBlock<T extends TopBlockLike>(
  project: TopBlockProjectLike | null | undefined,
  blocks?: readonly T[],
): T | undefined {
  if (!project) return undefined
  const list = (blocks ?? (project.blocks as readonly T[] | undefined)) || []
  return list.find(b => isProjectTopBlock(project, b))
}

/**
 * Sort blocks within a project so the effective TOP (Full-chip) block always
 * appears first, followed by all remaining blocks sorted alphabetically by name.
 */
export function sortProjectBlocks<T extends TopBlockLike>(
  project: TopBlockProjectLike<T> | null | undefined,
): T[]
export function sortProjectBlocks<T extends TopBlockLike>(
  project: TopBlockProjectLike | null | undefined,
  blocks: readonly T[],
): T[]
export function sortProjectBlocks<T extends TopBlockLike>(
  project: TopBlockProjectLike | null | undefined,
  blocks?: readonly T[],
): T[] {
  const list = (blocks ?? (project?.blocks as readonly T[] | undefined)) || []
  if (list.length <= 1) return [...list]
  return [...list].sort((a, b) => {
    const aTop = isProjectTopBlock(project, a)
    const bTop = isProjectTopBlock(project, b)
    if (aTop !== bTop) return aTop ? -1 : 1
    const aName = a.name.trim()
    const bName = b.name.trim()
    return aName.localeCompare(bName, 'en', { numeric: true, sensitivity: 'base' })
      || aName.localeCompare(bName, 'en')
      || a.id.localeCompare(b.id)
  })
}
