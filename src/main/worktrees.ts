import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { IS_WINDOWS } from '../shared/platform'
import type { WorktreeInfo, WorktreeState } from '../shared/types'
import { findGit } from './executables'
import { execFile } from './process'

/** A checkout's own git folder, and the `.git` it was found by. */
export interface GitDir {
  /** The checkout's `.git`: a folder, or in a linked worktree or a submodule a file */
  dotGit: string
  dir: string
}

/** The git folder of the checkout `root` is in; null outside a repository. Reads files only. */
export async function gitDirOf(root: string): Promise<GitDir | null> {
  for (let top = resolve(root); ; top = dirname(top)) {
    const dotGit = join(top, '.git')
    const info = await lstat(dotGit).catch(() => null)
    if (info) {
      if (!info.isFile()) return { dotGit, dir: dotGit }
      // `.git` is a file in a linked worktree or a submodule: it points at the real one.
      const pointer = /^gitdir: (.+)$/m.exec(await readFile(dotGit, 'utf8').catch(() => ''))
      return pointer?.[1] ? { dotGit, dir: resolve(top, pointer[1].trim()) } : null
    }
    if (dirname(top) === top) return null
  }
}

/*
 * The toolbar's worktree menu: the checkouts of the open project's repository, to open one in
 * a tab of its own. Only listed, never made, removed or switched (that's the agent's and the
 * terminal's). Git runs only for a project the user trusts: it reads the repo's own config.
 */

/** One `git worktree list` entry. */
export interface WorktreeEntry {
  path: string
  /** Null when no branch is checked out */
  branch: string | null
  head: string | null
}

/** A checkout the menu offers. */
export interface Worktree extends WorktreeEntry {
  /** The folder to open: the project's own place in that checkout, or else its top */
  target: string
  /** The checkout the open project is in */
  current: boolean
}

/** A git that takes longer than this has the menu say so instead. */
const GIT_TIMEOUT_MS = 5000

/** Neither fsmonitor nor a hook of the repo's runs. */
const BASE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']

/** Inherited variables that would point git at some other repo. */
const STRIPPED_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]

/**
 * `git worktree list --porcelain`, whose lines end in `end` (NUL with `-z`). The main checkout
 * comes first. A bare repository has no files to open, and a prunable worktree's folder is
 * gone: both are left out. A locked one is like any other.
 */
export function parseWorktrees(output: string, end = '\0'): WorktreeEntry[] {
  const found: WorktreeEntry[] = []
  for (const block of output.split(end + end)) {
    const fields = new Map<string, string>()
    for (const line of block.split(end)) {
      const space = line.indexOf(' ')
      if (space === -1) fields.set(line, '')
      else fields.set(line.slice(0, space), line.slice(space + 1))
    }
    const path = fields.get('worktree')
    if (!path || fields.has('bare') || fields.has('prunable')) continue
    found.push({
      path,
      branch: fields.get('branch')?.replace(/^refs\/heads\//, '') ?? null,
      head: fields.get('HEAD') ?? null,
    })
  }
  return found
}

/** `path` from `top`, or null when it isn't inside it. */
function within(top: string, path: string): string | null {
  const rel = relative(top, path)
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel
}

/** The checkout `root` is in: the innermost, as a worktree can be kept inside another. */
export function checkoutOf(root: string, tops: readonly string[]): string | null {
  const around = tops.filter((top) => within(top, root) !== null)
  return around.sort((a, b) => b.length - a.length)[0] ?? null
}

const isFolder = (path: string) =>
  stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  )

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  )

/** The project's place (`root`, in the checkout `from`) in the checkout `to`, or `to` itself. */
export async function placeIn(root: string, from: string | null, to: string): Promise<string> {
  const rel = from === null ? null : within(from, root)
  const same = rel ? join(to, rel) : to
  return (await isFolder(same)) ? same : to
}

/**
 * The checkouts of the repository `root` is in, read by git now, so ones made outside Gui are
 * there too. Rejects when git can't say: not there, too slow, or refusing the repo.
 */
export async function listWorktrees(root: string, env: NodeJS.ProcessEnv): Promise<Worktree[]> {
  const listed = await runList(root, env, ['-z']).then(
    (out) => parseWorktrees(out),
    async (error: { code?: unknown }) => {
      // `-z` is git 2.36's (129: usage). Before it, lines end in a newline.
      if (error.code !== 129) throw error
      return parseWorktrees((await runList(root, env, [])).replaceAll('\r', ''), '\n')
    },
  )
  const real = await Promise.all(
    listed.map(async (entry) => {
      const path = await realpath(entry.path).catch(() => null)
      // A folder that's gone, or a submodule's git folder, which git lists as its checkout.
      return path && (await exists(join(path, '.git'))) ? { ...entry, path } : null
    }),
  )
  const found = real.filter((entry) => entry !== null)
  const place = await realpath(root)
  const here = checkoutOf(
    place,
    found.map((entry) => entry.path),
  )
  return Promise.all(
    found.map(async (entry) => ({
      ...entry,
      target: await placeIn(place, here, entry.path),
      current: entry.path === here,
    })),
  )
}

async function runList(cwd: string, base: NodeJS.ProcessEnv, format: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  for (const key of Object.keys(env)) {
    if (STRIPPED_ENV.includes(IS_WINDOWS ? key.toUpperCase() : key)) delete env[key]
  }
  const git = await findGit(env)
  if (!git) throw new Error('git was not found on PATH')
  return new Promise((done, fail) => {
    execFile(
      git,
      [...BASE, 'worktree', 'list', '--porcelain', ...format],
      { cwd, env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: GIT_TIMEOUT_MS },
      (error, stdout) => (error ? fail(error) : done(stdout)),
    )
  })
}

/**
 * Whether the repository `root` is in has another checkout to go to, by its files alone, so the
 * toolbar can say so without running git each time the window is focused.
 */
export async function hasOtherWorktree(root: string): Promise<boolean> {
  const git = await gitDirOf(root)
  if (!git) return false
  const pointer = await readFile(join(git.dir, 'commondir'), 'utf8').catch(() => null)
  const common = pointer ? resolve(git.dir, pointer.trim()) : git.dir
  if (pointer && basename(common) === '.git') {
    // In a linked worktree: there's the main checkout, unless the repository is bare.
    const config = await readFile(join(common, 'config'), 'utf8').catch(() => '')
    if (!/^\s*bare\s*=\s*true\s*$/im.test(config)) return true
  }
  const own = await realpath(git.dotGit).catch(() => git.dotGit)
  for (const name of await readdir(join(common, 'worktrees')).catch(() => [])) {
    const dir = join(common, 'worktrees', name)
    const file = (await readFile(join(dir, 'gitdir'), 'utf8').catch(() => '')).trim()
    const dotGit = file && (await realpath(resolve(dir, file)).catch(() => null))
    if (dotGit && dotGit !== own) return true
  }
  return false
}

/** The longest name and folder shown in the menu, in characters: about what Linux's has room for. */
const MAX_NAME = 36
const MAX_FOLDER = 40

/** Cut in the middle: a branch and a folder are both told apart by how they start and end. */
function cutMiddle(text: string, max: number) {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  const start = Math.floor((max - 1) / 3)
  return `${chars.slice(0, start).join('')}…${chars.slice(start + 1 - max).join('')}`
}

/** What the menu calls a checkout: its branch, or its commit when it's on none. */
export const worktreeName = ({ branch, head }: WorktreeEntry) =>
  cutMiddle(branch ?? head?.slice(0, 7) ?? 'No branch', MAX_NAME)

/** Its folder, from `~` when it's in the user's home. */
export function worktreeFolder(path: string, home = homedir()) {
  const rel = IS_WINDOWS ? null : within(home, path)
  return cutMiddle(rel ? join('~', rel) : path, MAX_FOLDER)
}

/**
 * Pure-filesystem git worktree discovery.
 * NEVER spawns `git`: repositories can execute hooks or fsmonitor on any git invocation,
 * and Gui inspects worktrees as projects open before anything is trusted.
 */

export function normalizePathKey(path: string): string {
  const forward = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return forward.replace(/^([A-Z]):(?=\/|$)/, (_, drive: string) => `${drive.toLowerCase()}:`)
}

export function samePathKey(a: string, b: string): boolean {
  return normalizePathKey(a) === normalizePathKey(b)
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

async function readTrimmed(path: string): Promise<string | null> {
  try {
    const content = await readFile(path, 'utf8')
    return content.trim()
  } catch {
    return null
  }
}

function parseHead(content: string | null): { branch: string | null; head: string | null } {
  if (!content) return { branch: null, head: null }
  const ref = /^ref: refs\/heads\/(.+)$/.exec(content)
  if (ref?.[1]) return { branch: ref[1], head: null }
  if (/^[0-9a-f]{7,40}$/i.test(content)) return { branch: null, head: content.slice(0, 7) }
  return { branch: null, head: null }
}

async function parseLockFile(
  entryDir: string,
): Promise<{ locked: boolean; lockReason: string | null }> {
  const lockPath = join(entryDir, 'locked')
  const info = await lstat(lockPath).catch(() => null)
  if (!info) return { locked: false, lockReason: null }
  const reason = (await readTrimmed(lockPath)) || null
  return { locked: true, lockReason: reason }
}

async function isBareConfig(commonDir: string): Promise<boolean> {
  const config = await readTrimmed(join(commonDir, 'config'))
  if (!config) return false
  return /^\s*bare\s*=\s*(?:true|yes|on|1)\s*(?:[#;].*)?$/im.test(config)
}

export interface GitLayout {
  /** Top directory containing `.git` */
  top: string
  /** This checkout's gitdir (`.git`, `<commonDir>/worktrees/<id>`, or `.git/modules/<name>`) */
  gitDir: string
  /** Shared repository common dir (equal to `gitDir` for normal repos and submodules) */
  commonDir: string
  /** True only for a real linked worktree (under `<commonDir>/worktrees/<id>` with `commondir`) */
  isLinked: boolean
  /** True when `commonDir` is a bare repository */
  isBare: boolean
  /** Canonical main checkout root for non-bare repos; null for bare repos or submodules */
  mainRoot: string | null
  /** Shared project identity key across linked worktrees */
  projectKey: string
  /** Checked-out branch and optional short SHA for `top` */
  branch: string | null
  head: string | null
}

/** Resolves `.git` layout walking upward from `root`, reading files only. */
export async function resolveGitLayout(root: string): Promise<GitLayout | null> {
  const start = await canonicalPath(resolve(root))
  for (let dir = start; ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git')
    const info = await lstat(dotGit).catch(() => null)
    if (info) {
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) return null
      return readGitLayout(dir, dotGit, info.isFile())
    }
    if (dirname(dir) === dir) return null
  }
}

async function readGitLayout(
  top: string,
  dotGit: string,
  dotGitIsFile: boolean,
): Promise<GitLayout | null> {
  const topCanonical = await canonicalPath(top)
  let gitDir = dotGit
  if (dotGitIsFile) {
    const content = await readTrimmed(dotGit)
    const pointer = content ? /^gitdir: (.+)$/m.exec(content) : null
    if (!pointer?.[1]) return null
    const rawTarget = pointer[1].trim()
    gitDir = isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(topCanonical, rawTarget)
  }
  const gitDirCanonical = await canonicalPath(gitDir)

  // A linked worktree has a `commondir` file inside `<commonDir>/worktrees/<id>/` and a
  // bidirectional `<gitDir>/gitdir` back-pointer referencing `<top>/.git`.
  // A submodule lives under `<super>/.git/modules/<name>` and has no `commondir`.
  let commonDirCanonical = gitDirCanonical
  let isLinked = false
  if (dotGitIsFile) {
    const rawCommon = await readTrimmed(join(gitDirCanonical, 'commondir'))
    if (rawCommon) {
      const resolvedCommon = isAbsolute(rawCommon)
        ? resolve(rawCommon)
        : resolve(gitDirCanonical, rawCommon)
      commonDirCanonical = await canonicalPath(resolvedCommon)
      const parentName = basename(dirname(gitDirCanonical))
      if (
        parentName === 'worktrees' &&
        samePathKey(dirname(dirname(gitDirCanonical)), commonDirCanonical)
      ) {
        const rawBack = await readTrimmed(join(gitDirCanonical, 'gitdir'))
        if (rawBack) {
          const backDotGit = isAbsolute(rawBack)
            ? resolve(rawBack)
            : resolve(gitDirCanonical, rawBack)
          const backTop = await canonicalPath(dirname(backDotGit))
          if (basename(backDotGit) === '.git' && samePathKey(backTop, topCanonical)) {
            isLinked = true
          }
        }
      }
    }
  }

  const head = parseHead(await readTrimmed(join(gitDirCanonical, 'HEAD')))
  const isBare = isLinked
    ? (await isBareConfig(commonDirCanonical)) || basename(commonDirCanonical) !== '.git'
    : false
  const isSubmodule = dotGitIsFile && !isLinked
  const mainRoot = isBare
    ? null
    : isSubmodule
      ? topCanonical
      : isLinked
        ? await canonicalPath(dirname(commonDirCanonical))
        : topCanonical
  const key = mainRoot ?? topCanonical

  return {
    top: topCanonical,
    gitDir: gitDirCanonical,
    commonDir: commonDirCanonical,
    isLinked,
    isBare,
    mainRoot,
    projectKey: key,
    branch: head.branch,
    head: head.head,
  }
}

/** Resolves the shared project key for `root` (canonical mainRoot for linked worktrees, else canonical root). */
export async function projectKey(root: string): Promise<string> {
  const layout = await resolveGitLayout(root)
  if (layout) return layout.projectKey
  return canonicalPath(root)
}

/** Discovers all worktrees in the repository containing `root`; null outside a git repo. */
export async function inspectWorktrees(root: string): Promise<WorktreeState | null> {
  const layout = await resolveGitLayout(root)
  if (!layout) return null

  const activePath = layout.top
  const worktrees: WorktreeInfo[] = []

  // Main checkout entry (omitted for bare repositories; for submodules, the submodule itself).
  if (layout.mainRoot) {
    const mainHead = parseHead(
      await readTrimmed(join(layout.isLinked ? layout.commonDir : layout.gitDir, 'HEAD')),
    )
    const exists = await stat(layout.mainRoot).then(
      (i) => i.isDirectory(),
      () => false,
    )
    worktrees.push({
      id: 'main',
      path: layout.mainRoot,
      name: basename(layout.mainRoot),
      branch: mainHead.branch,
      head: mainHead.head,
      isMain: true,
      locked: false,
      lockReason: null,
      missing: !exists,
      active: samePathKey(layout.mainRoot, activePath),
      dirty: null,
    })
  }

  // Linked worktree entries under `<commonDir>/worktrees/<id>`.
  const worktreesDir = join(layout.commonDir, 'worktrees')
  const entries = await readdir(worktreesDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const entryDir = join(worktreesDir, entry.name)
    const rawGitdir = await readTrimmed(join(entryDir, 'gitdir'))
    if (!rawGitdir) continue
    // Git 2.48+ `worktree.useRelativePaths = true` writes a relative `gitdir` pointer.
    const dotGitFile = isAbsolute(rawGitdir) ? resolve(rawGitdir) : resolve(entryDir, rawGitdir)
    const rawWtPath = dirname(dotGitFile)
    const exists = await stat(rawWtPath).then(
      (i) => i.isDirectory(),
      () => false,
    )
    const wtPath = exists ? await canonicalPath(rawWtPath) : rawWtPath
    const head = parseHead(await readTrimmed(join(entryDir, 'HEAD')))
    const lock = await parseLockFile(entryDir)
    worktrees.push({
      id: entry.name === 'main' ? 'linked:main' : entry.name,
      path: wtPath,
      name: basename(wtPath),
      branch: head.branch,
      head: head.head,
      isMain: false,
      locked: lock.locked,
      lockReason: lock.lockReason,
      missing: !exists,
      active: samePathKey(wtPath, activePath),
      dirty: null,
    })
  }

  return {
    projectKey: layout.projectKey,
    mainRoot: layout.mainRoot,
    isLinked: layout.isLinked,
    worktrees,
  }
}
