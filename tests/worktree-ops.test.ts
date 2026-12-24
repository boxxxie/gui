import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

let userData = ''
mock.module('electron', () => ({
  app: { getPath: () => userData },
  dialog: { showMessageBox: async () => ({ response: 1 }) },
}))

const actualShellEnv = { ...(await import('../src/main/shell-env')) }
mock.module('../src/main/shell-env', () => ({
  ...actualShellEnv,
  getShellEnv: async () => ({ PATH: process.env.PATH }),
}))
afterAll(() => {
  mock.module('../src/main/shell-env', () => actualShellEnv)
})

const { trust } = await import('../src/main/trust')
const {
  branchSlug,
  createWorktree,
  defaultWorktreePath,
  pruneWorktrees,
  removeWorktree,
  worktreeDirtyStatuses,
} = await import('../src/main/worktree-ops')
const { inspectWorktrees } = await import('../src/main/worktrees')

const dirs: string[] = []
function scratch() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gui-wt-ops-')))
  dirs.push(dir)
  return dir
}

function git(args: string[], cwd: string) {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: 'ignore',
  })
}

function makeRepo(name = 'demo-app') {
  const base = scratch()
  const main = join(base, name)
  mkdirSync(main, { recursive: true })
  git(['init', '-b', 'main'], main)
  writeFileSync(join(main, 'README.md'), '# demo\n')
  git(['add', 'README.md'], main)
  git(['commit', '-m', 'init'], main)
  return realpathSync(main)
}

beforeEach(() => {
  userData = scratch()
})

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('trust-gated git worktree operations', () => {
  test('refuses create, remove, prune, and dirty checks when project is untrusted', async () => {
    const main = makeRepo()
    await expect(
      createWorktree(main, {
        branch: 'feat-x',
        existingBranch: false,
        path: join(dirname(main), 'wt-x'),
      }),
    ).rejects.toThrow(/trust/i)
    await expect(removeWorktree(main, main)).rejects.toThrow(/trust/i)
    await expect(pruneWorktrees(main)).rejects.toThrow(/trust/i)
    expect(await worktreeDirtyStatuses(main, [main])).toEqual({ [main]: null })
  })

  test('defaultWorktreePath uses sibling folder unless .worktrees exists or is ignored', async () => {
    const main = makeRepo('my-repo')
    expect(await defaultWorktreePath(main, 'feat/cool')).toBe(
      join(dirname(main), 'my-repo-worktrees', 'feat-cool'),
    )

    mkdirSync(join(main, '.worktrees'))
    expect(await defaultWorktreePath(main, 'feat/cool')).toBe(join(main, '.worktrees', 'feat-cool'))
  })

  test('creates a worktree on a new branch, checks dirty status, refuses dirty removal, removes clean worktree, and prunes stale', async () => {
    const main = makeRepo('my-repo')
    await trust(main)

    const dest = join(dirname(main), 'wt-feature')
    await createWorktree(main, { branch: 'feat/cards', existingBranch: false, path: dest })
    const destReal = realpathSync(dest)

    // Dirty status: clean initially, dirty after editing.
    expect(await worktreeDirtyStatuses(main, [main, destReal])).toEqual({
      [main]: false,
      [destReal]: false,
    })
    writeFileSync(join(destReal, 'dirty.txt'), 'uncommitted')
    expect(await worktreeDirtyStatuses(main, [destReal])).toEqual({ [destReal]: true })

    // Refuses removing dirty worktree (never passes --force).
    await expect(removeWorktree(main, destReal)).rejects.toThrow()

    // Clean it and remove cleanly.
    rmSync(join(destReal, 'dirty.txt'))
    await removeWorktree(main, destReal)
    expect(existsSync(destReal)).toBe(false)
    expect((await inspectWorktrees(main))?.worktrees.some((w) => w.path === destReal)).toBe(false)

    // Prune stale worktree.
    const stale = join(dirname(main), 'wt-stale')
    await createWorktree(main, { branch: 'stale-branch', existingBranch: false, path: stale })
    rmSync(stale, { recursive: true, force: true })
    await pruneWorktrees(main)
    expect((await inspectWorktrees(main))?.worktrees.some((w) => w.branch === 'stale-branch')).toBe(
      false,
    )
  })

  test('refuses removing main checkout and rejects invalid branch names and option injection', async () => {
    const main = makeRepo('my-repo')
    await trust(main)

    await expect(removeWorktree(main, main)).rejects.toThrow(/main/i)
    await expect(removeWorktree(main, '--force')).rejects.toThrow(/linked worktree/i)
    await expect(removeWorktree(main, join(dirname(main), 'unknown'))).rejects.toThrow(
      /linked worktree/i,
    )
    await expect(
      createWorktree(main, {
        branch: 'bad..branch name',
        existingBranch: false,
        path: join(dirname(main), 'wt-bad'),
      }),
    ).rejects.toThrow(/branch/i)
    await expect(
      createWorktree(main, {
        branch: '--allow-onelevel',
        existingBranch: false,
        path: join(dirname(main), 'wt-opt-branch'),
      }),
    ).rejects.toThrow(/branch/i)
    await expect(
      createWorktree(main, {
        branch: 'safe-branch',
        existingBranch: false,
        baseRef: '--force',
        path: join(dirname(main), 'wt-opt-base'),
      }),
    ).rejects.toThrow(/base ref/i)

    expect(branchSlug('é.é')).toBe('worktree')
    expect(branchSlug('..')).toBe('worktree')
    expect(branchSlug('foo.é')).toBe('foo')
  })
})
