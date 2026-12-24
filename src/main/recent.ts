import { readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { app } from 'electron'
import type { RecentProject } from '../shared/types'
import { writeFileAtomic } from './atomic-file'
import { lastMessage } from './history'
import { canonical } from './root-store'
import { resolveGitLayout } from './worktrees'

const MAX_RECENT = 12
const file = () => join(app.getPath('userData'), 'recent-projects.json')
let pendingWrite: Promise<unknown> = Promise.resolve()

function updateRecent(
  update: (recent: RecentProject[]) => RecentProject[] | Promise<RecentProject[]>,
) {
  const task = pendingWrite.then(async () => {
    const next = await update(await loadRecent())
    await writeFileAtomic(file(), JSON.stringify(next, null, 2))
    return next
  })
  pendingWrite = task.catch(() => undefined)
  return task
}

/** A saved entry with what the rest of Gui reads; a damaged or hand-edited file can hold anything. */
function isRecent(entry: unknown): entry is RecentProject {
  if (typeof entry !== 'object' || entry === null) return false
  const { root, name } = entry as Record<string, unknown>
  return typeof root === 'string' && root !== '' && typeof name === 'string'
}

/** Collapses legacy linked-worktree rows under their main checkout root, keeping newest `openedAt`. */
async function collapseRecent(entries: RecentProject[]): Promise<RecentProject[]> {
  const byKey = new Map<string, RecentProject>()
  for (const entry of entries) {
    const openedAt =
      typeof entry.openedAt === 'number' && Number.isFinite(entry.openedAt) ? entry.openedAt : 0
    const lastWorktree =
      typeof entry.lastWorktree === 'string' && entry.lastWorktree !== ''
        ? entry.lastWorktree
        : undefined
    const layout = await resolveGitLayout(entry.root)
    const isLinked = Boolean(layout?.isLinked && layout.mainRoot)
    const key = isLinked && layout?.mainRoot ? layout.mainRoot : await canonical(entry.root)
    const normalized: RecentProject =
      isLinked && layout?.mainRoot
        ? {
            ...entry,
            root: layout.mainRoot,
            name: entry.name || basename(layout.mainRoot),
            openedAt,
            lastWorktree: lastWorktree ?? entry.root,
          }
        : {
            ...entry,
            openedAt,
            ...(lastWorktree ? { lastWorktree } : {}),
          }
    const prev = byKey.get(key)
    if (!prev || normalized.openedAt > prev.openedAt) {
      byKey.set(key, normalized)
    }
  }
  return [...byKey.values()].sort((a, b) => b.openedAt - a.openedAt).slice(0, MAX_RECENT)
}

export async function loadRecent(): Promise<RecentProject[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file(), 'utf8'))
    const valid = Array.isArray(parsed) ? parsed.filter(isRecent) : []
    return await collapseRecent(valid)
  } catch {
    return []
  }
}

/** Resolves which checkout path to open or read chat history from for a recent entry. */
export async function recentOpenTarget(project: RecentProject): Promise<string> {
  if (project.lastWorktree) {
    const exists = await stat(project.lastWorktree).then(
      (info) => info.isDirectory(),
      () => false,
    )
    if (exists) return project.lastWorktree
  }
  return project.root
}

/** The last list `withChats` made: a new tab starts with it, then reads it again. */
let lastWithChats: RecentProject[] | null = null

export const recentSoFar = () => lastWithChats

/** The list with each project's last message, for the start screen's recent chats. */
export async function withChats(recent: RecentProject[]): Promise<RecentProject[]> {
  lastWithChats = await Promise.all(
    recent.slice(0, MAX_RECENT).map(async (project) => ({
      ...project,
      chat: await lastMessage(await recentOpenTarget(project)),
    })),
  )
  return lastWithChats
}

export async function clearRecent() {
  await updateRecent(() => [])
  lastWithChats = []
  app.clearRecentDocuments()
}

export async function removeRecent(root: string) {
  const next = await updateRecent((recent) => recent.filter((project) => project.root !== root))
  app.clearRecentDocuments()
  for (const project of next.toReversed()) app.addRecentDocument(project.root)
  return next
}

export async function addRecent(project: Omit<RecentProject, 'openedAt'>) {
  let savedRoot = project.root
  const next = await updateRecent(async (recent) => {
    const layout = await resolveGitLayout(project.root)
    const isLinked = Boolean(layout?.isLinked && layout.mainRoot)
    const root = isLinked && layout?.mainRoot ? layout.mainRoot : project.root
    savedRoot = root
    const name = project.name || (isLinked && layout?.mainRoot ? basename(layout.mainRoot) : '')
    const entry: RecentProject = {
      root,
      name,
      openedAt: Date.now(),
      ...(isLinked ? { lastWorktree: project.root } : {}),
    }
    return [entry, ...recent.filter((p) => p.root !== root)].slice(0, MAX_RECENT)
  })
  app.addRecentDocument(savedRoot)
  return next
}
