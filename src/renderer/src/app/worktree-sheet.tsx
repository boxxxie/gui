import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import type { WorktreeInfo, WorktreeState } from '../../../shared/types'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { Dialog } from '../lib/dialog'
import { readableError } from '../lib/errors'
import { Field, InlineError, Input } from '../lib/field'
import { Check, ExternalLink, GitBranch, Lock, Plus, Search, Trash2 } from '../lib/icons'
import { motionMs, usePresence } from '../lib/motion'
import { PathText } from '../lib/path-text'
import { Button, IconButton } from '../lib/ui'
import { filterWorktrees, removeDisabledReason, worktreeLabel } from './worktree-helpers'

export function WorktreeSheet({
  open,
  worktrees,
  home,
}: {
  open: boolean
  worktrees: WorktreeState | null
  home: string
}) {
  const shown = usePresence(open, motionMs('--motion-pop'))
  if (!shown || !worktrees) return null
  return <Sheet open={open} worktrees={worktrees} home={home} />
}

function Sheet({
  open,
  worktrees,
  home,
}: {
  open: boolean
  worktrees: WorktreeState
  home: string
}) {
  const [creating, setCreating] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [dirtyMap, setDirtyMap] = useState<Record<string, boolean | null>>({})
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const close = () => gui.setWorktreeSheetOpen(false)

  const filtered = filterWorktrees(worktrees.worktrees, query)
  const hasStale = worktrees.worktrees.some((wt) => wt.missing)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void gui
      .worktreeDirty()
      .then((map) => {
        if (!cancelled) setDirtyMap(map)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [open])

  useEffect(() => {
    if (!creating) {
      const frame = requestAnimationFrame(() => searchRef.current?.focus())
      return () => cancelAnimationFrame(frame)
    }
    return undefined
  }, [creating])

  useEffect(() => {
    setSelectedIndex((prev) => Math.min(prev, Math.max(0, filtered.length - 1)))
  }, [filtered.length])

  const switchTo = (wt: WorktreeInfo, newTab: boolean) => {
    if (wt.missing) return
    gui.switchWorktree(wt.path, newTab)
  }

  const remove = async (targetPath: string) => {
    setBusy(true)
    setError(null)
    try {
      await gui.removeWorktree(targetPath)
      setConfirmRemove(null)
    } catch (err) {
      setError(readableError(err))
    } finally {
      setBusy(false)
    }
  }

  const prune = async () => {
    setBusy(true)
    setError(null)
    try {
      await gui.pruneWorktrees()
    } catch (err) {
      setError(readableError(err))
    } finally {
      setBusy(false)
    }
  }

  if (creating) {
    return <CreateWorktreeView open={open} onBack={() => setCreating(false)} onClose={close} />
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      heading="Worktrees"
      footer={
        <>
          {hasStale && (
            <Button variant="ghost" disabled={busy} onClick={() => void prune()}>
              Prune stale
            </Button>
          )}
          <Button variant="ghost" onClick={close}>
            Close
          </Button>
          <Button variant="primary" icon={Plus} onClick={() => setCreating(true)}>
            New worktree…
          </Button>
        </>
      }
    >
      <search className="flex flex-col gap-2">
        <Input
          ref={searchRef}
          aria-label="Filter worktrees"
          placeholder="Filter worktrees…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setSelectedIndex((i) => Math.min(i + 1, Math.max(0, filtered.length - 1)))
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setSelectedIndex((i) => Math.max(i - 1, 0))
            } else if (event.key === 'Enter' && filtered[selectedIndex]) {
              event.preventDefault()
              switchTo(filtered[selectedIndex], event.shiftKey || event.metaKey || event.ctrlKey)
            }
          }}
          leading={<Search className="ml-2 size-3.5 text-subtle" aria-hidden="true" />}
        />
        {error && <InlineError>{error}</InlineError>}
        <div className="flex max-h-80 flex-col divide-y divide-line overflow-y-auto rounded-md border-hairline border-line">
          {filtered.length === 0 ? (
            <p className="px-3 py-4 text-center text-small text-subtle">No matching worktrees.</p>
          ) : (
            filtered.map((wt, index) => {
              const label = worktreeLabel(wt)
              const disabledReason = removeDisabledReason(wt)
              const dirty = dirtyMap[wt.path] ?? wt.dirty
              const confirming = confirmRemove === wt.path
              return (
                <div
                  key={wt.path}
                  className={cn(
                    'flex items-center gap-2 px-3 py-2 text-left transition-colors',
                    index === selectedIndex && 'bg-hover',
                  )}
                >
                  <button
                    type="button"
                    disabled={wt.missing}
                    onClick={(event) =>
                      switchTo(wt, event.shiftKey || event.metaKey || event.ctrlKey)
                    }
                    className="flex min-w-0 flex-1 flex-col gap-0.5 text-left outline-none disabled:opacity-50"
                  >
                    <span className="flex items-center gap-1.5">
                      <GitBranch className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />
                      <span className="truncate font-medium text-small text-fg">{label}</span>
                      {wt.active && (
                        <Check className="size-3.5 shrink-0 text-accent" aria-label="Active" />
                      )}
                      {wt.isMain && (
                        <span className="rounded bg-surface-raised px-1.5 py-0.5 text-caption text-subtle">
                          Main
                        </span>
                      )}
                      {wt.locked && (
                        <span
                          className="inline-flex items-center gap-0.5 rounded bg-surface-raised px-1.5 py-0.5 text-caption text-subtle"
                          title={wt.lockReason ?? 'Locked'}
                        >
                          <Lock className="size-3" aria-hidden="true" />
                          Locked
                        </span>
                      )}
                      {wt.missing && (
                        <span className="rounded bg-danger/10 px-1.5 py-0.5 text-caption text-danger">
                          Stale
                        </span>
                      )}
                      {!wt.missing && dirty !== null && (
                        <span
                          className={cn(
                            'rounded px-1.5 py-0.5 text-caption',
                            dirty ? 'bg-amber-500/15 text-amber-500' : 'text-subtle',
                          )}
                        >
                          {dirty ? 'Dirty' : 'Clean'}
                        </span>
                      )}
                    </span>
                    <PathText
                      path={wt.path}
                      home={home}
                      className="truncate text-caption text-subtle"
                    />
                  </button>
                  {confirming ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => setConfirmRemove(null)}
                      >
                        Cancel
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        loading={busy}
                        onClick={() => void remove(wt.path)}
                      >
                        Remove
                      </Button>
                    </div>
                  ) : (
                    <div className="flex shrink-0 items-center gap-1">
                      {!wt.missing && (
                        <IconButton
                          size="xs"
                          label="Open in new tab"
                          icon={ExternalLink}
                          onClick={() => switchTo(wt, true)}
                        />
                      )}
                      <IconButton
                        size="xs"
                        label={disabledReason ?? `Remove ${wt.name}`}
                        icon={Trash2}
                        disabled={Boolean(disabledReason) || busy}
                        onClick={() => setConfirmRemove(wt.path)}
                      />
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </search>
    </Dialog>
  )
}

function CreateWorktreeView({
  open,
  onBack,
  onClose,
}: {
  open: boolean
  onBack: () => void
  onClose: () => void
}) {
  const id = useId()
  const branchRef = useRef<HTMLInputElement>(null)
  const [existingBranch, setExistingBranch] = useState(false)
  const [branch, setBranch] = useState('')
  const [baseRef, setBaseRef] = useState('')
  const [path, setPath] = useState('')
  const [pathEdited, setPathEdited] = useState(false)
  const [openInNewTab, setOpenInNewTab] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const frame = requestAnimationFrame(() => branchRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [])

  useEffect(() => {
    if (pathEdited) return
    if (!branch.trim()) {
      setPath('')
      return
    }
    let cancelled = false
    void gui
      .worktreeDefaultPath(branch.trim())
      .then((suggested) => {
        if (!cancelled) setPath(suggested)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [branch, pathEdited])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!branch.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      await gui.createWorktree({
        branch: branch.trim(),
        existingBranch,
        baseRef: !existingBranch && baseRef.trim() ? baseRef.trim() : null,
        path: pathEdited ? path.trim() || null : null,
        openInNewTab,
      })
    } catch (err) {
      setError(readableError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      heading="New worktree"
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onBack}>
            Back
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={`${id}-form`}
            loading={busy}
            disabled={!branch.trim()}
          >
            Create
          </Button>
        </>
      }
    >
      <form id={`${id}-form`} onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
        <div className="flex gap-1" role="tablist" aria-label="Branch mode">
          <Button
            type="button"
            size="sm"
            role="tab"
            aria-selected={!existingBranch}
            variant={!existingBranch ? 'secondary' : 'ghost'}
            onClick={() => setExistingBranch(false)}
          >
            New branch
          </Button>
          <Button
            type="button"
            size="sm"
            role="tab"
            aria-selected={existingBranch}
            variant={existingBranch ? 'secondary' : 'ghost'}
            onClick={() => setExistingBranch(true)}
          >
            Existing branch
          </Button>
        </div>
        <Field label="Branch" htmlFor={`${id}-branch`}>
          <Input
            ref={branchRef}
            id={`${id}-branch`}
            mono
            spellCheck={false}
            placeholder="feat/my-change"
            value={branch}
            onChange={(event) => setBranch(event.target.value)}
          />
        </Field>
        {!existingBranch && (
          <Field label="Base ref" htmlFor={`${id}-base`} hint="Optional. Defaults to HEAD.">
            <Input
              id={`${id}-base`}
              mono
              spellCheck={false}
              placeholder="main"
              value={baseRef}
              onChange={(event) => setBaseRef(event.target.value)}
            />
          </Field>
        )}
        <Field label="Folder" htmlFor={`${id}-path`}>
          <Input
            id={`${id}-path`}
            mono
            spellCheck={false}
            value={path}
            onChange={(event) => {
              setPathEdited(true)
              setPath(event.target.value)
            }}
          />
        </Field>
        <label className="flex items-center gap-2 text-small text-fg">
          <input
            type="checkbox"
            checked={openInNewTab}
            onChange={(event) => setOpenInNewTab(event.target.checked)}
          />
          Open in new tab
        </label>
        {error && <InlineError>{error}</InlineError>}
      </form>
    </Dialog>
  )
}
