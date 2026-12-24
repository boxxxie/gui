import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { parseLaunchArgs } from '../src/main/launch-args'

const isDir = (dirs: string[]) => {
  const set = new Set(dirs.map((d) => resolve(d)))
  return (path: string) => set.has(resolve(path))
}

describe('parseLaunchArgs', () => {
  test('parses --gui-url and --gui-log-file in both = and separate-arg forms', () => {
    const cwd = '/work/app'
    expect(
      parseLaunchArgs(
        ['gui', '--gui-url=http://127.0.0.1:4006/funds', '--gui-log-file=log/dev.log', '/work/app'],
        cwd,
        { allowPositionalFolder: true, isDirectory: isDir(['/work/app']) },
      ),
    ).toEqual({
      folder: resolve('/work/app'),
      attach: { url: 'http://127.0.0.1:4006/funds', logFile: resolve(cwd, 'log/dev.log') },
      error: null,
    })

    expect(
      parseLaunchArgs(
        ['gui', '--gui-url', 'http://localhost:4006', '--gui-log-file', '/tmp/phx.log', '.'],
        cwd,
        { allowPositionalFolder: true, isDirectory: isDir(['/work/app']) },
      ),
    ).toEqual({
      folder: resolve('/work/app'),
      attach: { url: 'http://localhost:4006', logFile: '/tmp/phx.log' },
      error: null,
    })
  })

  test('supports -- separator and ignores Chromium --log-file', () => {
    const cwd = '/work'
    expect(
      parseLaunchArgs(
        [
          'gui',
          '--log-file=/tmp/chrome.log',
          '--log-file',
          '/work/app',
          '--gui-url=http://127.0.0.1:4006',
          '--',
          '/work/real',
        ],
        cwd,
        { allowPositionalFolder: true, isDirectory: isDir(['/work/app', '/work/real']) },
      ),
    ).toEqual({
      folder: resolve('/work/real'),
      attach: { url: 'http://127.0.0.1:4006', logFile: null },
      error: null,
    })
  })

  test('never treats --gui-url or --gui-log-file values as positional folders', () => {
    const cwd = '/work'
    expect(
      parseLaunchArgs(['gui', '--gui-url', '/work/looks-like-dir'], cwd, {
        allowPositionalFolder: true,
        isDirectory: isDir(['/work/looks-like-dir']),
      }),
    ).toEqual({
      folder: null,
      attach: { url: '/work/looks-like-dir', logFile: null },
      error: null,
    })
  })

  test('respects allowPositionalFolder: false while still accepting --gui-url with folder', () => {
    const cwd = '/work'
    expect(
      parseLaunchArgs(['electron', '.'], cwd, {
        allowPositionalFolder: false,
        isDirectory: isDir(['/work']),
      }),
    ).toEqual({ folder: null, attach: null, error: null })

    expect(
      parseLaunchArgs(['electron', '--gui-url=http://127.0.0.1:4006', '/work/app'], cwd, {
        allowPositionalFolder: false,
        isDirectory: isDir(['/work/app']),
      }),
    ).toEqual({
      folder: resolve('/work/app'),
      attach: { url: 'http://127.0.0.1:4006', logFile: null },
      error: null,
    })
  })

  test('reports missing flag values and --gui-log-file without --gui-url', () => {
    const opts = { allowPositionalFolder: true, isDirectory: isDir(['/work']) }
    expect(parseLaunchArgs(['gui', '--gui-url'], '/work', opts).error).toContain('--gui-url')
    expect(parseLaunchArgs(['gui', '--gui-log-file'], '/work', opts).error).toContain(
      '--gui-log-file',
    )
    expect(parseLaunchArgs(['gui', '--gui-log-file=/tmp/a.log'], '/work', opts).error).toContain(
      '--gui-url',
    )
  })
})
