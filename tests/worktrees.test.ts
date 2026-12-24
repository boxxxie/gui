import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { branchStatus } from '../src/main/branch'
import { detectProject } from '../src/main/project'
import {
  checkoutOf,
  hasOtherWorktree,
  inspectWorktrees,
  listWorktrees,
  normalizePathKey,
  parseWorktrees,
  placeIn,
  projectKey,
  samePathKey,
  worktreeFolder,
  worktreeName,
} from '../src/main/worktrees'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]) {
  const config = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']
  return execFileSync('git', [...config, '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  })
}

/** A repo with one commit, holding `apps/web`. */
function makeRepo() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gui-worktrees-')))
  dirs.push(base)
  const main = join(base, 'repo')
  mkdirSync(join(main, 'apps', 'web'), { recursive: true })
  writeFileSync(join(main, 'apps', 'web', 'index.html'), '<h1>Web</h1>')
  git(main, 'init', '--quiet', '-b', 'main')
  git(main, 'add', '-A')
  git(main, 'commit', '--quiet', '-m', 'init')
  return { base, main }
}

/** Entries as `git worktree list --porcelain` writes them, each line ending in `end`. */
const porcelain = (entries: string[][], end = '\0') =>
  entries.map((lines) => [...lines, ''].join(end) + end).join('')

describe('parseWorktrees', () => {
  const entries = [
    ['worktree /repo', 'HEAD 1111111111', 'branch refs/heads/main'],
    ['worktree /wt/with space', 'HEAD 2222222222', 'branch refs/heads/feat/a', 'locked on a disk'],
    ['worktree /wt/detached', 'HEAD 3333333333', 'detached'],
    ['worktree /wt/gone', 'HEAD 4444444444', 'branch refs/heads/old', 'prunable gone'],
  ]
  const wanted = [
    { path: '/repo', branch: 'main', head: '1111111111' },
    { path: '/wt/with space', branch: 'feat/a', head: '2222222222' },
    { path: '/wt/detached', branch: null, head: '3333333333' },
  ]

  test('reads branches, detached and locked ones, and leaves out the prunable', () => {
    expect(parseWorktrees(porcelain(entries))).toEqual(wanted)
  })

  test('reads the newline form of a git before 2.36', () => {
    expect(parseWorktrees(porcelain(entries, '\n'), '\n')).toEqual(wanted)
  })

  test('keeps a newline in a path, and leaves out a bare repository', () => {
    const odd = [
      ['worktree /repo.git', 'bare'],
      ['worktree /wt/a\nb', 'HEAD 5555555555', 'detached'],
    ]
    expect(parseWorktrees(porcelain(odd)).map(({ path }) => path)).toEqual(['/wt/a\nb'])
    expect(parseWorktrees('')).toEqual([])
  })
})

test('the checkout a folder is in is the innermost one', () => {
  const tops = ['/repo', '/repo/.worktrees/a', '/repo-b']
  expect(checkoutOf('/repo/apps/web', tops)).toBe('/repo')
  expect(checkoutOf('/repo/.worktrees/a/apps', tops)).toBe('/repo/.worktrees/a')
  expect(checkoutOf('/repo-b', tops)).toBe('/repo-b')
  expect(checkoutOf('/repo-bc', tops)).toBeNull()
})

test('a subfolder keeps its place in another checkout, or gives way to its top', async () => {
  const { base, main } = makeRepo()
  const other = join(base, 'other')
  mkdirSync(join(other, 'apps', 'web'), { recursive: true })
  writeFileSync(join(other, 'docs'), 'a file, not a folder')
  expect(await placeIn(join(main, 'apps', 'web'), main, other)).toBe(join(other, 'apps', 'web'))
  expect(await placeIn(join(main, 'docs'), main, other)).toBe(other)
  expect(await placeIn(join(main, 'gone'), main, other)).toBe(other)
  expect(await placeIn(main, main, other)).toBe(other)
  expect(await placeIn('/elsewhere', null, other)).toBe(other)
})

describe('a real repository', () => {
  test('lists its checkouts as they are now, with the current one and the same subfolder', async () => {
    const { base, main } = makeRepo()
    expect(await hasOtherWorktree(main)).toBe(false)

    const inside = join(main, '.worktrees', 'inside')
    const detached = join(base, 'detached')
    const gone = join(base, 'gone')
    git(main, 'worktree', 'add', '--quiet', '-b', 'feat/inside', inside)
    git(main, 'worktree', 'add', '--quiet', '--detach', detached)
    git(main, 'worktree', 'add', '--quiet', '-b', 'gone', gone)
    git(main, 'worktree', 'lock', detached)
    rmSync(gone, { recursive: true })
    rmSync(join(detached, 'apps'), { recursive: true })
    const head = git(main, 'rev-parse', 'HEAD').trim()

    const web = join(inside, 'apps', 'web')
    expect(await listWorktrees(web, process.env)).toEqual([
      { path: main, branch: 'main', head, target: join(main, 'apps', 'web'), current: false },
      { path: detached, branch: null, head, target: detached, current: false },
      { path: inside, branch: 'feat/inside', head, target: web, current: true },
    ])
    expect(await hasOtherWorktree(main)).toBe(true)
    expect(await hasOtherWorktree(web)).toBe(true)
    expect(await branchStatus(web)).toMatchObject({ branch: 'feat/inside' })
  })

  test('a worktree whose folder is gone is no other worktree', async () => {
    const { base, main } = makeRepo()
    const gone = join(base, 'gone')
    git(main, 'worktree', 'add', '--quiet', '-b', 'gone', gone)
    expect(await hasOtherWorktree(main)).toBe(true)
    rmSync(gone, { recursive: true })
    expect(await hasOtherWorktree(main)).toBe(false)
    expect((await listWorktrees(main, process.env)).map(({ path }) => path)).toEqual([main])
  })

  test('a bare repository is never offered, by either name', async () => {
    const { base, main } = makeRepo()
    for (const name of ['bare.git', join('project', '.git')]) {
      const bare = join(base, name)
      git(base, 'clone', '--quiet', '--bare', main, bare)
      const one = join(base, `${name.length}-one`)
      git(bare, 'worktree', 'add', '--quiet', '-b', 'one', one)
      expect(await hasOtherWorktree(one)).toBe(false)
      git(bare, 'worktree', 'add', '--quiet', '-b', 'two', join(base, `${name.length}-two`))
      expect(await hasOtherWorktree(one)).toBe(true)
      expect((await listWorktrees(one, process.env)).map(({ branch }) => branch)).toEqual([
        'one',
        'two',
      ])
    }
  })

  test('says so when there is no git to ask, or no repository', async () => {
    const { base, main } = makeRepo()
    expect(listWorktrees(main, { PATH: '' })).rejects.toThrow('git was not found')
    expect(listWorktrees(base, process.env)).rejects.toThrow()
    expect(await hasOtherWorktree(base)).toBe(false)
  })
})

test('names a checkout by its branch or short commit, long ones cut in the middle', () => {
  expect(worktreeName({ path: '/a', branch: 'main', head: 'abcdef0123' })).toBe('main')
  expect(worktreeName({ path: '/a', branch: null, head: 'abcdef0123' })).toBe('abcdef0')
  const long = worktreeName({ path: '/a', branch: `start-${'x'.repeat(200)}-end`, head: null })
  expect(long).toHaveLength(36)
  expect(long).toMatch(/^start-x+…x+-end$/)
})

test.skipIf(process.platform === 'win32')('shortens the home folder, and only it', () => {
  expect(worktreeFolder('/Users/a/code/app', '/Users/a')).toBe('~/code/app')
  expect(worktreeFolder('/Users/ab/code', '/Users/a')).toBe('/Users/ab/code')
  expect(worktreeFolder('/Users/a', '/Users/a')).toBe('/Users/a')
})

describe('first-class worktree discovery', () => {
  let root: string

  function git(args: string[], cwd: string) {
    execFileSync('git', args, {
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

  function initRepo(dir: string) {
    mkdirSync(dir, { recursive: true })
    git(['init', '-b', 'main'], dir)
    writeFileSync(join(dir, 'README.md'), '# demo\n')
    git(['add', 'README.md'], dir)
    git(['commit', '-m', 'init'], dir)
    return realpathSync(dir)
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'gui-worktrees-')))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  describe('path normalization', () => {
    test('normalizes forward slashes and Windows drive letter casing', () => {
      expect(normalizePathKey('C:\\Users\\Dev\\Repo\\')).toBe('c:/Users/Dev/Repo')
      expect(samePathKey('C:/Users/Dev/Repo', 'c:\\Users\\Dev\\Repo')).toBe(true)
      expect(samePathKey('/a/b', '/a/c')).toBe(false)
    })
  })

  describe('pure-filesystem worktree discovery', () => {
    test('non-git folder returns null state and its own canonical projectKey', async () => {
      const plain = join(root, 'plain')
      mkdirSync(plain)
      expect(await inspectWorktrees(plain)).toBeNull()
      expect(await projectKey(plain)).toBe(realpathSync(plain))
      expect(await branchStatus(plain)).toBeNull()
    })

    test('normal repo lists only main checkout with isLinked: false', async () => {
      const main = initRepo(join(root, 'repo'))
      const state = await inspectWorktrees(main)
      expect(state).not.toBeNull()
      expect(state?.isLinked).toBe(false)
      expect(state?.mainRoot).toBe(main)
      expect(state?.projectKey).toBe(main)
      expect(state?.worktrees).toHaveLength(1)
      expect(state?.worktrees[0]).toMatchObject({
        path: main,
        branch: 'main',
        isMain: true,
        active: true,
        missing: false,
        locked: false,
        dirty: null,
      })
      expect(await projectKey(main)).toBe(main)
      expect(await branchStatus(main)).toMatchObject({
        branch: 'main',
        isLinked: false,
        mainRoot: main,
      })
    })

    test('linked worktree (and subdirectory inside it) shares main projectKey', async () => {
      const main = initRepo(join(root, 'my-app'))
      const wt = join(root, 'my-app-feat')
      git(['worktree', 'add', '-b', 'feat/cards', wt], main)
      const wtReal = realpathSync(wt)
      const sub = join(wtReal, 'lib', 'web')
      mkdirSync(sub, { recursive: true })

      expect(await projectKey(wtReal)).toBe(main)
      expect(await projectKey(sub)).toBe(main)

      const state = await inspectWorktrees(wtReal)
      expect(state?.isLinked).toBe(true)
      expect(state?.mainRoot).toBe(main)
      expect(state?.projectKey).toBe(main)
      expect(state?.worktrees).toHaveLength(2)
      expect(state?.worktrees.find((w) => w.isMain)?.path).toBe(main)
      const linked = state?.worktrees.find((w) => !w.isMain)
      expect(linked).toMatchObject({
        path: wtReal,
        branch: 'feat/cards',
        active: true,
        missing: false,
        locked: false,
      })

      const branch = await branchStatus(wtReal)
      expect(branch).toMatchObject({
        branch: 'feat/cards',
        isLinked: true,
        mainRoot: main,
      })
    })

    test('handles detached HEAD, locked worktree with/without reason, and missing/stale worktree', async () => {
      const main = initRepo(join(root, 'repo'))
      const detachedWt = join(root, 'wt-detached')
      const lockedWt = join(root, 'wt-locked')
      const missingWt = join(root, 'wt-missing')
      git(['worktree', 'add', '--detach', detachedWt], main)
      git(['worktree', 'add', '-b', 'locked-branch', lockedWt], main)
      git(['worktree', 'lock', '--reason', 'on USB drive', lockedWt], main)
      git(['worktree', 'add', '-b', 'gone-branch', missingWt], main)
      rmSync(missingWt, { recursive: true, force: true })

      const state = await inspectWorktrees(main)
      const byBranch = (b: string | null) => state?.worktrees.find((w) => w.branch === b)

      const detached = byBranch(null)
      expect(detached?.head).toMatch(/^[0-9a-f]{7,12}$/)

      const locked = byBranch('locked-branch')
      expect(locked?.locked).toBe(true)
      expect(locked?.lockReason).toBe('on USB drive')

      const missing = byBranch('gone-branch')
      expect(missing?.missing).toBe(true)
    })

    test('handles relative gitdir in .git file and Git 2.48+ relative worktree gitdir', async () => {
      const main = initRepo(join(root, 'repo'))
      const wt = join(root, 'wt-rel')
      mkdirSync(wt, { recursive: true })
      const entryDir = join(main, '.git', 'worktrees', 'wt-rel')
      mkdirSync(entryDir, { recursive: true })
      writeFileSync(join(wt, '.git'), 'gitdir: ../repo/.git/worktrees/wt-rel\n')
      writeFileSync(join(entryDir, 'commondir'), '../..\n')
      writeFileSync(join(entryDir, 'gitdir'), '../../../../wt-rel/.git\n')
      writeFileSync(join(entryDir, 'HEAD'), 'ref: refs/heads/rel-branch\n')

      const wtReal = realpathSync(wt)
      const state = await inspectWorktrees(wtReal)
      expect(state?.isLinked).toBe(true)
      expect(state?.mainRoot).toBe(main)
      expect(state?.projectKey).toBe(main)
      expect(state?.worktrees.find((w) => w.branch === 'rel-branch')?.path).toBe(wtReal)
    })

    test('does not misclassify a submodule as a linked worktree', async () => {
      const superRepo = initRepo(join(root, 'super'))
      const modGitDir = join(superRepo, '.git', 'modules', 'sub')
      const subDir = join(superRepo, 'sub')
      mkdirSync(modGitDir, { recursive: true })
      mkdirSync(subDir, { recursive: true })
      writeFileSync(join(modGitDir, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(subDir, '.git'), 'gitdir: ../.git/modules/sub\n')

      expect(await projectKey(subDir)).toBe(realpathSync(subDir))
      const state = await inspectWorktrees(subDir)
      expect(state?.isLinked).toBe(false)
      expect(state?.projectKey).toBe(realpathSync(subDir))
    })

    test('bare repository worktree uses its own root as projectKey and omits main checkout', async () => {
      const bare = join(root, 'bare.git')
      mkdirSync(bare, { recursive: true })
      git(['init', '--bare', '-b', 'main'], bare)
      const seed = initRepo(join(root, 'seed'))
      git(['remote', 'add', 'origin', bare], seed)
      git(['push', 'origin', 'main'], seed)
      const wt = join(root, 'bare-wt')
      git(['worktree', 'add', wt, 'main'], bare)
      const wtReal = realpathSync(wt)

      const state = await inspectWorktrees(wtReal)
      expect(state?.isLinked).toBe(true)
      expect(state?.mainRoot).toBeNull()
      expect(state?.projectKey).toBe(wtReal)
      expect(state?.worktrees.some((w) => w.isMain)).toBe(false)
      expect(state?.worktrees.find((w) => w.path === wtReal)?.active).toBe(true)
    })

    test('resolves symlinked worktree path canonically', async () => {
      const main = initRepo(join(root, 'repo'))
      const link = join(root, 'repo-link')
      symlinkSync(main, link)
      expect(await projectKey(link)).toBe(main)
      expect((await inspectWorktrees(link))?.projectKey).toBe(main)
    })

    test('detectProject uses basename(mainRoot) for non-JS repos without package.json', async () => {
      const main = initRepo(join(root, 'phoenix-app'))
      const wt = join(root, 'wt-feat-slug')
      git(['worktree', 'add', '-b', 'feat', wt], main)
      const detected = await detectProject(realpathSync(wt), null, 'npm', main)
      expect(detected.project.name).toBe(basename(main))
    })
  })

  test('rejects unidirectional spoofed .git pointer and .git symlink', async () => {
    const trusted = initRepo(join(root, 'trusted'))
    const realWt = join(root, 'trusted-wt')
    git(['worktree', 'add', '-b', 'feat-real', realWt], trusted)

    // Untrusted dir with a one-line .git file pointing at trusted's worktree metadata.
    const spoofed = join(root, 'spoofed')
    mkdirSync(spoofed, { recursive: true })
    writeFileSync(
      join(spoofed, '.git'),
      `gitdir: ${join(trusted, '.git', 'worktrees', 'trusted-wt')}\n`,
    )
    const spoofedReal = realpathSync(spoofed)
    expect(await projectKey(spoofedReal)).toBe(spoofedReal)
    expect((await inspectWorktrees(spoofedReal))?.isLinked).toBe(false)

    // Untrusted dir with a .git symlink pointing at trusted/.git.
    const symlinked = join(root, 'symlinked-dot-git')
    mkdirSync(symlinked, { recursive: true })
    symlinkSync(join(trusted, '.git'), join(symlinked, '.git'))
    expect(await inspectWorktrees(symlinked)).toBeNull()
    expect(await projectKey(symlinked)).toBe(realpathSync(symlinked))
  })

  test('disambiguates linked worktree named main and handles symlinked worktree directory', async () => {
    const main = initRepo(join(root, 'app'))
    git(['checkout', '-b', 'develop'], main)
    const linkedMain = join(root, 'main')
    git(['worktree', 'add', linkedMain, 'main'], main)
    const linkedLink = join(root, 'main-link')
    symlinkSync(linkedMain, linkedLink)

    const state = await inspectWorktrees(main)
    const ids = state?.worktrees.map((w) => w.id) ?? []
    expect(new Set(ids).size).toBe(ids.length)
    expect((await inspectWorktrees(linkedLink))?.projectKey).toBe(main)
  })
})
