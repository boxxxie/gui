import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

let userData = ''
mock.module('electron', () => ({
  app: {
    getPath: () => userData,
    addRecentDocument: () => {},
    clearRecentDocuments: () => {},
  },
  dialog: { showMessageBox: async () => ({ response: 1 }) },
}))

const { isAutoApprove, setAutoApprove } = await import('../src/main/auto-approve')
const { getPrefs, setPrefs } = await import('../src/main/prefs')
const { addRecent, loadRecent, recentOpenTarget, withChats } = await import('../src/main/recent')
const { getEffectiveStartCommand, resolveProject, saveStartCommand } = await import(
  '../src/main/start-commands'
)
const { isTrusted, recordTrustedScripts, trust, trustedScripts, untrust } = await import(
  '../src/main/trust'
)

const dirs: string[] = []
function scratch() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gui-wt-state-')))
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

function makeRepoWithWorktree() {
  const base = scratch()
  const main = join(base, 'phoenix-app')
  const wt = join(base, 'wt-feat')
  mkdirSync(main, { recursive: true })
  git(['init', '-b', 'main'], main)
  writeFileSync(join(main, 'README.md'), '# demo\n')
  git(['add', 'README.md'], main)
  git(['commit', '-m', 'init'], main)
  git(['worktree', 'add', '-b', 'feat', wt], main)
  return { main: realpathSync(main), wt: realpathSync(wt) }
}

beforeEach(() => {
  userData = scratch()
  setPrefs({ askRoots: [], apps: {}, guides: {}, previewTargets: {} })
})

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('auto-approve conservative migration', () => {
  test('returns false when either projectKey or legacy rawRoot is in askRoots, and clears both on Auto on', () => {
    setPrefs({ askRoots: ['/wt/legacy'] })
    expect(isAutoApprove('/main', '/wt/legacy')).toBe(false)
    expect(isAutoApprove('/main', '/wt/other')).toBe(true)

    setAutoApprove('/main', true, '/wt/legacy')
    expect(getPrefs().askRoots).toEqual([])
    expect(isAutoApprove('/main', '/wt/legacy')).toBe(true)

    setAutoApprove('/main', false, '/wt/legacy')
    expect(getPrefs().askRoots).toEqual(['/main'])
    expect(isAutoApprove('/main', '/wt/other')).toBe(false)
  })
})

describe('trust inheritance and non-clobbering script records', () => {
  test('trusting main checkout trusts linked worktrees, and untrust clears both', async () => {
    const { main, wt } = makeRepoWithWorktree()
    await trust(main)
    expect(await isTrusted(main)).toBe(true)
    expect(await isTrusted(wt)).toBe(true)

    await untrust(main)
    expect(await isTrusted(main)).toBe(false)
    expect(await isTrusted(wt)).toBe(false)
  })

  test('unchanged scripts inherit from main; divergent worktree scripts do not clobber main', async () => {
    const { main, wt } = makeRepoWithWorktree()
    const mainScripts = { starts: { '.': 'vite' }, installs: null }
    const wtScripts = { starts: { '.': 'vite --port 4001' }, installs: null }

    await trust(main)
    await recordTrustedScripts(main, mainScripts)
    expect(await trustedScripts(wt)).toEqual(mainScripts)

    // Divergent script approved in linked worktree must NOT overwrite main's record.
    await recordTrustedScripts(wt, wtScripts)
    expect(await trustedScripts(wt)).toEqual(wtScripts)
    expect(await trustedScripts(main)).toEqual(mainScripts)

    // Untrusting main clears both records.
    await untrust(main)
    expect(await trustedScripts(main)).toBeNull()
    expect(await trustedScripts(wt)).toBeNull()
  })
})

describe('start command fallback across worktrees', () => {
  test('inherits only spawn commands from main, never attach URLs, and saves overrides strictly per worktree', async () => {
    const { main, wt } = makeRepoWithWorktree()

    // Main has a spawn command -> worktree inherits it with scope: 'main'.
    await saveStartCommand(main, { command: 'mix phx.server', dir: null, url: null })
    expect(await getEffectiveStartCommand(wt)).toEqual({
      start: { command: 'mix phx.server', dir: null, url: null },
      scope: 'main',
    })

    // Worktree override wins and does not modify main.
    await saveStartCommand(wt, {
      mode: 'attach',
      url: 'http://127.0.0.1:4007/',
      logFile: null,
    })
    expect(await getEffectiveStartCommand(wt)).toEqual({
      start: {
        mode: 'attach',
        url: 'http://127.0.0.1:4007/',
        logFile: null,
        previous: { command: 'mix phx.server', dir: null, url: null },
      },
      scope: 'worktree',
    })
    expect(await getEffectiveStartCommand(main)).toEqual({
      start: { command: 'mix phx.server', dir: null, url: null },
      scope: 'worktree',
    })

    // Clearing worktree override falls back to main's spawn command with fixed url stripped.
    await saveStartCommand(main, {
      command: 'mix phx.server',
      dir: null,
      url: 'http://127.0.0.1:4006/',
    })
    await saveStartCommand(wt, null)
    expect(await getEffectiveStartCommand(wt)).toEqual({
      start: { command: 'mix phx.server', dir: null, url: null },
      scope: 'main',
    })

    // Main has an attach URL -> worktree MUST NOT silently inherit it!
    await saveStartCommand(main, {
      mode: 'attach',
      url: 'http://127.0.0.1:4006/',
      logFile: null,
    })
    expect(await getEffectiveStartCommand(wt)).toBeNull()

    // resolveProject populates projectKey, mainRoot, isLinkedWorktree, and parent name.
    const resolved = await resolveProject(wt, null)
    expect(resolved.project.projectKey).toBe(main)
    expect(resolved.project.mainRoot).toBe(main)
    expect(resolved.project.isLinkedWorktree).toBe(true)
    expect(resolved.project.name).toBe(basename(main))
    expect(resolved.project.startCommandScope).toBeNull()
  })
})

describe('recent projects collapsing', () => {
  test('recordTrustedScripts clears stale worktree override when scripts revert to main', async () => {
    const { main, wt } = makeRepoWithWorktree()
    const mainScripts = { starts: { '.': 'vite' }, installs: null }
    const wtScripts = { starts: { '.': 'vite --port 4000' }, installs: null }
    await recordTrustedScripts(main, mainScripts)
    await recordTrustedScripts(wt, wtScripts)
    expect(await trustedScripts(wt)).toEqual(wtScripts)

    // Reverting to match main clears the override instead of leaving a stale shadow entry.
    await recordTrustedScripts(wt, mainScripts)
    expect(await trustedScripts(wt)).toEqual(mainScripts)
  })

  test('collapses linked worktrees under mainRoot and resolves lastWorktree with fallback', async () => {
    const { main, wt } = makeRepoWithWorktree()
    await addRecent({ root: wt, name: basename(main) })
    const list = await loadRecent()
    expect(list).toHaveLength(1)
    expect(list[0].root).toBe(main)
    expect(list[0].name).toBe(basename(main))
    expect(list[0].lastWorktree).toBe(wt)
    expect(await recentOpenTarget(list[0])).toBe(wt)

    // Deleting the linked worktree falls back cleanly to mainRoot.
    rmSync(wt, { recursive: true, force: true })
    expect(await recentOpenTarget(list[0])).toBe(main)
    const hydrated = await withChats(list)
    expect(hydrated).toHaveLength(1)
  })
})
