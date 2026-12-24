import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { waitFor } from './helpers/env'
import { expect, test } from './helpers/test'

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

test('switches, opens in a new tab, shows dirty badge, and manages git worktrees via WorktreeSheet', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root } = session.fixture
  const mainRepo = realpathSync(root)
  const linkedPath = join(dirname(mainRepo), 'wt-feature-ui')

  if (!existsSync(join(mainRepo, '.git'))) git(['init', '-b', 'main'], mainRepo)
  git(['add', '.'], mainRepo)
  git(['commit', '--allow-empty', '-m', 'init'], mainRepo)
  git(['worktree', 'add', '-b', 'feat/worktree-ui', linkedPath], mainRepo)
  const linkedReal = realpathSync(linkedPath)

  try {
    await session.chrome.evaluate((target) => window.gui.openRecent(target), mainRepo)
    await session.waitForPreview()

    // Toolbar branch pill shows the current branch and opens WorktreeSheet visibly above the preview.
    const branchPill = session.chrome.getByRole('button', { name: /Switch worktree \(/ })
    await expect(branchPill).toBeVisible()
    await branchPill.click()

    const dialog = session.chrome.getByRole('dialog', { name: 'Worktrees' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('feat/worktree-ui')).toBeVisible()

    // Switch in-place to the linked worktree (inherits trust & parent project name).
    await dialog.getByRole('button', { name: /feat\/worktree-ui/ }).click()
    await waitFor(async () => {
      const state = await session.state()
      return state.project?.root === linkedReal && state.branch?.branch === 'feat/worktree-ui'
        ? state
        : null
    }, 'switched to linked worktree')

    // Dirty badge appears after writing an untracked file in mainRepo.
    writeFileSync(join(mainRepo, 'dirty-note.txt'), 'uncommitted')
    const wtPill = session.chrome.getByRole('button', {
      name: /Switch worktree \(feat\/worktree-ui\)/,
    })
    await wtPill.click()
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Dirty').first()).toBeVisible()

    // Open main checkout in a new tab from WorktreeSheet.
    await dialog.getByRole('button', { name: 'Open in new tab' }).nth(1).click()
    await waitFor(async () => {
      const state = await session.state()
      return state.tabs.length === 2 ? state : null
    }, 'two tabs open')

    const finalState = await session.state()
    expect(
      finalState.tabs.some((tab) => tab.isLinkedWorktree && tab.subtitle === 'feat/worktree-ui'),
    ).toBe(true)
  } finally {
    try {
      git(['worktree', 'remove', '--force', linkedReal], mainRepo)
    } catch {
      rmSync(linkedReal, { recursive: true, force: true })
    }
  }
})
