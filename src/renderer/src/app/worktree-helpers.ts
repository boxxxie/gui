import type { WorktreeInfo } from '../../../shared/types'

export function worktreeLabel(wt: WorktreeInfo): string {
  return wt.branch ?? 'No branch'
}

export function sortWorktrees(worktrees: readonly WorktreeInfo[]): WorktreeInfo[] {
  return [...worktrees].sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1
    return worktreeLabel(a).localeCompare(worktreeLabel(b))
  })
}

export function filterWorktrees(worktrees: readonly WorktreeInfo[], query: string): WorktreeInfo[] {
  const q = query.trim().toLowerCase()
  const sorted = sortWorktrees(worktrees)
  if (!q) return sorted
  return sorted.filter(
    (wt) =>
      (wt.branch ?? 'no branch').toLowerCase().includes(q) ||
      wt.name.toLowerCase().includes(q) ||
      wt.path.toLowerCase().includes(q),
  )
}

export function removeDisabledReason(wt: WorktreeInfo): string | null {
  if (wt.isMain) return 'The main checkout can’t be removed.'
  if (wt.active) return 'Switch away from this worktree before removing it.'
  if (wt.locked) {
    return wt.lockReason ? `Locked: ${wt.lockReason}` : 'This worktree is locked.'
  }
  return null
}
