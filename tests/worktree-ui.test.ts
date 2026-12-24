import { describe, expect, test } from 'bun:test'
import {
  filterWorktrees,
  removeDisabledReason,
  sortWorktrees,
  worktreeLabel,
} from '../src/renderer/src/app/worktree-helpers'
import type { WorktreeInfo } from '../src/shared/types'

const wt = (patch: Partial<WorktreeInfo>): WorktreeInfo => ({
  id: 'wt',
  path: '/repo-wt',
  name: 'repo-wt',
  branch: 'feat',
  head: null,
  isMain: false,
  locked: false,
  lockReason: null,
  missing: false,
  active: false,
  dirty: null,
  ...patch,
})

describe('worktree UI helpers', () => {
  test('worktreeLabel displays No branch for detached HEAD', () => {
    expect(worktreeLabel(wt({ branch: 'main' }))).toBe('main')
    expect(worktreeLabel(wt({ branch: null }))).toBe('No branch')
  })

  test('sortWorktrees places active first, then main, then alphabetical', () => {
    const main = wt({ id: 'main', name: 'repo', branch: 'main', isMain: true })
    const zeta = wt({ id: 'zeta', name: 'zeta', branch: 'zeta' })
    const alpha = wt({ id: 'alpha', name: 'alpha', branch: 'alpha', active: true })
    expect(sortWorktrees([zeta, main, alpha]).map((w) => w.id)).toEqual(['alpha', 'main', 'zeta'])
  })

  test('filterWorktrees matches branch, folder name, and path case-insensitively', () => {
    const list = [
      wt({ id: 'a', branch: 'feat/cards', name: 'wt-cards', path: '/src/wt-cards' }),
      wt({ id: 'b', branch: null, name: 'wt-detached', path: '/src/wt-detached' }),
    ]
    expect(filterWorktrees(list, 'CARDS').map((w) => w.id)).toEqual(['a'])
    expect(filterWorktrees(list, 'no branch').map((w) => w.id)).toEqual(['b'])
    expect(filterWorktrees(list, '/src/').map((w) => w.id)).toEqual(['a', 'b'])
  })

  test('removeDisabledReason explains why main, active, or locked worktrees cannot be removed', () => {
    expect(removeDisabledReason(wt({ isMain: true }))).toContain('main')
    expect(removeDisabledReason(wt({ active: true }))).toContain('Switch away')
    expect(removeDisabledReason(wt({ locked: true, lockReason: 'USB' }))).toContain('USB')
    expect(removeDisabledReason(wt({}))).toBeNull()
  })
})
