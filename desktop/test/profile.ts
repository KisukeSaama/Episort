import { _electron as electron } from 'playwright'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

const temporary = await mkdtemp(path.join(tmpdir(), 'episort-profile-'))
const fixture = path.join(temporary, 'media')
const artifacts = path.resolve(process.env.EPISORT_PROFILE_OUT || 'artifacts/profile')
const size = Number(process.env.EPISORT_PROFILE_FILES ?? 12000)
const runs = Number(process.env.EPISORT_PROFILE_RUNS ?? 3)
const args = process.env.EPISORT_ELECTRON_ARGS?.split(' ').filter(Boolean) ?? []
await mkdir(fixture)
await mkdir(artifacts, { recursive: true })
const executablePath = process.env.EPISORT_EXECUTABLE
const renderer = path.resolve('dist/renderer')
const janus = createServer((_request, reply) => {
    reply.setHeader('content-type', 'application/json')
    reply.end('{"results":[]}')
})
await new Promise<void>(resolve => janus.listen(0, '127.0.0.1', resolve))
const address = janus.address()
assert(address && typeof address !== 'string')

function percentile(samples: number[], p: number): number {
    const sorted = [...samples].sort((a, b) => a - b)
    return Number((sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0).toFixed(1))
}

try {
    for (let group = 0; group < Math.ceil(size / 200); group++) {
        const directory = path.join(fixture, 'Group ' + group)
        await mkdir(directory)
        await Promise.all(Array.from({ length: Math.min(200, size - group * 200) }, (_, index) =>
            writeFile(path.join(directory, `Show.${group}.S01E${String(index + 1).padStart(3, '0')}.1080p.mkv`), ''),
        ))
    }
    const sample = []
    for (let iteration = 0; iteration < runs; iteration++) {
        const profile = path.join(temporary, 'profile-' + iteration)
        await mkdir(profile)
        await writeFile(path.join(profile, 'settings.properties'), 'workspaceDirectory=' + fixture.replaceAll('\\', '\\\\') + '\n')
        const start = performance.now()
        const instance = await electron.launch({
            ...(executablePath ? { executablePath, args } : { args: ['.', ...args] }),
            env: { ...process.env, EPISORT_CONFIG_DIRECTORY: profile, EPISORT_SKIP_PROTOCOL_REGISTRATION: '1', EPISORT_DISABLE_UPDATES: '1',
                JANUS_URL: 'http://127.0.0.1:' + address.port, JANUS_APPLICATION_ID: 'fixture-app', JANUS_API_KEY: 'fixture-key' },
        })
        try {
            const page = await instance.firstWindow()
            const errors: string[] = []
            page.on('pageerror', error => errors.push(error.message))
            const load = page.getByTestId('start-analysis')
            await load.waitFor({ timeout: 15_000 })
            await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('.workspace-chip')?.disabled)
            const startupMs = Math.round(performance.now() - start)
            const memory = () => instance.evaluate(async ({ app }) => {
                const metrics = app.getAppMetrics()
                return { mainMiB: Math.round((metrics.find(item => item.pid === process.pid)?.memory.workingSetSize ?? 0) / 1024),
                    totalMiB: Math.round(metrics.reduce((total, item) => total + item.memory.workingSetSize, 0) / 1024) }
            })
            await page.evaluate(() => document.fonts.ready)
            const idle = await memory()
            const devtools = await page.context().newCDPSession(page)
            if (iteration === 0) {
                await devtools.send('Profiler.enable'); await devtools.send('Profiler.start')
            }
            const sampler = page.evaluate(() => {
                const values: number[] = []
                let previous = performance.now()
                let stop = false
                function frame(now: number) {
                    if (stop) return
                    if (now >= previous) values.push(now - previous)
                    previous = now
                    requestAnimationFrame(frame)
                }
                requestAnimationFrame(frame)
                const root = document.documentElement as HTMLElement & { finishFrameProbe?: () => number[] }
                root.finishFrameProbe = () => { stop = true; return values }
            })
            await sampler
            const scanStart = performance.now()
            await load.click()
            let peakMiB = idle.totalMiB
            const timer = setInterval(() => {
                void memory().then(reading => { peakMiB = Math.max(peakMiB, reading.totalMiB) }).catch(() => {})
            }, 100)
            // The analysis lands on the files table, live while TMDB answers.
            const total = page.getByTestId('files-total')
            try { await total.waitFor({ state: 'visible', timeout: 30_000 })
            } finally { clearInterval(timer) }
            const scanMs = Math.round(performance.now() - scanStart)
            const scanFrames = await page.evaluate(() => (document.documentElement as HTMLElement & { finishFrameProbe: () => number[] }).finishFrameProbe())
            const renderedTotal = await total.textContent()
            assert.equal(renderedTotal?.replace(/\D/gu, ''), String(size))
            const scroll = async (node: HTMLElement) => {
                const samples: number[] = []
                let last = performance.now()
                for (let frame = 0; frame < 60; frame++) {
                    await new Promise<void>(resolve => requestAnimationFrame(now => {
                        if (now >= last) samples.push(now - last)
                        last = now
                        node.scrollTop = (node.scrollHeight - node.clientHeight) * frame / 59
                        resolve()
                    }))
                }
                return samples
            }
            await page.getByRole('radio', { name: 'Titles', exact: true }).click()
            await page.locator('.page-files').waitFor({ state: 'detached' })
            const groupList = page.locator('.group-list .virtual')
            const groupScrolling = await groupList.count() ? await groupList.evaluate(scroll) : []
            await page.getByRole('radio', { name: 'Files', exact: true }).click()
            const rows = page.locator('.page-files .virtual-body .grid-row')
            await rows.first().waitFor({ state: 'visible' })
            const visible = await rows.count()
            assert(visible < 60 && visible > 0, 'the inventory should render only visible rows')
            const scrolling = await page.locator('.page-files .virtual').evaluate(async node => {
                const samples: number[] = []
                let last = performance.now()
                for (let frame = 0; frame < 60; frame++) {
                    await new Promise<void>(resolve => requestAnimationFrame(now => {
                        if (now >= last) samples.push(now - last)
                        last = now
                        node.scrollTop = (node.scrollHeight - node.clientHeight) * frame / 59
                        resolve()
                    }))
                }
                return samples
            })
            if (iteration === 0) {
                const profile = await devtools.send('Profiler.stop')
                await writeFile(path.join(artifacts, 'renderer.cpuprofile'), JSON.stringify(profile.profile))
            }
            const loaded = await memory()
            assert.deepEqual(errors, [])
            const entry = {
                startupMs, scanMs, idle, loaded, peakMiB, visible,
                scanFrameP95Ms: percentile(scanFrames, .95), scanFrameMaxMs: percentile(scanFrames, 1),
                scanFrameCount: scanFrames.length, scrollFrameP95Ms: percentile(scrolling, .95), scrollFrameMaxMs: percentile(scrolling, 1),
                groupScrollFrameP95Ms: percentile(groupScrolling, .95),
            }
            sample.push(entry)
            console.log(JSON.stringify(entry))
        } finally { await instance.close() }
    }
    const assets = await import('node:fs/promises').then(fs => fs.readdir(path.join(renderer, 'assets')))
    const javascript = assets.find(name => /^index.*\.js$/u.test(name))
    await writeFile(path.join(artifacts, 'results.json'), JSON.stringify({
        platform: process.platform, size, serial: process.env.EPISORT_SERIAL_SCAN === '1',
        rendererJavascriptBytes: javascript ? (await stat(path.join(renderer, 'assets', javascript))).size : null, sample,
    }, null, 2))
} finally {
    janus.closeAllConnections()
    await new Promise<void>(resolve => janus.close(() => resolve()))
    await rm(temporary, { recursive: true, force: true })
}
