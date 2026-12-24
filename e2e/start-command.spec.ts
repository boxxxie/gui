import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { waitFor } from './helpers/env'
import { expect, test } from './helpers/test'

// A start that fails says so and offers the agent the job. When Gui runs the wrong thing, the
// user can tell it what starts the app instead, and it's remembered for the project.
test('a failed start offers the agent, and a start command set in Gui starts the app', async ({
  launch,
}) => {
  const session = await launch({ fixture: 'vite', open: 'recent' })
  const { root, userData } = session.fixture
  // The script Gui finds now crashes; the real server is there under another name.
  const file = join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  pkg.scripts = { dev: 'echo "Error: Cannot find module ./missing" && exit 1', 'dev:real': 'vite' }
  writeFileSync(file, JSON.stringify(pkg, null, 2))

  await session.chrome.evaluate((target) => window.gui.openRecent(target), root)
  const crashed = await waitFor(async () => {
    const state = await session.state()
    return state.devServer.status === 'exited' ? state : null
  }, 'the dev server to exit')
  expect(crashed.devServer.exitCode).toBe(1)
  expect(crashed.project?.custom).toBeNull()
  // The card says why in the output's words, not the package manager's "exited with code 1".
  expect(crashed.devServer.errorLine).toBe('Error: Cannot find module ./missing')
  await expect(session.chrome.getByText('Error: Cannot find module ./missing')).toBeVisible()
  await expect(session.chrome.getByRole('button', { name: 'Details' })).toHaveCount(0)
  await expect(session.chrome.getByRole('button', { name: /logs/i }).first()).toBeVisible()

  // The chat renders what agents write: it can't say what runs in the user's shell.
  await expect(
    session.chat.evaluate(() => window.gui.setStartCommand({ command: 'echo from-chat' })),
  ).rejects.toThrow(/only from Gui/)
  expect((await session.state()).project?.custom).toBeNull()

  // Not clicked: that would start a real agent turn.
  await expect(session.chrome.getByRole('button', { name: /^Fix with / }).first()).toBeVisible()
  await session.shot('crashed')

  // While the command is being changed, that form's buttons take the message's place. Cancel
  // brings them back, with the keyboard where it was.
  const canvas = session.chrome.getByRole('main')
  const change = canvas.getByRole('button', { name: 'Change', exact: true })
  const fix = canvas.getByRole('button', { name: /^Fix with / })
  await change.click()
  await expect(canvas.getByRole('button', { name: 'Save and start' })).toBeVisible()
  await expect(fix).toHaveCount(0)
  await canvas.getByRole('button', { name: 'Cancel' }).click()
  await expect(fix).toBeVisible()
  await expect(change).toBeFocused()

  await change.click()
  const command = session.chrome.getByLabel('Dev server command')
  await expect(command).toHaveValue('bun run dev')
  await command.fill('bun run dev:real')
  await session.shot('start-command-form')
  await session.chrome.getByRole('button', { name: 'Save and start' }).click()

  // Until the old run is cleared away, the state still says it crashed.
  await waitFor(async () => {
    const { devServer } = await session.state()
    return devServer.command === 'bun run dev:real' && devServer.status !== 'exited'
  }, 'the app to start with the new command')
  const running = await session.waitForPreview()
  expect(running.project?.custom).toEqual({ command: 'bun run dev:real', dir: null, url: null })
  expect(running.devServer.command).toBe('bun run dev:real')

  // Kept in Gui's data, by the project's real path, never in the project.
  const saved = JSON.parse(readFileSync(join(userData, 'start-commands.json'), 'utf8'))
  expect(saved[root]).toEqual({ command: 'bun run dev:real', dir: null, url: null })
  expect(JSON.parse(readFileSync(file, 'utf8')).scripts.dev).toContain('exit 1')
})

test('attaching to an external loopback server previews, detaches without stopping it, and resets in Settings', async ({
  launch,
}) => {
  const external = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>External Phoenix</title><h1>External Server OK</h1>')
  })
  await new Promise<void>((resolve) => external.listen(0, '127.0.0.1', () => resolve()))
  const { port } = external.address() as AddressInfo
  const url = `http://127.0.0.1:${port}/`

  try {
    const session = await launch({ fixture: 'vite', open: 'recent' })
    const { root, userData } = session.fixture
    await session.chrome.evaluate((target) => window.gui.openRecent(target), root)
    await session.waitForPreview()

    // Attach via StartCommandForm in Attach to URL mode.
    await session.chrome.evaluate(
      (targetUrl) => window.gui.setStartCommand({ mode: 'attach', url: targetUrl, logFile: null }),
      url,
    )
    const attached = await waitFor(async () => {
      const state = await session.state()
      return state.devServer.attached && state.devServer.status === 'running' ? state : null
    }, 'attached external server running')
    expect(attached.project?.custom).toEqual({ mode: 'attach', url, logFile: null })
    expect(attached.devServer.url).toBe(url)
    const previewed = await session.waitForPreview()
    expect(previewed.preview.url).toBe(url)
    const previewPage = await session.previewPage()
    expect(await previewPage.textContent('h1')).toContain('External Server OK')

    const saved = JSON.parse(readFileSync(join(userData, 'start-commands.json'), 'utf8'))
    expect(saved[root]).toEqual({ mode: 'attach', url, logFile: null })

    // Detach stops polling without shutting down the external server.
    await session.chrome.evaluate(() => window.gui.stopDevServer())
    await waitFor(async () => {
      const state = await session.state()
      return !state.devServer.attached && state.devServer.status === 'idle' ? state : null
    }, 'detached state')
    const stillUp = await fetch(url)
    expect(stillUp.ok).toBe(true)
    expect(await stillUp.text()).toContain('External Server OK')

    // Resetting clears the attach config from start-commands.json.
    await session.chrome.evaluate(() => window.gui.setStartCommand(null))
    await waitFor(async () => {
      const state = await session.state()
      return state.project?.custom === null ? state : null
    }, 'attach config cleared')
    const afterReset = JSON.parse(readFileSync(join(userData, 'start-commands.json'), 'utf8'))
    expect(afterReset[root]).toBeUndefined()
  } finally {
    await new Promise<void>((resolve) => external.close(() => resolve()))
  }
})
