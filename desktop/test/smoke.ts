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
const failureInput = 'Failure/Example.Show.S01E01.mkv'
const failureDestination = 'Example Show/Season 01/Example Show - S01E01 - First Episode.mkv'
let sftp: Awaited<ReturnType<typeof serverFixture>> | null = null
const series = { id: 21, name: 'Example Show', first_air_date: '2020-01-01', poster_path: '/fixture-poster.png',
    overview: 'The series follows two friends as they explore a new city and learn the stories behind the places they visit. '.repeat(3),
    seasons: [{ season_number: 1 }] }
const multiSeason = { id: 22, name: 'Orchard Show', seasons: [{ season_number: 1 }, { season_number: 2 }] }
let sentQuotaLimit = false
const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.headers['x-janus-application-id'] !== 'fixture-app' || request.headers['x-janus-api-key'] !== 'fixture-key') {
        response.writeHead(401).end()
        return
    }
    response.setHeader('content-type', 'application/json')
    if (url.pathname === '/gateway/tmdb-v3/search/tv') {
        if (url.searchParams.get('query') === series.name && !sentQuotaLimit) {
            sentQuotaLimit = true
            response.writeHead(429, { 'Retry-After': '2' }).end('{}')
        } else if (url.searchParams.get('query') === 'Ledger Show') {
            response.writeHead(429, { 'Retry-After': '120' }).end('{}')
        } else if (url.searchParams.get('query') === 'Cancel Show') {
            setTimeout(() => response.end('{"results":[]}'), 1500).unref()
        } else response.end(JSON.stringify({ results: [url.searchParams.get('query') === multiSeason.name ? multiSeason : series] }))
    }
    else if (url.pathname === '/gateway/tmdb-v3/search/movie') response.end('{"results":[]}')
    else if (url.pathname === '/gateway/tmdb-v3/tv/21') {
        response.end(JSON.stringify({ ...series, episode_groups: { results: [] }, 'season/1': { episodes: [{
            id: 90, season_number: 1, episode_number: 1, name: 'First Episode', air_date: '2020-01-01',
        }, {
            id: 91, season_number: 1, episode_number: 2, name: 'Second Episode', air_date: '2020-01-08',
        }] } }))
    } else if (url.pathname === '/gateway/tmdb-v3/tv/22') {
        response.end(JSON.stringify({ ...multiSeason, episode_groups: { results: [{ id: 'alternate-dvd', name: 'DVD cut', type: 3 }] },
            'season/1': { episodes: [{ id: 101, season_number: 1, episode_number: 1, name: 'First Aired' }] },
            'season/2': { episodes: [{ id: 102, season_number: 2, episode_number: 1, name: 'Second Aired' }] },
        }))
    } else if (url.pathname === '/gateway/tmdb-v3/tv/episode_group/alternate-dvd') {
        response.end(JSON.stringify({ groups: [
            { order: 0, episodes: [{ id: 103, order: 0, season_number: 1, name: 'First DVD' }] },
            { order: 1, episodes: [{ id: 104, order: 0, season_number: 2, name: 'Second DVD' }] },
        ] }))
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
    await mkdir(path.join(media, 'Separate'))
    await mkdir(path.join(media, 'Cancel'))
    await mkdir(path.join(media, 'Sequence'))
    await mkdir(path.join(media, 'Failure'))
    await mkdir(path.join(media, 'Orders'))
    await mkdir(path.join(media, 'Quota'))
    await writeFile(path.join(media, input), 'media fixture')
    await writeFile(path.join(media, ignored), 'unselected fixture')
    await writeFile(path.join(media, 'Separate', 'Other.Show.S02E03.mkv'), 'other folder fixture')
    await writeFile(path.join(media, 'Cancel', 'Cancel.Show.S01E01.mkv'), 'cancelled fixture')
    for (const number of [5, 6]) {
        await writeFile(path.join(media, 'Sequence', `Example.Show.S01E0${number}.mkv`), 'sequence fixture')
    }
    await writeFile(path.join(media, 'Sequence', 'Unselected.S01E07.mkv'), 'other group')
    await writeFile(path.join(media, failureInput), 'original file')
    await writeFile(path.join(media, 'Quota', 'Ledger.Show.S01E01.mkv'), 'deferred metadata fixture')
    for (const season of [1, 2]) {
        await writeFile(path.join(media, 'Orders', `Orchard.Show.S0${season}E01.mkv`), 'episode order fixture')
    }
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
        const nativePicker = !sftp && 'evaluate' in instance
        const queueNativeSelection = async (...paths: string[]) => {
            if ('evaluate' in instance) await instance.evaluate(({ dialog }, filePaths) => {
                dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
            }, paths)
        }
        page.setDefaultTimeout(10_000)
        await page.emulateMedia({ reducedMotion: 'no-preference' })
        const errors: string[] = []
        page.on('pageerror', error => errors.push(error.message))
        await page.route('https://image.tmdb.org/t/p/w342/fixture-poster.png', route => route.fulfill({
            contentType: 'image/png',
            body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0foAAAAASUVORK5CYII=', 'base64'),
        }))
        await page.locator('.workspace-chip').getByText('Incoming', { exact: true }).waitFor()
        console.log(`Workspace available after ${Math.round(performance.now() - started)} ms.`)
        const isolation = await page.evaluate(() => (typeof (window as unknown as { require?: unknown }).require === 'undefined'))
        assert.equal(isolation, true)
        await page.getByText('TMDB has reached its request limit. Matching will resume when the gateway allows it.', { exact: true }).waitFor()
        await page.locator('.table-row').getByText('Example.Show.S01E02.MKV', { exact: true }).waitFor()
        await assert.rejects(() => page.evaluate(() => window.episort.execute('nonexistent')), /PLAN_NOT_VALIDATED/u)
        assert.equal(await page.locator('.table-row').count(), 1)
        assert.equal(await page.getByRole('columnheader').count(), 15)
        assert.equal(await page.locator('.table-scroll').evaluate(table => table.getAnimations({ subtree: true }).length), 0)
        await page.locator('.table-row').getByText('Example Show - S01E02 - Second Episode.MKV', { exact: true }).waitFor()
        const columnHandle = page.getByRole('separator', { name: 'Resize Current name', exact: true })
        const header = page.getByRole('columnheader', { name: 'Current name', exact: true })
        const cell = page.locator('.table-row').getByRole('cell').nth(1)
        await columnHandle.scrollIntoViewIfNeeded()
        const handle = (await columnHandle.boundingBox())!
        const originalWidth = (await header.boundingBox())!.width
        const waitForColumnWidth = (width: number) => page.waitForFunction(expected =>
            document.querySelector('[aria-label="Resize Current name"]')?.getAttribute('aria-valuenow') === String(expected), width)
        await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
        await page.mouse.down()
        await page.mouse.move(handle.x + handle.width / 2 + 60, handle.y + handle.height / 2)
        await waitForColumnWidth(originalWidth + 60)
        await page.mouse.up()
        await waitForColumnWidth(originalWidth + 60)
        assert.equal((await header.boundingBox())!.width, originalWidth + 60)
        assert.equal((await cell.boundingBox())!.width, originalWidth + 60)
        await columnHandle.press('ArrowLeft')
        await waitForColumnWidth(originalWidth + 48)
        assert.equal((await header.boundingBox())!.width, originalWidth + 48)
        await page.locator('.scan-filters').getByRole('button', { name: 'TMDB', exact: true }).click()
        assert.equal(await page.locator('.table-row').count(), 1)
        await page.locator('.scan-filters').getByRole('button', { name: 'To process', exact: true }).click()
        assert.equal(await page.locator('.table-row').count(), 0)
        await page.locator('.scan-filters').getByRole('button', { name: 'All statuses', exact: true }).click()
        await page.waitForFunction(() => {
            const poster = document.querySelector<HTMLImageElement>('.tmdb-detail-poster')
            return !!poster?.naturalWidth
        })
        const originalViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
        await page.setViewportSize({ width: 720, height: 560 })
        assert(await page.locator('.top-actions').getByRole('button', { name: 'Reanalyze' }).isVisible())
        assert(await page.locator('main').evaluate(main => main.scrollWidth <= main.clientWidth))
        assert(await page.getByRole('table').evaluate(table => table.scrollWidth > table.clientWidth))
        await page.locator('.detail-panel').getByRole('button', { name: 'Search', exact: true }).click()
        const identityDialog = page.getByRole('dialog', { name: 'Choose a TMDB identity' })
        await identityDialog.getByRole('heading', { name: /Example Show/u }).waitFor()
        const selectCandidate = identityDialog.getByRole('button', { name: 'Select', exact: true })
        for (const width of [720, 500]) {
            await page.setViewportSize({ width, height: 560 })
            assert(await identityDialog.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth))
            const textLines = await selectCandidate.evaluate(button => {
                const range = document.createRange()
                range.selectNodeContents(button)
                return range.getClientRects().length
            })
            assert.equal(textLines, 1)
        }
        const narrowScreenshot = process.env.EPISORT_NARROW_SCREENSHOT
        if (narrowScreenshot) await page.screenshot({ path: narrowScreenshot })
        await selectCandidate.click()
        await identityDialog.waitFor({ state: 'hidden' })
        await page.setViewportSize(originalViewport)
        const fileMenu = page.locator('.top-bar .menu summary').first()
        await fileMenu.click()
        await page.locator('.top-bar .menu summary').filter({ hasText: /^Analysis$/u }).click()
        assert.equal(await page.locator('.top-bar .menu[open]').count(), 1)
        await page.keyboard.press('Escape')
        assert.equal(await page.locator('.top-bar .menu[open]').count(), 0)
        const helpMenu = page.locator('.top-bar .menu summary').filter({ hasText: /^Help$/u })
        await helpMenu.evaluate(summary => (summary as HTMLElement).click())
        await page.waitForFunction(() => document.querySelector('.menu[open] > .widget')?.getAnimations()
            .some(animation => animation instanceof CSSAnimation && animation.animationName === 'menu-reveal'))
        await page.getByRole('button', { name: 'About Episort', exact: true }).evaluate(button => (button as HTMLButtonElement).click())
        const about = page.locator('dialog[aria-label="About Episort"]')
        await page.waitForFunction(() => document.querySelector('dialog[aria-label="About Episort"][open]')?.getAnimations()
            .some(animation => animation instanceof CSSTransition && animation.transitionProperty === 'opacity'))
        await page.waitForFunction(() => {
            const dialog = document.querySelector('dialog[aria-label="About Episort"][open]')
            return dialog && getComputedStyle(dialog).opacity === '1'
        })
        await page.keyboard.press('Escape')
        await page.waitForFunction(() => {
            const dialog = document.querySelector<HTMLDialogElement>('dialog[aria-label="About Episort"]')
            return dialog && !dialog.open && dialog.getAnimations()
                .some(animation => animation instanceof CSSTransition && animation.transitionProperty === 'opacity')
        })
        await about.waitFor({ state: 'hidden' })
        await page.emulateMedia({ reducedMotion: 'reduce' })
        await helpMenu.evaluate(summary => (summary as HTMLElement).click())
        assert.equal(await page.locator('.menu[open] > .widget').evaluate(widget => getComputedStyle(widget).animationName), 'none')
        await page.getByRole('button', { name: 'About Episort', exact: true }).click()
        await page.getByRole('dialog', { name: 'About Episort' }).waitFor()
        assert.equal(await about.evaluate(dialog => dialog.getAnimations().length), 0)
        await page.keyboard.press('Escape')
        await about.waitFor({ state: 'hidden' })
        await page.emulateMedia({ reducedMotion: 'no-preference' })
        const scanScreenshot = process.env.EPISORT_SCAN_SCREENSHOT
        if (scanScreenshot) {
            await page.locator('.detail-panel').evaluate(panel => { panel.scrollTop = 0 })
            await page.screenshot({ path: scanScreenshot })
        }
        await page.locator('.top-actions').getByRole('button', { name: 'Review plan', exact: true }).click()
        await page.getByText('Exact operation plan', { exact: true }).waitFor()
        assert((await page.locator('.plan-row').last().textContent())?.includes('Second Episode.MKV'))
        assert.equal(await readFile(path.join(media, input), 'utf8'), 'media fixture')
        await assert.rejects(() => readFile(path.join(media, destination)))
        const screenshot = process.env.EPISORT_SCREENSHOT
        if (screenshot) await page.screenshot({ path: screenshot })
        await page.getByRole('button', { name: 'Validate and execute', exact: true }).click()
        const execution = page.locator('.execution-result')
        await execution.getByRole('heading', { name: 'Plan applied', exact: true }).waitFor()
        await execution.getByText('Operations completed: 1 / 1.', { exact: true }).waitFor()
        await page.getByRole('table', { name: 'Scan results' }).waitFor()
        await page.getByText('No files remain in this scan', { exact: true }).waitFor()
        assert.equal((await header.boundingBox())!.width, originalWidth + 48)
        assert(await page.locator('.top-actions').getByRole('button', { name: 'Review plan' }).isDisabled())
        await page.waitForFunction(async () => !(await window.episort.workspace()).inputSelected)
        assert(await page.locator('.top-actions').getByRole('button', { name: 'Reanalyze' }).isDisabled())
        assert.equal(await readFile(path.join(media, destination), 'utf8'), 'media fixture')
        assert.equal(await readFile(path.join(media, ignored), 'utf8'), 'unselected fixture')
        const resultScreenshot = process.env.EPISORT_RESULT_SCREENSHOT
        if (resultScreenshot) await page.screenshot({ path: resultScreenshot })
        await execution.getByRole('button', { name: 'View in history', exact: true }).click()
        await page.getByRole('row', { selected: true }).getByRole('button', { name: 'Execution completed', exact: true }).waitFor()
        await page.getByRole('button', { name: 'Restore selected plan', exact: true }).filter({ visible: true }).first().click()
        await page.getByRole('heading', { name: 'Restore files', exact: true }).waitFor()
        await page.getByRole('button', { name: 'Restore', exact: true }).click()
        await page.getByRole('button', { name: 'Plan restored', exact: true }).waitFor()
        assert.equal(await readFile(path.join(media, input), 'utf8'), 'media fixture')
        await page.locator('.sidebar').getByRole('button', { name: 'Scan', exact: true }).click()
        await page.locator('.workspace-chip').click()
        await page.getByRole('dialog', { name: 'Choose a folder' }).getByRole('button', { name: /^Failure ›$/u }).click()
        await page.getByRole('button', { name: 'Select folder', exact: true }).click()
        const topActions = page.locator('.top-actions')
        await page.locator('.table-row').getByText('Example Show - S01E01 - First Episode.mkv', { exact: true }).waitFor()
        await topActions.getByRole('button', { name: 'Review plan' }).click()
        await page.getByText('Exact operation plan', { exact: true }).waitFor()
        await mkdir(path.join(media, 'Example Show', 'Season 01'), { recursive: true })
        await writeFile(path.join(media, failureDestination), 'file added after review')
        await page.getByRole('button', { name: 'Validate and execute', exact: true }).click()
        await execution.getByRole('heading', { name: 'Execution stopped', exact: true }).waitFor()
        await execution.getByText(/^Operations completed: 0 \/ [12]\.$/u).waitFor()
        await page.locator('.table-row').getByText('Example.Show.S01E01.mkv', { exact: true }).waitFor()
        assert.equal(await readFile(path.join(media, failureInput), 'utf8'), 'original file')
        assert.equal(await readFile(path.join(media, failureDestination), 'utf8'), 'file added after review')
        await rm(path.join(media, failureDestination))
        if (sftp || nativePicker) {
            if (nativePicker) await queueNativeSelection(path.join(media, ignored))
            await fileMenu.click()
            await page.getByRole('button', { name: 'Load files', exact: true }).click()
            if (sftp) {
                await page.getByRole('dialog', { name: 'Choose media files' }).getByRole('button', { name: /Parent/u }).click()
                await page.getByRole('dialog', { name: 'Choose media files' }).getByRole('button', { name: /^Incoming ›$/u }).click()
                await page.getByRole('checkbox', { name: 'Unselected.S01E05.mp4', exact: true }).check()
                await page.getByRole('button', { name: 'Select files (1)', exact: true }).click()
            }
        } else {
            await page.evaluate(value => window.episort.selectInputs([value], false), ignored)
            await page.locator('.top-actions').getByRole('button', { name: 'Reanalyze' }).click()
        }
        await page.locator('.table-row').getByText('Unselected.S01E05.mp4', { exact: true }).waitFor()
        if (sftp || nativePicker) {
            if (nativePicker) await queueNativeSelection(path.join(media, input))
            await fileMenu.click()
            await page.getByRole('button', { name: 'Add files', exact: true }).click()
            if (sftp) {
                await page.getByRole('checkbox', { name: 'Example.Show.S01E02.MKV', exact: true }).check()
                await page.getByRole('button', { name: 'Select files (1)', exact: true }).click()
            }
        } else {
            await page.evaluate(value => window.episort.selectInputs([value], true), input)
            await page.locator('.top-actions').getByRole('button', { name: 'Reanalyze' }).click()
        }
        await page.locator('.table-row').getByText('Example.Show.S01E02.MKV', { exact: true }).waitFor()
        await assert.rejects(() => page.evaluate(() => window.episort.selectInputs(
            ['Incoming/Example.Show.S01E02.MKV', '../outside'], true,
        )), /UNSAFE_PATH/u)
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
            await page.locator('.table-row').getByText('Unselected.S01E05.mp4', { exact: true }).waitFor()
            assert.equal(await page.locator('.table-row').count(), 1)
        }
        await page.locator('.workspace-chip').click()
        await page.getByRole('dialog', { name: 'Choose a folder' }).getByRole('button', { name: /Parent/u }).click()
        await page.getByRole('button', { name: /Separate/u }).click()
        await page.getByRole('button', { name: 'Select folder', exact: true }).click()
        await page.locator('.table-row').getByText('Other.Show.S02E03.mkv', { exact: true }).waitFor()
        assert.equal(await page.locator('.table-row').count(), 1)
        if (nativePicker) {
            await queueNativeSelection(config)
            await assert.rejects(() => page.evaluate(() => window.episort.chooseLocalInputs(false)), /UNSAFE_PATH/u)
        }
        await page.locator('.workspace-chip').click()
        await page.getByRole('dialog', { name: 'Choose a folder' }).getByRole('button', { name: /Parent/u }).click()
        await page.getByRole('dialog', { name: 'Choose a folder' }).getByRole('button', { name: /^Cancel ›$/u }).click()
        await page.getByRole('button', { name: 'Select folder', exact: true }).click()
        const tmdbProgress = page.getByRole('progressbar', { name: 'Resolving TMDB matches…' })
        await tmdbProgress.waitFor()
        assert.equal(await tmdbProgress.getAttribute('aria-valuenow'), '0')
        assert.match(await tmdbProgress.locator('.progress-fill').evaluate(fill => getComputedStyle(fill).transitionProperty), /transform/u)
        await page.keyboard.press('Escape')
        await page.getByRole('alert').getByText('Scan cancelled.', { exact: true }).waitFor()
        assert.equal(await page.locator('.table-row').count(), 0)
        await page.locator('.workspace-chip').click()
        await page.getByRole('dialog', { name: 'Choose a folder' }).getByRole('button', { name: /Parent/u }).click()
        await page.getByRole('dialog', { name: 'Choose a folder' }).getByRole('button', { name: /^Sequence ›$/u }).click()
        await page.getByRole('button', { name: 'Select folder', exact: true }).click()
        await page.getByRole('checkbox', { name: 'Select all visible rows' }).check()
        const otherGroup = page.getByRole('checkbox', { name: /Unselected\.S01E07\.mkv$/u })
        await otherGroup.uncheck()
        const firstRow = page.getByRole('row').filter({ hasText: 'Example.Show.S01E05.mkv' })
        await firstRow.getByRole('button', { name: 'Example.Show.S01E05.mkv', exact: true }).click()
        const firstEpisode = page.getByLabel('First episode for the checked files')
        await firstEpisode.selectOption('91')
        const assignSequence = page.getByRole('button', { name: /Assign 2 consecutive episodes/u })
        assert(await assignSequence.isDisabled())
        await firstEpisode.selectOption('90')
        await otherGroup.check()
        await firstRow.getByRole('button', { name: 'Example.Show.S01E05.mkv', exact: true }).click()
        await firstEpisode.selectOption('90')
        await page.getByRole('button', { name: /Assign 3 consecutive episodes/u }).click()
        const mixedGroup = page.getByRole('dialog', { name: 'Checked files span several groups' })
        assert(await mixedGroup.getByRole('button', { name: 'Apply to all 3' }).isDisabled())
        await mixedGroup.getByRole('button', { name: 'Limit to this group' }).click()
        await firstRow.getByText('Example Show - S01E01 - First Episode.mkv', { exact: true }).waitFor()
        await page.getByRole('row').filter({ hasText: 'Example.Show.S01E06.mkv' })
            .getByText('Example Show - S01E02 - Second Episode.mkv', { exact: true }).waitFor()
        await page.locator('.workspace-chip').click()
        await page.getByRole('dialog', { name: 'Choose a folder' }).getByRole('button', { name: /Parent/u }).click()
        await page.getByRole('button', { name: /^Orders ›$/u }).click()
        await page.getByRole('button', { name: 'Select folder', exact: true }).click()
        const seasonOne = page.locator('.table-row').filter({ hasText: 'Orchard.Show.S01E01.mkv' })
        const seasonTwo = page.locator('.table-row').filter({ hasText: 'Orchard.Show.S02E01.mkv' })
        await seasonOne.getByText('Orchard Show - S01E01 - First Aired.mkv', { exact: true }).waitFor()
        await seasonTwo.getByRole('checkbox').check()
        await seasonTwo.getByRole('button', { name: 'Orchard.Show.S02E01.mkv', exact: true }).click()
        const episodeOrder = page.getByLabel('TMDB episode order')
        await episodeOrder.selectOption('alternate-dvd')
        await seasonTwo.getByText('Orchard Show - S02E01 - Second Aired.mkv', { exact: true }).waitFor()
        await page.getByRole('button', { name: 'Apply to checked files (1)', exact: true }).click()
        await seasonTwo.getByText('Orchard Show - S02E01 - Second DVD.mkv', { exact: true }).waitFor()
        await seasonOne.getByText('Orchard Show - S01E01 - First Aired.mkv', { exact: true }).waitFor()
        await page.locator('.top-actions').getByRole('button', { name: 'Review plan' }).click()
        await page.locator('.plan-row').getByText(/First Aired\.mkv$/u).waitFor()
        await page.locator('.plan-row').getByText(/Second DVD\.mkv$/u).waitFor()
        assert.equal(await readFile(path.join(media, 'Orders', 'Orchard.Show.S02E01.mkv'), 'utf8'), 'episode order fixture')
        await page.getByRole('button', { name: 'Back', exact: true }).click()
        await seasonTwo.getByRole('button', { name: 'Orchard.Show.S02E01.mkv', exact: true }).click()
        await page.getByRole('button', { name: 'Apply to this group (2)', exact: true }).click()
        await seasonOne.getByText('Orchard Show - S01E01 - First DVD.mkv', { exact: true }).waitFor()
        await seasonTwo.getByText('Orchard Show - S02E01 - Second DVD.mkv', { exact: true }).waitFor()
        await page.locator('.workspace-chip').click()
        await page.getByRole('dialog', { name: 'Choose a folder' }).getByRole('button', { name: /Parent/u }).click()
        await page.getByRole('button', { name: /^Quota ›$/u }).click()
        await page.getByRole('button', { name: 'Select folder', exact: true }).click()
        await page.getByRole('alert').getByText(/The TMDB request limit was reached/u).waitFor()
        await page.locator('.table-row').getByText('Ledger.Show.S01E01.mkv', { exact: true }).waitFor()
        await page.locator('.table-row').getByText('REVIEW', { exact: true }).waitFor()
        await page.locator('.top-actions').getByRole('button', { name: 'Reset', exact: true }).click()
        await page.waitForFunction(async () => !(await window.episort.workspace()).inputSelected)
        await assert.rejects(() => page.evaluate(() => window.episort.scan()), /INPUT_FOLDER_REQUIRED/u)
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
