import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { chromium, _electron as electron } from 'playwright'
import type { Page } from 'playwright'
import { serverFixture } from './fixtures/sftp-server.ts'

const root = await mkdtemp(path.join(tmpdir(), 'episort-desktop-'))
const config = path.join(root, 'config')
const media = path.join(root, 'workspace')
const input = 'Incoming/Example.Show.S01E02.MKV'
const ignored = 'Incoming/Unselected.S01E05.mp4'
const destination = 'Example Show/Season 01/Example Show - S01E02 - Second Episode.MKV'
let sftp: Awaited<ReturnType<typeof serverFixture>> | null = null
const series = { id: 21, name: 'Example Show', first_air_date: '2020-01-01', seasons: [{ season_number: 1 }] }
const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.headers['x-janus-application-id'] !== 'fixture-app' || request.headers['x-janus-api-key'] !== 'fixture-key') {
        response.writeHead(401).end()
        return
    }
    response.setHeader('content-type', 'application/json')
    if (url.pathname === '/gateway/tmdb-v3/search/tv') response.end(JSON.stringify({ results: [series] }))
    else if (url.pathname === '/gateway/tmdb-v3/tv/21') {
        response.end(JSON.stringify({ ...series, episode_groups: { results: [] }, 'season/1': { episodes: [{
            id: 91, season_number: 1, episode_number: 2, name: 'Second Episode', air_date: '2020-01-08',
        }] } }))
    } else response.writeHead(404).end('{}')
})

async function openPortable(executable: string, args: string[], env: NodeJS.ProcessEnv): Promise<{
    firstWindow(): Promise<Page>
    close(): Promise<void>
}> {
    // The NSIS wrapper uses a child process with separate debugger streams.
    // Chromium writes the generated CDP port to the isolated test profile.
    const process = spawn(executable, ['--remote-debugging-port=0', ...args], { env, windowsHide: true, stdio: 'ignore' })
    const exited = once(process, 'exit').catch(() => [])
    const stop = async () => {
        if (process.exitCode !== null || !process.pid) return
        await promisify(execFile)('taskkill.exe', ['/PID', String(process.pid), '/T', '/F'], { windowsHide: true }).catch(() => {})
        await exited
    }
    try {
        const portFile = path.join(config, 'electron', 'DevToolsActivePort')
        let connection = ''
        const deadline = Date.now() + 90_000
        while (Date.now() < deadline) {
            const port = await readFile(portFile, 'utf8').then(value => Number(value.split('\n')[0])).catch(() => 0)
            if (port > 0) { connection = `http://127.0.0.1:${port}`; break }
            if (process.exitCode !== null) throw new Error(`Portable launcher exited with code ${process.exitCode}`)
            await delay(250)
        }
        if (!connection) throw new Error('Portable launcher did not expose a test window')
        const browser = await chromium.connectOverCDP(connection)
        const context = browser.contexts()[0]
        if (!context) throw new Error('Portable app did not create an Electron context')
        return {
            firstWindow: async () => context.pages()[0] ?? await context.waitForEvent('page', { timeout: 15_000 }),
            close: async () => {
                const devtools = await browser.newBrowserCDPSession().catch(() => null)
                await devtools?.send('Browser.close').catch(() => {})
                await Promise.race([exited, delay(8_000, undefined, { ref: false })])
                await stop()
            },
        }
    } catch (error) {
        await stop()
        throw error
    }
}

try {
    await mkdir(config)
    await mkdir(path.join(media, 'Incoming'), { recursive: true })
    await writeFile(path.join(media, input), 'media fixture')
    await writeFile(path.join(media, ignored), 'unselected fixture')
    if (process.env.EPISORT_SMOKE_REMOTE === '1') sftp = await serverFixture(media)
    const workspaceSettings = sftp ? [
        'workspace.kind=sftp',
        'workspace.sftp.host=127.0.0.1',
        'workspace.sftp.port=' + sftp.port,
        'workspace.sftp.username=fixture',
        'workspace.sftp.root=/',
        'workspace.sftp.auth=password',
        'workspace.sftp.secret.format=unprotected-v1',
        'workspace.sftp.secret=' + Buffer.from('test-only').toString('base64'),
    ].join('\n') : 'workspaceDirectory=' + media.replaceAll('\\', '\\\\')
    await writeFile(path.join(config, 'settings.properties'), workspaceSettings + '\nlanguage=en\ntheme.preference=DARK\n')
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address && typeof address !== 'string')
    const executablePath = process.env.EPISORT_EXECUTABLE
    const arguments_ = [
        ...(process.env.EPISORT_ELECTRON_ARGS?.split(' ').filter(Boolean) ?? []),
        'episort://open?volume=Fixture&path=Incoming&file=Example.Show.S01E02.MKV',
    ]
    const env = {
        ...process.env, EPISORT_CONFIG_DIRECTORY: config, EPISORT_SKIP_PROTOCOL_REGISTRATION: '1',
        JANUS_URL: 'http://127.0.0.1:' + address.port, JANUS_APPLICATION_ID: 'fixture-app', JANUS_API_KEY: 'fixture-key',
    }
    const started = performance.now()
    const instance = executablePath && process.env.EPISORT_PORTABLE === '1' ? await openPortable(executablePath, arguments_, env)
        : await electron.launch({
            ...(executablePath ? { executablePath, args: arguments_ } : { args: ['.', ...arguments_] }),
            env, timeout: 55_000,
        })
    try {
        const page = await instance.firstWindow()
        page.setDefaultTimeout(10_000)
        const errors: string[] = []
        page.on('pageerror', error => errors.push(error.message))
        await page.locator('.workspace-chip').getByText('Incoming', { exact: true }).waitFor()
        console.log(`Workspace available after ${Math.round(performance.now() - started)} ms.`)
        const isolation = await page.evaluate(() => (typeof (window as unknown as { require?: unknown }).require === 'undefined'))
        assert.equal(isolation, true)
        await assert.rejects(() => page.evaluate(() => window.episort.execute('nonexistent')), /PLAN_NOT_VALIDATED/u)
        await page.locator('.top-actions').getByRole('button', { name: 'Scan', exact: true }).click()
        await page.locator('.table-row').getByText('Example.Show.S01E02.MKV', { exact: true }).waitFor()
        assert.equal(await page.locator('.table-row').count(), 1)
        const scanScreenshot = process.env.EPISORT_SCAN_SCREENSHOT
        if (scanScreenshot) await page.locator('main').screenshot({ path: scanScreenshot })
        await page.getByRole('button', { name: 'Validate pattern', exact: true }).last().click()
        await page.getByRole('button', { name: 'Find TMDB matches', exact: true }).click()
        await page.getByRole('button', { name: 'Generate exact plan', exact: true }).click()
        await page.getByText('Exact operation plan', { exact: true }).waitFor()
        assert((await page.locator('.plan-row').last().textContent())?.includes('Second Episode.MKV'))
        assert.equal(await readFile(path.join(media, input), 'utf8'), 'media fixture')
        await assert.rejects(() => readFile(path.join(media, destination)))
        const screenshot = process.env.EPISORT_SCREENSHOT
        if (screenshot) await page.screenshot({ path: screenshot })
        await page.getByRole('button', { name: 'Validate and execute', exact: true }).click()
        await page.getByText('Execution complete', { exact: true }).waitFor()
        assert.equal(await readFile(path.join(media, destination), 'utf8'), 'media fixture')
        assert.equal(await readFile(path.join(media, ignored), 'utf8'), 'unselected fixture')
        await page.getByRole('button', { name: 'History', exact: true }).click()
        await page.getByRole('button', { name: 'Restore selected plan', exact: true }).filter({ visible: true }).first().click()
        await page.getByRole('heading', { name: 'Restore files', exact: true }).waitFor()
        await page.getByRole('button', { name: 'Restore', exact: true }).click()
        await page.waitForFunction(() => document.body.textContent?.includes('Restored'))
        assert.equal(await readFile(path.join(media, input), 'utf8'), 'media fixture')
        await page.locator('.sidebar').getByRole('button', { name: 'Scan', exact: true }).click()
        const fileMenu = page.locator('.top-bar .menu summary').first()
        await fileMenu.click()
        await page.getByRole('button', { name: 'Load files', exact: true }).click()
        await page.getByRole('checkbox', { name: 'Unselected.S01E05.mp4', exact: true }).check()
        await page.getByRole('button', { name: 'Select files (1)', exact: true }).click()
        await page.getByRole('dialog', { name: 'Choose media files' }).waitFor({ state: 'hidden' })
        await fileMenu.click()
        await page.getByRole('button', { name: 'Add files', exact: true }).click()
        await page.getByRole('checkbox', { name: 'Example.Show.S01E02.MKV', exact: true }).check()
        await page.getByRole('button', { name: 'Select files (1)', exact: true }).click()
        await page.getByRole('dialog', { name: 'Choose media files' }).waitFor({ state: 'hidden' })
        await assert.rejects(() => page.evaluate(() => window.episort.selectInputs(
            ['Incoming/Example.Show.S01E02.MKV', '../outside'], true,
        )), /UNSAFE_PATH/u)
        await page.locator('.top-actions').getByRole('button', { name: 'Scan', exact: true }).click()
        await page.locator('.table-row').getByText('Unselected.S01E05.mp4', { exact: true }).waitFor()
        assert.equal(await page.locator('.table-row').count(), 2)
        if (executablePath) {
            const secondary = spawn(executablePath, [
                ...(process.env.EPISORT_ELECTRON_ARGS?.split(' ').filter(Boolean) ?? []),
                'episort://open?volume=Fixture&path=Incoming&file=Unselected.S01E05.mp4',
            ], { env, windowsHide: true, stdio: 'ignore' })
            const exited = once(secondary, 'exit')
            await page.locator('.workspace-chip').getByText('Incoming', { exact: true }).waitFor({ timeout: 65_000 })
            const [exitCode] = await exited
            assert.equal(exitCode, 0)
            await page.locator('.top-actions').getByRole('button', { name: 'Scan', exact: true }).click()
            await page.locator('.table-row').getByText('Unselected.S01E05.mp4', { exact: true }).waitFor()
            assert.equal(await page.locator('.table-row').count(), 1)
        }
        await page.getByRole('button', { name: 'Settings', exact: true }).click()
        await page.getByLabel(/^Language/u).selectOption('fr')
        await page.waitForFunction(() => document.documentElement.lang === 'fr')
        await page.getByLabel(/^Thème/u).selectOption('light')
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
        assert.deepEqual(errors, [])
        assert.equal((await page.evaluate(() => window.episort.preferences())).language, 'fr')
    } catch (error) {
        const page = await instance.firstWindow()
        console.error((await page.locator('body').innerText()).slice(0, 900))
        throw error
    } finally { await instance.close() }
    assert.equal(JSON.parse(await readFile(path.join(config, 'desktop-settings.json'), 'utf8')).theme, 'light')
    console.log(`Verified ${process.platform}, ${sftp ? 'remembered SFTP workspace' : 'local workspace'}: deep link, isolated bridge, load/add files, Janus, both approvals, move, rollback, language and theme persistence.`)
} finally {
    server.closeAllConnections()
    server.close()
    if (sftp) await new Promise<void>(resolve => sftp?.server.close(() => resolve()))
    await rm(root, { force: true, recursive: true })
}
