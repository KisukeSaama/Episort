import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { crc32, deflateSync } from 'node:zlib'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { serverFixture } from './fixtures/sftp-server.ts'

// Long path form: the workspace root is canonical in main, and so are native dialog results.
const root = await realpath(await mkdtemp(path.join(tmpdir(), 'episort-desktop-')))
const config = path.join(root, 'config')
const media = path.join(root, 'workspace')
const input = 'Incoming/Example.Show.S01E02.MKV'
const ignored = 'Incoming/Unselected.S01E05.mp4'
const destination = 'Example Show (2020)/Season 01/Example Show (2020) - S01E02 - Second Episode.MKV'
const failureInput = 'Failure/Example.Show.S01E01.mkv'
// A folder analysed alone is sorted in place: the library goes into the folder itself.
const failureDestination = 'Failure/Example Show (2020)/Season 01/Example Show (2020) - S01E01 - First Episode.mkv'
const film = 'Films/Some.Film.2019.mkv'
let sftp: Awaited<ReturnType<typeof serverFixture>> | null = null

/** A neutral grey PNG, large enough that a browser picking from a srcset still reports a real size. */
function greyPng(width: number, height: number): Buffer {
    const chunk = (type: string, data: Buffer) => {
        const body = Buffer.concat([Buffer.from(type), data])
        const length = Buffer.alloc(4); length.writeUInt32BE(data.length)
        const sum = Buffer.alloc(4); sum.writeUInt32BE(crc32(body))
        return Buffer.concat([length, body, sum])
    }
    const header = Buffer.alloc(13)
    header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8
    const row = Buffer.alloc(width + 1, 0x80); row[0] = 0
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
        chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk('IEND', Buffer.alloc(0))])
}
const fixtureImage = greyPng(500, 750)
const series = { id: 21, name: 'Example Show', first_air_date: '2020-01-01', poster_path: '/fixture-poster.png', backdrop_path: '/fixture-backdrop.png',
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
        response.end(JSON.stringify({ ...series, number_of_seasons: 1, number_of_episodes: 2, episode_groups: { results: [] }, 'season/1': { episodes: [{
            id: 90, season_number: 1, episode_number: 1, name: 'First Episode', air_date: '2020-01-01',
        }, {
            id: 91, season_number: 1, episode_number: 2, name: 'Second Episode', air_date: '2020-01-08', still_path: '/fixture-still.png',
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

try {
    await mkdir(config)
    await mkdir(path.join(media, 'Incoming'), { recursive: true })
    await mkdir(path.join(media, 'Separate'))
    await mkdir(path.join(media, 'Cancel'))
    await mkdir(path.join(media, 'Sequence'))
    await mkdir(path.join(media, 'Failure'))
    await mkdir(path.join(media, 'Orders'))
    await mkdir(path.join(media, 'Quota'))
    await mkdir(path.join(media, 'Films'))
    await mkdir(path.join(media, 'Library'))
    await writeFile(path.join(media, film), 'film fixture')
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
    await writeFile(path.join(config, 'settings.properties'), workspaceSettings + '\nlanguage=en\n')
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address && typeof address !== 'string')
    const executablePath = process.env.EPISORT_EXECUTABLE
    const arguments_ = [
        ...(process.env.EPISORT_ELECTRON_ARGS?.split(' ').filter(Boolean) ?? []),
        'episort://open?volume=Fixture&path=Incoming&file=Example.Show.S01E02.MKV',
    ]
    const env = {
        ...process.env, EPISORT_CONFIG_DIRECTORY: config, EPISORT_SKIP_PROTOCOL_REGISTRATION: '1', EPISORT_DISABLE_UPDATES: '1',
        JANUS_URL: 'http://127.0.0.1:' + address.port, JANUS_APPLICATION_ID: 'fixture-app', JANUS_API_KEY: 'fixture-key',
        // Confirmations are native message boxes a test cannot press: main answers them and records each one asked.
        EPISORT_TEST_DIALOG_ANSWER: 'confirm',
    }
    const started = performance.now()
    const instance = await electron.launch({
        ...(executablePath ? { executablePath, args: arguments_ } : { args: ['.', ...arguments_] }),
        env, timeout: 55_000,
    })
    try {
        const page = await instance.firstWindow()
        // The window opens at 1280 x 800 unless the screen is smaller: CI screens differ (1024 x 768 on Windows), so the
        // page takes that size everywhere and the detail panel sits beside the table, as on a usual screen.
        await page.setViewportSize({ width: 1280, height: 800 })
        const nativePicker = !sftp
        const queueNativeSelection = async (...paths: string[]) => {
            await instance.evaluate(({ dialog }, filePaths) => {
                dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
            }, paths)
        }
        page.setDefaultTimeout(10_000)
        await page.emulateMedia({ reducedMotion: 'no-preference' })
        const errors: string[] = []
        page.on('pageerror', error => errors.push(error.message))
        // Every TMDB image of the fixtures is one neutral grey picture, whatever the size asked for.
        const images: string[] = []
        await page.route(/^https:\/\/image\.tmdb\.org\/t\/p\/w\d+\/fixture-(poster|still|backdrop)\.png$/u, route => {
            images.push(new URL(route.request().url()).pathname)
            return route.fulfill({ contentType: 'image/png', body: fixtureImage })
        })
        const folderLine = page.locator('.folder-line')
        const folderName = page.getByTestId('folder-name')
        // The folder landmark of the sidebar: the whole row opens the folder menu.
        const change = folderLine.locator('.folder-item')
        const rows = page.locator('.page-files .virtual-body .grid-row')
        const fileRow = (name: string) => rows.filter({ has: page.getByRole('button', { name, exact: true }) })
        // Native confirmations answered by main (EPISORT_TEST_DIALOG_ANSWER): the kinds asked so far, and the next answer.
        const askedDialogs = () => instance.evaluate(() => ((globalThis as { episortTestDialogs?: { kind: string }[] }).episortTestDialogs ?? []).map(item => item.kind))
        const answerDialogs = (answer: 'confirm' | 'cancel') => instance.evaluate((_electron, value) => { process.env.EPISORT_TEST_DIALOG_ANSWER = value }, answer)
        const folderMenu = async (item: RegExp) => {
            await change.click()
            await page.getByRole('menuitem', { name: item }).click()
        }
        const selection = page.getByTestId('selection')
        const selectionItems = selection.locator('.selection-item')
        const welcome = page.getByRole('heading', { name: 'Add the videos to sort', exact: true })
        const itemCount = () => page.evaluate(async () => (await window.episort.workspace()).items?.length ?? 0)
        // After a sort the moved files leave the selection; the result stays on screen until a new analysis.
        const clearSelection = async () => {
            if (await itemCount()) {
                await folderMenu(/^Remove all/u)
                await page.waitForFunction(async () => !(await window.episort.workspace()).items?.length)
            } else if (!await welcome.isVisible()) await page.getByRole('button', { name: 'New analysis', exact: true }).first().click()
            await welcome.waitFor()
        }
        // Adds folders or files by their path under the media folder: the system dialog here, the server browser on a server.
        const serverItems = page.getByRole('dialog', { name: 'Add from the server' })
        const browse = async (dialog: typeof serverItems, folders: string[]) => {
            await dialog.waitFor()
            const up = dialog.getByRole('button', { name: 'Parent folder', exact: true })
            while (await up.isEnabled()) await up.click()
            for (const folder of folders) await dialog.getByRole('list', { name: 'Folders and files' }).getByRole('button', { name: folder, exact: true }).click()
        }
        const addItems = async (kind: 'folders' | 'files', names: string[]) => {
            const before = await itemCount()
            if (!sftp) await queueNativeSelection(...names.map(name => path.join(media, name)))
            if (!before) {
                await welcome.waitFor()
                await page.getByRole('button', { name: sftp ? /^Choose on the server/u : kind === 'folders' ? /^Add folders/u : /^Add files/u }).click()
            } else {
                await selection.getByRole('button', { name: /^Add\b/u }).click()
                await page.getByRole('menuitem', { name: sftp ? /^From the server…/u : kind === 'folders' ? /^Folders…/u : /^Video files…/u }).click()
            }
            if (sftp) {
                await browse(serverItems, path.posix.dirname(names[0]!.replaceAll('\\', '/')).split('/').filter(segment => segment !== '.'))
                // A folder's checkbox sits beside the row that opens it; a file's row is its checkbox label.
                for (const name of names) {
                    await serverItems.getByRole('checkbox', { name: kind === 'folders' ? `Select ${path.basename(name)}` : path.basename(name), exact: true }).check()
                }
                await serverItems.getByRole('button', { name: names.length === 1 ? 'Add 1 item' : `Add ${names.length} items`, exact: true }).click()
                await serverItems.waitFor({ state: 'hidden' })
            }
            await page.waitForFunction(count => window.episort.workspace().then(state => state.items?.length === count), before + names.length)
        }
        const analyseButton = selection.getByRole('button', { name: /^Analyse\b/u })
        // A new analysis of one folder: the selection starts empty, and adding the folder analyses it.
        const chooseFolder = async (name: string) => {
            await clearSelection()
            await addItems('folders', [name])
        }
        // The analysis opens on every file in a table; the titles with their posters are the other view.
        const viewSwitch = page.getByRole('radiogroup', { name: 'Show the analysis as' })
        const filesTable = () => page.getByRole('grid', { name: 'Analysed files' }).waitFor()
        const counter = (id: string) => page.locator(`.counter[data-counter="${id}"]`)
        const primary = (name: string | RegExp) => page.locator('.primary-action, .sort-top-actions').getByRole('button', { name })
        // The link names a file: it alone is selected, analysed and sorted in its folder.
        await folderName.getByText('Example.Show.S01E02.MKV', { exact: true }).waitFor()
        console.log(`Workspace available after ${Math.round(performance.now() - started)} ms.`)
        const isolation = await page.evaluate(() => (typeof (window as unknown as { require?: unknown }).require === 'undefined'))
        assert.equal(isolation, true)
        // The sidebar carries Sort, History and Settings; the title bar carries the conventional menubar.
        assert.equal(await page.getByRole('menubar').getByRole('menuitem').count(), 5)
        // Every file is on screen while TMDB answers, under the five numbered steps.
        await filesTable()
        assert.equal(await page.getByRole('navigation', { name: 'Sort steps' }).getByRole('listitem').count(), 5)
        await page.getByText(/TMDB asks Episort to slow down/u).waitFor()
        await fileRow('Example.Show.S01E02.MKV').getByText('Matched', { exact: true }).waitFor()
        await viewSwitch.getByRole('radio', { name: 'Titles', exact: true }).click()
        const groups = page.getByRole('region', { name: 'Series and films found' })
        await groups.getByText(/^Example Show/u).waitFor()
        await page.getByText('1 title ready to sort', { exact: true }).waitFor()
        await page.waitForFunction(() => !!document.querySelector<HTMLImageElement>('.group-list .poster img')?.naturalWidth)
        // Resting on a poster shows it larger beside the list, outside the line; Escape hides it and nothing else.
        await page.locator('.group-list .poster').first().hover()
        const preview = page.locator('.poster-preview.shown')
        await preview.waitFor()
        const previewBox = (await preview.boundingBox())!
        const groupsBox = (await page.locator('.group-list').boundingBox())!
        assert(previewBox.x >= groupsBox.x + groupsBox.width || previewBox.x + previewBox.width <= groupsBox.x || previewBox.y >= groupsBox.y + 88,
            'the preview never covers the line it shows')
        assert.equal(await preview.getAttribute('aria-hidden'), 'true')
        await page.keyboard.press('Escape')
        await preview.waitFor({ state: 'hidden' })
        await groups.waitFor()
        // Posters ask TMDB for widths sized to their box, never the wide backdrop size.
        assert(images.length > 0 && images.every(image => !/\/w780\/fixture-poster/u.test(image)), images.join(', '))
        await viewSwitch.getByRole('radio', { name: 'Files', exact: true }).click()
        await filesTable()
        await fileRow('Example.Show.S01E02.MKV').waitFor()
        await assert.rejects(() => page.evaluate(() => window.episort.execute('nonexistent')), /PLAN_NOT_VALIDATED/u)
        assert.equal(await rows.count(), 1)
        // Current name, new name and status are always there; the parts of the name show as far as they fit.
        const baseColumns = await page.getByRole('grid', { name: 'Analysed files' }).getByRole('columnheader').count()
        for (const name of ['Current name', 'Proposed name', 'Status']) await page.getByRole('columnheader', { name, exact: true }).waitFor()
        assert.equal(await page.locator('.page-files .virtual').evaluate(table => table.getAnimations({ subtree: true }).length), 0)
        await fileRow('Example.Show.S01E02.MKV').getByText('Example Show (2020) - S01E02 - Second Episode.MKV', { exact: true }).waitFor()
        const columnHandle = page.getByRole('separator', { name: 'Resize Current name', exact: true })
        const header = page.getByRole('columnheader', { name: 'Current name', exact: true })
        const cell = rows.first().getByRole('gridcell').nth(1)
        const handle = (await columnHandle.boundingBox())!
        const originalWidth = (await header.boundingBox())!.width
        // Column widths are whole pixels once set; the width left over is not always.
        const near = (value: number, expected: number) => assert(Math.abs(value - expected) < 1, `${value} instead of ${expected}`)
        await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
        await page.mouse.down()
        await page.mouse.move(handle.x + handle.width / 2 + 60, handle.y + handle.height / 2, { steps: 4 })
        await page.mouse.up()
        near((await header.boundingBox())!.width, originalWidth + 60)
        near((await cell.boundingBox())!.width, originalWidth + 60)
        // The keyboard resizes too: 16 px a press on the column edge, and Ctrl+arrows on a focused header.
        await columnHandle.press('ArrowLeft')
        near((await header.boundingBox())!.width, originalWidth + 44)
        // One Tab stop for the table: the grid itself, its rows reached with the arrows; Ctrl+A selects, Ctrl+C copies the paths.
        const filesGrid = page.getByRole('grid', { name: 'Analysed files' })
        await filesGrid.focus()
        await page.keyboard.press('Home')
        assert.equal(await filesGrid.getAttribute('aria-activedescendant'), await rows.first().getAttribute('id'))
        await page.keyboard.press('ControlOrMeta+a')
        await page.getByText('1 file selected', { exact: true }).waitFor()
        assert.equal(await rows.first().getAttribute('aria-selected'), 'true')
        await instance.evaluate(({ clipboard }) => clipboard.writeText(''))
        await page.keyboard.press('ControlOrMeta+c')
        await page.waitForFunction(() => document.querySelector('.toast'))
        // Main writes the absolute path (the page only knows paths relative to the analysed folder).
        await page.getByText('Path copied.', { exact: true }).waitFor()
        const copied = await instance.evaluate(({ clipboard }) => clipboard.readText())
        assert.match(copied, /Example\.Show\.S01E02\.MKV$/u)
        assert.ok(sftp ? copied.startsWith('/') : path.isAbsolute(copied), copied)
        // Escape clears the selection and keeps the table open.
        await page.keyboard.press('Escape')
        await page.getByText('1 file selected', { exact: true }).waitFor({ state: 'hidden' })
        await filesGrid.waitFor()
        // The header menu chooses the columns and resets the view.
        await page.getByRole('columnheader', { name: 'Status', exact: true }).click({ button: 'right' })
        await page.getByRole('menuitemcheckbox', { name: 'Folder' }).click()
        await filesGrid.getByRole('columnheader', { name: 'Folder', exact: true }).waitFor()
        await page.getByRole('columnheader', { name: 'Status', exact: true }).click({ button: 'right' })
        await page.getByRole('menuitem', { name: 'Reset the view' }).click()
        await filesGrid.getByRole('columnheader', { name: 'Folder', exact: true }).waitFor({ state: 'hidden' })
        assert.equal(await filesGrid.getByRole('columnheader').count(), baseColumns)
        near((await header.boundingBox())!.width, originalWidth)
        // A counter shows the files it counts; Total shows them all again.
        await counter('matched').click()
        assert.equal(await rows.count(), 1)
        await counter('ignored').click()
        await page.getByRole('button', { name: 'Clear the filter', exact: true }).waitFor()
        assert.equal(await rows.count(), 0)
        await counter('total').click()
        assert.equal(await counter('total').getAttribute('aria-pressed'), 'true')
        // The detail panel is there before any row is chosen.
        const sheet = page.getByRole('complementary', { name: 'File details' })
        await fileRow('Example.Show.S01E02.MKV').getByRole('button', { name: 'Example.Show.S01E02.MKV', exact: true }).click()
        await page.waitForFunction(() => !!document.querySelector<HTMLImageElement>('.sheet .poster img')?.naturalWidth)
        // The episode the file is, as TMDB shows it: its still, code and title.
        await page.waitForFunction(() => !!document.querySelector<HTMLImageElement>('.sheet .episode-card .still img')?.naturalWidth)
        await sheet.locator('.episode-card').getByText('S01E02', { exact: true }).waitFor()
        const localFileActions = async (name: string, absolute: string) => {
            // The system player and the file manager are replaced: the test only checks what they are asked to open.
            await instance.evaluate(({ shell }) => {
                const asked: string[] = []
                Object.assign(globalThis, { asked })
                shell.openPath = async file => { asked.push('play ' + file); return '' }
                shell.showItemInFolder = file => { asked.push('show ' + file) }
            })
            const asked = () => instance.evaluate(() => (globalThis as unknown as { asked: string[] }).asked)
            const reach = async (count: number) => { while ((await asked()).length < count) await page.waitForTimeout(20) }
            const row = fileRow(name)
            await row.getByRole('button', { name, exact: true }).click()
            await sheet.getByRole('button', { name: 'Play', exact: true }).click()
            await reach(1)
            await sheet.getByRole('button', { name: 'Show in folder', exact: true }).click()
            await reach(2)
            await row.click({ button: 'right' })
            await page.getByRole('menuitem', { name: /^Play/u }).click()
            await reach(3)
            await row.click({ button: 'right' })
            await page.getByRole('menuitem', { name: /^Show in folder/u }).click()
            await reach(4)
            await row.getByRole('button', { name, exact: true }).dblclick()
            await reach(5)
            assert.deepEqual(await asked(), ['play', 'show', 'play', 'show', 'play'].map(action => `${action} ${absolute}`))
        }
        if (!sftp) await localFileActions('Example.Show.S01E02.MKV', await realpath(path.join(media, 'Incoming', 'Example.Show.S01E02.MKV')))
        else {
            // A server's video is streamed: the player gets a playlist whose address serves the very file.
            await instance.evaluate(({ shell }) => { shell.openPath = async file => { Object.assign(globalThis, { played: file }); return '' } })
            await sheet.getByRole('button', { name: 'Play', exact: true }).click()
            const played = () => instance.evaluate(() => (globalThis as unknown as { played?: string }).played ?? '')
            while (!await played()) await page.waitForTimeout(20)
            const address = (await readFile(await played(), 'utf8')).trim().split('\n').at(-1)!
            const original = await readFile(path.join(media, 'Incoming', 'Example.Show.S01E02.MKV'))
            assert.ok(Buffer.from(await (await fetch(address)).arrayBuffer()).equals(original))
            assert.equal(await sheet.getByRole('button', { name: 'Show in folder', exact: true }).isDisabled(), true)
        }
        const originalViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
        await page.setViewportSize({ width: 720, height: 560 })
        assert(await page.getByRole('button', { name: 'Analyse again' }).isVisible())
        assert(await page.locator('.content').evaluate(main => main.scrollWidth <= main.clientWidth))
        // Narrow, the least useful columns give way before the file name is squeezed.
        assert(((await page.getByRole('columnheader', { name: 'Current name', exact: true }).boundingBox())?.width ?? 0) >= 140)
        await page.getByRole('columnheader', { name: 'Status', exact: true }).waitFor()
        await sheet.getByRole('button', { name: 'Search TMDB', exact: true }).click()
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
        await change.click()
        await page.getByRole('menu', { name: 'Selection menu' }).waitFor()
        assert.equal(await page.locator('.menu-panel').evaluate(panel => getComputedStyle(panel).animationName), 'fade-in')
        await page.keyboard.press('Escape')
        assert.equal(await page.locator('.menu-panel').count(), 0)
        assert.equal(await change.evaluate(button => button === document.activeElement), true)
        // Keyboard shortcuts and About are small windows of their own, one of each, closed by Escape (desktop/main/panels.ts).
        const panelWindow = async (open: () => Promise<void>, heading: string) => {
            const before = instance.windows().length
            const opened = instance.waitForEvent('window')
            await open()
            const panel = await opened
            await panel.getByText(heading, { exact: true }).first().waitFor()
            assert.equal(await panel.evaluate(() => typeof (window as unknown as { episort?: unknown }).episort), 'undefined')
            // Asked again while open: the same window comes forward, no second one.
            await open()
            await page.waitForTimeout(200)
            assert.equal(instance.windows().length, before + 1)
            return panel
        }
        const shortcutsWindow = await panelWindow(() => page.keyboard.press('F1'), 'Keyboard shortcuts')
        await shortcutsWindow.getByText('In tables', { exact: true }).waitFor()
        await shortcutsWindow.getByText('Copy the paths of the selection', { exact: true }).waitFor()
        const shortcutsClosed = shortcutsWindow.waitForEvent('close')
        // The window closes between the key down and the key up.
        void shortcutsWindow.keyboard.press('Escape').catch(() => {})
        await shortcutsClosed
        // macOS shows the system About panel instead of a window of the app (desktop/main/panels.ts): nothing to drive there.
        if (process.platform !== 'darwin') {
            const aboutWindow = await panelWindow(async () => {
                await page.getByRole('menubar').getByRole('menuitem', { name: 'Help' }).click()
                await page.getByRole('menuitem', { name: /^About Episort/u }).click()
            }, 'About Episort')
            await aboutWindow.getByText(/^Version \d+\.\d+\.\d+/u).waitFor()
            await aboutWindow.getByText('This product uses the TMDB API but is not endorsed or certified by TMDB.', { exact: true }).waitFor()
            const aboutClosed = aboutWindow.waitForEvent('close')
            void aboutWindow.keyboard.press('Escape').catch(() => {})
            await aboutClosed
        }
        const panelTimes = await instance.evaluate(() => (globalThis as { episortTestPanels?: { kind: string; milliseconds: number }[] }).episortTestPanels ?? [])
        // Development runs and the packaged smoke twin expose the measures (desktop/main/test-seams.ts); release builds do not.
        assert.deepEqual(panelTimes.map(item => item.kind), process.platform === 'darwin' ? ['shortcuts'] : ['shortcuts', 'about'])
        if (panelTimes.length) console.log(`Small windows shown in ${panelTimes.map(item => `${item.kind} ${item.milliseconds} ms`).join(', ')}.`)
        await page.emulateMedia({ reducedMotion: 'reduce' })
        await change.click()
        assert.equal(await page.locator('.menu-panel').evaluate(panel => getComputedStyle(panel).animationName), 'none')
        await page.keyboard.press('Escape')
        await page.emulateMedia({ reducedMotion: 'no-preference' })
        const scanScreenshot = process.env.EPISORT_SCAN_SCREENSHOT
        if (scanScreenshot) await page.screenshot({ path: scanScreenshot })
        await fileRow('Example.Show.S01E02.MKV').getByText('Matched', { exact: true }).waitFor()
        await primary('Confirm and see the plan').click()
        // From the table, the plan opens on every exact path; its summary reads one line per season; a single line opens on its exact files.
        await page.getByText('1 file will be sorted', { exact: true }).waitFor()
        await page.locator('.plan-table .virtual-body .grid-row').getByText(/Second Episode\.MKV$/u).waitFor()
        await page.getByRole('button', { name: 'Back to the summary', exact: true }).click()
        await page.getByRole('button', { name: /^Season 1\b/u }).first().waitFor()
        await page.locator('.plan-file').getByText(/Second Episode\.MKV$/u).waitFor()
        await page.locator('.before-after').getByText(/Incoming.Example\.Show\.S01E02\.MKV$/u).waitFor()
        assert.equal(await readFile(path.join(media, input), 'utf8'), 'media fixture')
        await assert.rejects(() => readFile(path.join(media, destination)))
        const screenshot = process.env.EPISORT_SCREENSHOT
        if (screenshot) await page.screenshot({ path: screenshot })
        await primary('Start sorting').click()
        await page.getByRole('heading', { name: '1 file sorted', exact: true }).first().waitFor()
        await page.getByRole('region', { name: 'What was sorted' }).getByText('Example Show (2020)', { exact: true }).waitFor()
        await page.getByText(/^It is renamed and sorted( into .+)?\.$/u).first().waitFor()
        assert.equal(await readFile(path.join(media, destination), 'utf8'), 'media fixture')
        assert.equal(await readFile(path.join(media, ignored), 'utf8'), 'unselected fixture')
        const resultScreenshot = process.env.EPISORT_RESULT_SCREENSHOT
        if (resultScreenshot) await page.screenshot({ path: resultScreenshot })
        if (executablePath) {
            // A second launch hands its link to this window: the file it names becomes the selection, under the starting folder.
            await clearSelection()
            const secondary = spawn(executablePath, [
                ...(process.env.EPISORT_ELECTRON_ARGS?.split(' ').filter(Boolean) ?? []),
                'episort://open?volume=Fixture&path=Incoming&file=Unselected.S01E05.mp4',
            ], { env, windowsHide: true, stdio: 'ignore' })
            const exited = once(secondary, 'exit')
            await folderName.getByText('Unselected.S01E05.mp4', { exact: true }).waitFor({ timeout: 65_000 })
            const [exitCode] = await exited
            assert.equal(exitCode, 0)
            await fileRow('Unselected.S01E05.mp4').waitFor()
            await page.waitForFunction(() => document.querySelectorAll('.page-files .virtual-body .grid-row').length === 1)
        }
        if (nativePicker) {
            // Any other folder can be analysed (no imposed root); a run made in the first folder still restores there.
            const other = path.join(root, 'Elsewhere')
            await mkdir(other, { recursive: true })
            await clearSelection()
            await queueNativeSelection(other)
            await page.getByRole('button', { name: /^Add folders/u }).click()
            await folderName.getByText('Elsewhere', { exact: true }).waitFor()
        }
        await page.locator('.sidebar-nav').getByRole('button', { name: /^History/u }).click()
        const entry = page.locator('.timeline-entry').filter({ hasText: '1 file sorted' })
        await entry.getByText('Example Show (2020)', { exact: true }).waitFor()
        await entry.getByRole('button', { name: 'Restore · Example Show (2020)', exact: true }).click()
        await page.getByText('1 file will go back where it was', { exact: true }).waitFor()
        await primary('Restore').click()
        await page.getByRole('heading', { name: 'Files restored', exact: true }).first().waitFor()
        assert.equal(await readFile(path.join(media, input), 'utf8'), 'media fixture')
        await page.getByRole('button', { name: 'Back to history', exact: true }).first().click()
        // Clearing the history asks first, in a native message box worded by main. Cancelled: the history stays.
        await answerDialogs('cancel')
        const askedBefore = (await askedDialogs()).length
        await page.getByRole('button', { name: 'Clear history', exact: true }).click()
        await instance.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)))
        assert.deepEqual((await askedDialogs()).slice(askedBefore), ['clear-history'])
        await entry.waitFor()
        assert.ok((await page.evaluate(() => window.episort.history())).length > 0)
        await answerDialogs('confirm')
        await page.locator('.sidebar-nav').getByRole('button', { name: /^Sort/u }).click()
        await chooseFolder('Failure')
        await primary('Confirm and see the plan').click()
        // A plan of one line opens on its files; with more lines, the season line opens them.
        const seasonLine = page.getByRole('button', { name: /^Season 1\b/u }).first()
        if (await seasonLine.getAttribute('aria-expanded') !== 'true') await seasonLine.click()
        await page.locator('.plan-file').getByText('Example Show (2020) - S01E01 - First Episode.mkv', { exact: true }).waitFor()
        await mkdir(path.dirname(path.join(media, failureDestination)), { recursive: true })
        await writeFile(path.join(media, failureDestination), 'file added after review')
        await primary('Start sorting').click()
        await page.getByRole('heading', { name: 'Sort stopped', exact: true }).first().waitFor()
        // Stopped before the first move: the file is named, with where it was going.
        const blocked = page.getByTestId('blocked')
        await blocked.getByText(/(^|[\\/])Example\.Show\.S01E01\.mkv$/u).first().waitFor()
        await blocked.getByText(/^Destination: (Failure.)?Example Show \(2020\).Season 01.Example Show \(2020\) - S01E01 - First Episode\.mkv$/u).waitFor()
        await page.getByRole('button', { name: 'Review and resume' }).first().waitFor()
        assert.equal(await readFile(path.join(media, failureInput), 'utf8'), 'original file')
        assert.equal(await readFile(path.join(media, failureDestination), 'utf8'), 'file added after review')
        await rm(path.join(media, failureDestination))
        // A selection mixes folders and files from anywhere. Choosing starts the analysis; its first step stays one click away.
        await clearSelection()
        await addItems('folders', ['Separate', 'Films'])
        await fileRow('Other.Show.S02E03.mkv').waitFor()
        await page.getByRole('navigation', { name: 'Sort steps' }).getByRole('button', { name: /Selection$/u }).click()
        await selection.waitFor()
        await addItems('files', [ignored])
        assert.equal(await selectionItems.count(), 3)
        await page.getByRole('heading', { name: '2 folders and 1 file to analyse', exact: true }).waitFor()
        const separate = selectionItems.filter({ hasText: 'Separate' })
        await separate.hover()
        await separate.getByRole('button', { name: 'Remove Separate', exact: true }).click()
        await page.waitForFunction(() => window.episort.workspace().then(state => state.items?.length === 2))
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="selection"] .selection-item').length === 2)
        // The library goes where the user says; by default, into the folder holding every item.
        const destinationLine = page.getByTestId('destination')
        await destinationLine.getByText('(default)', { exact: true }).waitFor()
        if (sftp) {
            await destinationLine.getByRole('button', { name: /^Change…/u }).click()
            const destinationDialog = page.getByRole('dialog', { name: 'Choose where to sort' })
            await browse(destinationDialog, ['Library'])
            await destinationDialog.getByRole('button', { name: 'Sort into this folder', exact: true }).click()
            await destinationDialog.waitFor({ state: 'hidden' })
        } else {
            await queueNativeSelection(path.join(media, 'Library'))
            await destinationLine.getByRole('button', { name: /^Change…/u }).click()
        }
        await destinationLine.getByText('Library', { exact: true }).waitFor()
        assert.equal(await destinationLine.getByText('(default)', { exact: true }).count(), 0)
        const refused = await page.evaluate(kind => window.episort.addItems(['Incoming/../..'], kind), sftp ? 'sftp' as const : 'local' as const)
        assert.deepEqual(refused.refused.map(item => item.error), ['UNSAFE_PATH'])
        // Series and films are analysed together, told apart in one calm line: leaving one kind out is one click.
        await analyseButton.click()
        const mixed = page.getByTestId('mixed-kinds')
        await mixed.waitFor()
        await fileRow('Unselected.S01E05.mp4').waitFor()
        await fileRow('Some.Film.2019.mkv').waitFor()
        // Titles to settle are asked one at a time on demand, then the table comes back by itself.
        const toSettle = page.getByTestId('to-settle')
        await toSettle.getByRole('button', { name: 'Resolve now' }).click()
        await page.getByRole('button', { name: 'Skip for now', exact: true }).waitFor()
        while (await page.getByRole('button', { name: 'Skip for now', exact: true }).isVisible()) await page.getByRole('button', { name: 'Skip for now', exact: true }).click()
        await filesTable()
        await toSettle.waitFor()
        await mixed.getByRole('button', { name: 'Leave the films out' }).click()
        await mixed.waitFor({ state: 'hidden' })
        assert.equal(await counter('ignored').locator('.counter-value').textContent(), '1')
        // An item added to an analysis keeps what was already corrected.
        if (!sftp) {
            await queueNativeSelection(path.join(media, 'Sequence'))
            await page.locator('.sort-top-actions').getByRole('button', { name: /^Add\b/u }).click()
            await page.getByRole('menuitem', { name: /^Folders…/u }).click()
            await fileRow('Example.Show.S01E05.mkv').waitFor()
            assert.equal(await counter('ignored').locator('.counter-value').textContent(), '1')
        }
        assert.equal(await readFile(path.join(media, film), 'utf8'), 'film fixture')
        assert.equal(await readFile(path.join(media, ignored), 'utf8'), 'unselected fixture')
        await chooseFolder('Separate')
        await fileRow('Other.Show.S02E03.mkv').waitFor()
        assert.equal(await rows.count(), 1)
        // Any folder may be analysed, but a path from the page is still untrusted: relative or dotted paths are refused.
        await assert.rejects(() => page.evaluate(() => window.episort.analyseFolder('Incoming/../..', 'local')), /UNSAFE_PATH/u)
        if (sftp) {
            // A connected server never locks out this computer: local folders replace the server's, and the session stays open.
            await queueNativeSelection(path.join(media, 'Sequence'))
            await page.locator('.sort-top-actions').getByRole('button', { name: /^Add\b/u }).click()
            await page.getByRole('menuitem', { name: /^Replace with local folders…/u }).click()
            await fileRow('Example.Show.S01E05.mkv').waitFor()
            const localState = await page.evaluate(() => window.episort.workspace())
            assert.equal(localState.kind, 'local')
            assert.ok(localState.connection, 'the session stays open')
            await localFileActions('Example.Show.S01E05.mkv', await realpath(path.join(media, 'Sequence', 'Example.Show.S01E05.mkv')))
        }
        await chooseFolder('Cancel')
        const tmdbProgress = page.getByRole('progressbar', { name: 'Looking up TMDB…' })
        await tmdbProgress.waitFor()
        assert.equal(await tmdbProgress.getAttribute('aria-valuenow'), '0')
        assert.match(await tmdbProgress.locator('.progress-fill').evaluate(fill => getComputedStyle(fill).transitionProperty), /transform/u)
        await page.keyboard.press('Escape')
        await tmdbProgress.waitFor({ state: 'hidden' })
        await fileRow('Cancel.Show.S01E01.mkv').waitFor()
        assert.equal(await rows.count(), 1)
        await chooseFolder('Sequence')
        await fileRow('Example.Show.S01E05.mkv').getByText(/Example Show (?:\(2020\) )?- S01E05/u).waitFor()
        // Shift+arrows select a range from the focused row; Escape clears it.
        await page.getByRole('grid', { name: 'Analysed files' }).focus()
        await page.keyboard.press('Home')
        await page.keyboard.press('Shift+ArrowDown')
        await page.getByText('2 files selected', { exact: true }).waitFor()
        await page.keyboard.press('Escape')
        await page.getByText('2 files selected', { exact: true }).waitFor({ state: 'hidden' })
        await page.getByRole('checkbox', { name: 'Select all visible files' }).check()
        const otherGroup = page.getByRole('checkbox', { name: 'Select Unselected.S01E07.mkv', exact: true })
        await otherGroup.uncheck()
        const firstRow = fileRow('Example.Show.S01E05.mkv')
        await firstRow.getByRole('button', { name: 'Example.Show.S01E05.mkv', exact: true }).click()
        const firstEpisode = sheet.getByLabel('First episode for the selected files')
        await firstEpisode.selectOption('91')
        const assignSequence = sheet.getByRole('button', { name: /Assign 2 consecutive episodes/u })
        assert(await assignSequence.isDisabled())
        await firstEpisode.selectOption('90')
        await otherGroup.check()
        await firstEpisode.selectOption('90')
        await sheet.getByRole('button', { name: /Assign 3 consecutive episodes/u }).click()
        // Files of several groups: a native question, its default answer being this group only.
        await firstRow.getByText('Example Show (2020) - S01E01 - First Episode.mkv', { exact: true }).waitFor()
        assert.ok((await askedDialogs()).includes('apply-scope'))
        await fileRow('Example.Show.S01E06.mkv').getByText('Example Show (2020) - S01E02 - Second Episode.mkv', { exact: true }).waitFor()
        await chooseFolder('Orders')
        const seasonOne = fileRow('Orchard.Show.S01E01.mkv')
        const seasonTwo = fileRow('Orchard.Show.S02E01.mkv')
        await seasonOne.getByText('Orchard Show - S01E01 - First Aired.mkv', { exact: true }).waitFor()
        await seasonTwo.getByRole('checkbox').check()
        await seasonTwo.getByRole('button', { name: 'Orchard.Show.S02E01.mkv', exact: true }).click()
        const episodeOrder = sheet.getByLabel('Episode order')
        await episodeOrder.selectOption('alternate-dvd')
        await seasonTwo.getByText('Orchard Show - S02E01 - Second Aired.mkv', { exact: true }).waitFor()
        await sheet.getByRole('button', { name: 'Apply to the selected file (1)', exact: true }).click()
        await seasonTwo.getByText('Orchard Show - S02E01 - Second DVD.mkv', { exact: true }).waitFor()
        await seasonOne.getByText('Orchard Show - S01E01 - First Aired.mkv', { exact: true }).waitFor()
        await primary('Confirm and see the plan').click()
        await page.getByRole('button', { name: 'See every file as a list', exact: true }).click()
        const planRows = page.locator('.plan-table .virtual-body .grid-row')
        await planRows.getByText(/First Aired\.mkv$/u).waitFor()
        await planRows.getByText(/Second DVD\.mkv$/u).waitFor()
        // The plan table filters without changing what the sort will do, and acts on its selection.
        const planCount = page.getByTestId('plan-count')
        assert.equal(await planCount.textContent(), '2')
        const planSearch = page.getByRole('searchbox', { name: 'Search a path' })
        await planSearch.fill('second dvd')
        await page.waitForFunction(() => document.querySelector('[data-testid="plan-count"]')?.textContent === '1 of 2')
        await page.getByText('Filter active', { exact: true }).waitFor()
        await planSearch.press('Escape')
        await page.waitForFunction(() => document.querySelector('[data-testid="plan-count"]')?.textContent === '2')
        await planRows.filter({ hasText: 'Second DVD' }).click({ button: 'right' })
        await page.getByRole('menuitem', { name: /^Copy the path/u }).waitFor()
        await page.getByRole('menuitem', { name: /^Leave out/u }).waitFor()
        await page.keyboard.press('Escape')
        await planRows.filter({ hasText: 'Second DVD' }).click({ modifiers: ['ControlOrMeta'] })
        await page.getByText('1 step selected', { exact: true }).waitFor()
        await page.getByRole('toolbar', { name: 'Act on the selected steps' }).getByRole('button', { name: /^Leave out \(1\)/u }).click()
        const leftOut = planRows.filter({ hasText: 'Left out' })
        await leftOut.waitFor()
        await leftOut.click({ modifiers: ['ControlOrMeta'] })
        await page.getByRole('toolbar', { name: 'Act on the selected steps' }).getByRole('button', { name: /^Put back \(1\)/u }).click()
        await planRows.getByText(/Second DVD\.mkv$/u).waitFor()
        await leftOut.waitFor({ state: 'hidden' })
        assert.equal(await readFile(path.join(media, 'Orders', 'Orchard.Show.S02E01.mkv'), 'utf8'), 'episode order fixture')
        await page.getByRole('navigation', { name: 'Sort steps' }).getByRole('button', { name: /Matches$/u }).click()
        await filesTable()
        await seasonTwo.getByRole('checkbox').uncheck()
        await seasonTwo.getByRole('button', { name: 'Orchard.Show.S02E01.mkv', exact: true }).click()
        await sheet.getByRole('button', { name: 'Apply to this group (2 files)', exact: true }).click()
        await seasonOne.getByText('Orchard Show - S01E01 - First DVD.mkv', { exact: true }).waitFor()
        await seasonTwo.getByText('Orchard Show - S02E01 - Second DVD.mkv', { exact: true }).waitFor()
        await chooseFolder('Quota')
        await fileRow('Ledger.Show.S01E01.mkv').waitFor()
        await page.locator('.alert').getByText(/Too many TMDB requests/u).waitFor()
        await fileRow('Ledger.Show.S01E01.mkv').getByText('To review', { exact: true }).waitFor()
        await clearSelection()
        await assert.rejects(() => page.evaluate(() => window.episort.scan()), /INPUT_FOLDER_REQUIRED/u)
        await page.emulateMedia({ colorScheme: 'dark' })
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
        await page.emulateMedia({ colorScheme: 'light' })
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
        await page.locator('.sidebar').getByRole('button', { name: /^Settings/u }).click()
        await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
        assert.equal(await page.getByText(/portable/iu).count(), 0)
        await page.getByRole('radio', { name: 'Français', exact: true }).click()
        await page.waitForFunction(() => document.documentElement.lang === 'fr')
        await page.getByRole('heading', { name: 'Paramètres', exact: true }).waitFor()
        assert.equal(await page.getByLabel(/^Thème/u).count(), 0)
        assert.deepEqual(errors, [])
        assert.equal((await page.evaluate(() => window.episort.preferences())).language, 'fr')
    } catch (error) {
        const page = await instance.firstWindow()
        console.error((await page.locator('body').innerText()).slice(0, 900))
        throw error
    } finally { await instance.close() }
    assert.equal(JSON.parse(await readFile(path.join(config, 'desktop-settings.json'), 'utf8')).language, 'fr')
    console.log(`Verified ${process.platform}, ${sftp ? 'remembered SFTP workspace' : 'local workspace'}: deep link, isolated bridge, mixed selection, destination, workbench, Janus, both approvals, move, rollback, language persistence and OS theme.`)
} finally {
    server.closeAllConnections()
    server.close()
    if (sftp) await new Promise<void>(resolve => sftp?.server.close(() => resolve()))
    await rm(root, { force: true, recursive: true })
}
