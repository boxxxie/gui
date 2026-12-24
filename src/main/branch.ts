import type { BranchStatus } from '../shared/types'
import { resolveGitLayout } from './worktrees'

export { type GitDir, gitDirOf } from './worktrees'

/**
 * The branch the toolbar shows, read from Git's HEAD file; null outside a repository.
 * Reads files only, never runs Git: Git can run the project's own code (hooks, fsmonitor),
 * and this is read as a project opens, before anything is trusted.
 */
export async function branchStatus(root: string): Promise<BranchStatus | null> {
  const layout = await resolveGitLayout(root)
  if (!layout) return null
  return {
    branch: layout.branch,
    head: layout.head,
    isLinked: layout.isLinked,
    mainRoot: layout.mainRoot,
  }
}
