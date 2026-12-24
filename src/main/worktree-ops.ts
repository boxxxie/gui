import { existsSync } from 'node:fs'
import { lstat, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { IS_WINDOWS } from '../shared/platform'
import { findGit } from './executables'
import { execFile } from './process'
import { getShellEnv } from './shell-env'
import { isTrusted } from './trust'
import { inspectWorktrees, projectKey, samePathKey } from './worktrees'

const GIT_TIMEOUT_MS = 15_000
const STATUS_TIMEOUT_MS = 5_000
const MAX_CONCURRENT_STATUS = 4

const OVERRIDE_GIT_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const

function sanitizedEnv(base: NodeJS.ProcessEnv, optionalLocks = false): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    const name = IS_WINDOWS ? key.toUpperCase() : key
    if (OVERRIDE_GIT_ENV.includes(name as (typeof OVERRIDE_GIT_ENV)[number])) continue
    env[key] = value
  }
  env.GIT_TERMINAL_PROMPT = '0'
  if (optionalLocks) env.GIT_OPTIONAL_LOCKS = '0'
  return env
}

async function runGit(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; optionalLocks?: boolean } = {},
): Promise<{ stdout: string; stderr: string }> {
  const shellEnv = await getShellEnv()
  const git = await findGit(shellEnv)
  if (!git) throw new Error('Git isn’t installed or couldn’t be found on this computer.')
  return new Promise((resolvePromise, reject) => {
    execFile(
      git,
      ['-c', 'core.fsmonitor=false', ...args],
      {
        cwd,
        env: sanitizedEnv(shellEnv, options.optionalLocks),
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || stdout || error.message).trim()
          reject(new Error(detail || `Git exited with an error (${args[0] ?? 'command'}).`))
          return
        }
        resolvePromise({ stdout: String(stdout), stderr: String(stderr) })
      },
    )
  })
}

async function requireTrusted(root: string): Promise<string> {
  if (!(await isTrusted(root))) {
    throw new Error('Trust this project before running git worktree actions.')
  }
  return projectKey(root)
}

/** Converts a branch name into a filesystem-safe lowercase slug. */
export function branchSlug(branch: string): string {
  const slug = branch
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  return !slug || slug === '.' || slug === '..' ? 'worktree' : slug
}

/**
 * Computes a safe default destination path for a new worktree:
 * - `<mainRoot>/.worktrees/<slug>` ONLY if `<mainRoot>/.worktrees` already exists.
 * - Otherwise `<dirname(mainRoot)>/<repoName>-worktrees/<slug>` so Gui never pollutes
 *   the main checkout or its shadow checkpoints.
 */
export async function defaultWorktreePath(root: string, branch: string): Promise<string> {
  const state = await inspectWorktrees(root)
  const base = state?.mainRoot ?? resolve(root)
  const slug = branchSlug(branch)
  const dotWorktrees = join(base, '.worktrees')
  const hasDotWorktrees = await stat(dotWorktrees).then(
    (info) => info.isDirectory(),
    () => false,
  )
  if (hasDotWorktrees) return join(dotWorktrees, slug)
  return join(dirname(base), `${basename(base)}-worktrees`, slug)
}

export interface CreateWorktreeInput {
  branch: string
  existingBranch: boolean
  baseRef?: string | null
  path?: string | null
}

/** Creates a git worktree for a trusted project (note: runs repo `post-checkout` hooks). */
export async function createWorktree(root: string, input: CreateWorktreeInput): Promise<string> {
  await requireTrusted(root)
  const branch = input.branch.trim()
  if (!branch) throw new Error('Enter a branch name.')
  if (branch.startsWith('-') || /[\0\r\n]/.test(branch)) {
    throw new Error(`“${branch}” isn’t a valid branch name.`)
  }

  // Validate branch name strictly before creating anything on disk.
  try {
    await runGit(root, ['check-ref-format', '--branch', branch])
  } catch {
    throw new Error(`“${branch}” isn’t a valid branch name.`)
  }

  const baseRef = input.baseRef?.trim() || null
  if (baseRef) {
    if (baseRef.startsWith('-') || /[\0\r\n]/.test(baseRef)) {
      throw new Error(`“${baseRef}” isn’t a valid base ref.`)
    }
    try {
      await runGit(root, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`])
    } catch {
      throw new Error(`“${baseRef}” isn’t a valid base ref.`)
    }
  }

  const state = await inspectWorktrees(root)
  const rawPath = input.path?.trim()
  const expandedPath = rawPath?.startsWith('~/') ? join(homedir(), rawPath.slice(2)) : rawPath
  const dest = expandedPath
    ? resolve(state?.mainRoot ?? root, expandedPath)
    : await defaultWorktreePath(root, branch)
  const destExists = await lstat(dest).then(
    () => true,
    () => false,
  )
  if (destExists) {
    throw new Error(`${dest} already exists. Choose a different folder.`)
  }

  const args = input.existingBranch
    ? ['worktree', 'add', '--', dest, branch]
    : ['worktree', 'add', '-b', branch, '--', dest, ...(baseRef ? [baseRef] : [])]
  await runGit(root, args)
  return dest
}

/** Removes a clean, non-main, unlocked git worktree (never passes `--force`). */
export async function removeWorktree(root: string, targetPath: string): Promise<void> {
  await requireTrusted(root)
  const state = await inspectWorktrees(root)
  if (!state) throw new Error('This folder isn’t inside a git repository.')
  const resolvedTarget = await realpath(targetPath).catch(() => resolve(targetPath))
  const entry = state.worktrees.find((w) => samePathKey(w.path, resolvedTarget))
  if (!entry) throw new Error('That folder isn’t a linked worktree of this repository.')
  if (entry.isMain || (state.mainRoot && samePathKey(entry.path, state.mainRoot))) {
    throw new Error('The main checkout can’t be removed.')
  }
  if (entry.active) {
    throw new Error('Switch away from this worktree before removing it.')
  }
  if (entry.locked) {
    throw new Error(
      entry.lockReason
        ? `This worktree is locked (${entry.lockReason}).`
        : 'This worktree is locked.',
    )
  }
  await runGit(root, ['worktree', 'remove', '--', entry.path])
}

/** Prunes stale/missing git worktree administrative entries. */
export async function pruneWorktrees(root: string): Promise<void> {
  await requireTrusted(root)
  await runGit(root, ['worktree', 'prune'])
}

/**
 * Checks dirty/clean status for each given worktree path on a trusted project using
 * `GIT_OPTIONAL_LOCKS=0` so it never contends on `index.lock` with Terminal or agents.
 */
export async function worktreeDirtyStatuses(
  root: string,
  paths: readonly string[],
): Promise<Record<string, boolean | null>> {
  const result: Record<string, boolean | null> = {}
  if (!(await isTrusted(root))) {
    for (const p of paths) result[p] = null
    return result
  }
  let index = 0
  const worker = async () => {
    while (index < paths.length) {
      const target = paths[index++]
      if (!target || !existsSync(target)) {
        if (target) result[target] = null
        continue
      }
      try {
        const { stdout } = await runGit(target, ['status', '--porcelain=v1'], {
          timeoutMs: STATUS_TIMEOUT_MS,
          optionalLocks: true,
        })
        result[target] = stdout.trim().length > 0
      } catch {
        result[target] = null
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(MAX_CONCURRENT_STATUS, paths.length) }, () => worker()),
  )
  return result
}
