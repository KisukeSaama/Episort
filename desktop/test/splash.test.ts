import assert from 'node:assert/strict'
import test from 'node:test'
import { LaunchSequence } from '../main/splash-state.ts'
import type { LaunchOptions, SplashView } from '../main/splash-state.ts'
import { downloadProgress, Updater } from '../main/updater.ts'
import type { FeedValue, UpdateFeed } from '../main/updater.ts'
import { parseView, percentText, sizeText, splashText } from '../splash/text.ts'

/** A manual clock: timers run when the test advances time. */
function clock() {
    let now = 0
    let next = 0
    const timers = new Map<number, { at: number; run: () => void }>()
    return {
        now: () => now,
        setTimer: (run: () => void, ms: number) => { const id = ++next; timers.set(id, { at: now + ms, run }); return id },
        clearTimer: (id: unknown) => { timers.delete(id as number) },
        advance(ms: number) {
            const end = now + ms
            for (;;) {
                const due = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
                if (!due) break
                timers.delete(due[0])
                now = due[1].at
                due[1].run()
            }
            now = end
        },
    }
}

function launch(options: Partial<LaunchOptions> = {}) {
    const time = clock()
    const log: string[] = []
    const views: SplashView[] = []
    let hold = false
    const sequence = new LaunchSequence({
        splash: view => { views.push(view); log.push('splash:' + view.phase) },
        showMain: () => log.push('main'),
        hideMain: () => log.push('hide-main'),
        closeSplash: () => log.push('close-splash'),
    }, {
        enabled: true, updates: true, firstRun: false, hold: () => hold, language: () => 'fr', reducedMotion: () => false, version: '0.4.0',
        now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer, ...options,
    })
    return { sequence, time, log, views, setHold(value: boolean) { hold = value } }
}

test('an up-to-date launch with a quick check opens the main window without a splash', () => {
    const { sequence, time, log } = launch()
    time.advance(150)
    sequence.ready()
    assert.deepEqual(log, [], 'the main window waits for the check, briefly')
    time.advance(100)
    sequence.checked('none')
    assert.deepEqual(log, ['main'])
    time.advance(5000)
    assert.deepEqual(log, ['main'])
})

test('an offline launch opens at once: the failed check never shows the splash', () => {
    const { sequence, time, log } = launch()
    sequence.ready()
    time.advance(30)
    sequence.checked('error')
    assert.deepEqual(log, ['main'])
})

test('a slow check shows the splash after 400 ms, keeps it at least 500 ms, then gives way to the main window', () => {
    const { sequence, time, log, views } = launch()
    sequence.ready()
    time.advance(399)
    assert.deepEqual(log, [])
    time.advance(1)
    assert.deepEqual(log, ['splash:checking'])
    assert.equal(views[0]!.percent, null, 'indeterminate while checking')
    assert.equal(views[0]!.version, '0.4.0')
    time.advance(50)
    sequence.checked('none')
    assert.deepEqual(log, ['splash:checking'], 'no flash: the splash stays its minimum time')
    time.advance(450)
    assert.deepEqual(log, ['splash:checking', 'main', 'close-splash'])
})

test('a check that never answers opens the app after the timeout', () => {
    const { sequence, time, log } = launch({ checkTimeout: 3000 })
    sequence.ready()
    time.advance(2999)
    assert.deepEqual(log, ['splash:checking'])
    time.advance(1)
    assert.deepEqual(log, ['splash:checking', 'main', 'close-splash'])
})

test('a download holds the main window, shows real progress, then installs and restarts', async () => {
    const { sequence, time, log, views } = launch()
    sequence.ready()
    time.advance(200)
    sequence.available('0.5.0')
    sequence.checked('available')
    time.advance(5000)
    assert.deepEqual(log, ['splash:downloading'], 'the app does not open over a download')
    assert.equal(views.at(-1)!.percent, 0)
    sequence.downloadProgress({ percent: 41.6, transferred: 35_776_000, total: 86_000_000, bytesPerSecond: 3_000_000 })
    const view = views.at(-1)!
    assert.equal(view.percent, 42)
    assert.equal(view.version, '0.5.0', 'the version being downloaded')
    assert.equal(view.total, 86_000_000)
    const installing = sequence.beforeInstall()
    assert.equal(views.at(-1)!.phase, 'installing')
    assert.equal(views.at(-1)!.percent, 100)
    time.advance(600)
    await Promise.resolve()
    assert.equal(views.at(-1)!.phase, 'restarting')
    assert.equal(views.at(-1)!.percent, null)
    time.advance(400)
    await installing
    assert.ok(!log.includes('main'), 'the relaunch replaces the app; it never opened')
})

test('a failed download opens the app', () => {
    const { sequence, time, log } = launch()
    sequence.ready()
    sequence.available('0.5.0')
    sequence.checked('available')
    time.advance(1000)
    sequence.failed()
    assert.deepEqual(log, ['splash:downloading', 'main', 'close-splash'])
})

test('a stalled download releases the main window and goes on in the background', () => {
    const { sequence, time, log } = launch({ stallTimeout: 20_000 })
    sequence.ready()
    sequence.available('0.5.0')
    sequence.checked('available')
    time.advance(15_000)
    sequence.downloadProgress({ percent: 10, transferred: null, total: null, bytesPerSecond: null })
    time.advance(19_999)
    assert.deepEqual(log, ['splash:downloading', 'splash:downloading'])
    time.advance(1)
    assert.deepEqual(log.slice(-2), ['main', 'close-splash'])
    assert.equal(sequence.mainShown, true)
})

test('a link at launch never waits for an update', () => {
    const { sequence, time, log, setHold } = launch()
    setHold(true)
    sequence.ready()
    time.advance(500)
    sequence.available('0.5.0')
    assert.deepEqual(log, [], 'no splash for a link launch')
    sequence.checked('available')
    assert.deepEqual(log, ['main'])
})

test('a link received while the splash holds the app releases it', () => {
    const { sequence, log } = launch()
    sequence.ready()
    sequence.available('0.5.0')
    assert.equal(sequence.holding, true)
    sequence.release()
    assert.deepEqual(log, ['splash:downloading', 'main', 'close-splash'])
    assert.equal(sequence.holding, false)
})

test('the first launch after installing says welcome, then opens the app', () => {
    const { sequence, time, log, views } = launch({ firstRun: true, welcomeTime: 1400 })
    assert.deepEqual(log, ['splash:welcome'])
    sequence.ready()
    sequence.checked('none')
    time.advance(1399)
    assert.deepEqual(log, ['splash:welcome'])
    time.advance(1)
    assert.deepEqual(log, ['splash:welcome', 'main', 'close-splash'])
    assert.equal(views[0]!.version, '0.4.0')
})

test('the welcome also shows where no update check runs (deb, rpm)', () => {
    const { sequence, time, log } = launch({ firstRun: true, updates: false })
    sequence.ready()
    time.advance(1400)
    assert.deepEqual(log, ['splash:welcome', 'main', 'close-splash'])
})

test('updates disabled (EPISORT_DISABLE_UPDATES, tests, development) skip the splash entirely', async () => {
    const { sequence, time, log } = launch({ enabled: false, firstRun: true })
    time.advance(10_000)
    assert.deepEqual(log, [])
    sequence.ready()
    assert.deepEqual(log, ['main'])
    sequence.available('0.5.0')
    await sequence.beforeInstall()
    assert.deepEqual(log, ['main'])
})

test('the in-app relaunch hides the open window behind the splash', async () => {
    const { sequence, time, log } = launch()
    sequence.ready()
    sequence.checked('none')
    const installing = sequence.beforeInstall()
    assert.deepEqual(log, ['main', 'splash:installing', 'hide-main'])
    time.advance(1000)
    await Promise.resolve()
    time.advance(1000)
    await installing
    assert.deepEqual(log.slice(-1), ['splash:restarting'])
})

test('the reduced motion flag and the language reach the view', () => {
    const { sequence, time, views } = launch({ reducedMotion: () => true, language: () => 'en' })
    time.advance(400)
    assert.equal(sequence.view()!.reducedMotion, true)
    assert.equal(views[0]!.reducedMotion, true)
    assert.equal(views[0]!.language, 'en')
})

test('download progress from electron-updater is clamped and malformed events are dropped', () => {
    assert.deepEqual(downloadProgress({ percent: 42.4, transferred: 1, total: 2, bytesPerSecond: 3 }), { percent: 42.4, transferred: 1, total: 2, bytesPerSecond: 3 })
    assert.equal(downloadProgress({ percent: 140 })!.percent, 100)
    assert.equal(downloadProgress({ percent: -3 })!.percent, 0)
    assert.deepEqual(downloadProgress({ percent: 5, transferred: -1, total: Number.NaN }), { percent: 5, transferred: null, total: null, bytesPerSecond: null })
    assert.equal(downloadProgress({ version: '1.0.0' }), null)
    assert.equal(downloadProgress(new Error('x')), null)
})

test('the updater reports the launch check, progress, and waits for the splash before relaunching', async () => {
    const listeners = new Map<string, (value: FeedValue) => void>()
    const installs: boolean[] = []
    let fail = false
    const feed: UpdateFeed = {
        checkForUpdates: async () => { if (fail) throw new Error('offline') },
        quitAndInstall: silent => { installs.push(silent) },
        on: (event, listener) => listeners.set(event, listener),
    }
    const outcomes: string[] = []
    const progress: number[] = []
    let release = () => {}
    const updater = new Updater(feed, {
        busy: () => false, notify: () => {}, log: () => {}, startupTimeout: 1, now: () => 0,
        checked: outcome => outcomes.push(outcome), progress: value => progress.push(value.percent),
        beforeInstall: () => new Promise<void>(resolve => { release = resolve }), silentInstall: false,
    })
    await updater.start()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(outcomes, ['none'])
    listeners.get('update-available')!({ version: '0.5.0' })
    listeners.get('download-progress')!({ percent: 12.5, transferred: 1, total: 8 })
    listeners.get('download-progress')!({ version: 'not progress' })
    assert.deepEqual(progress, [12.5])
    listeners.get('update-downloaded')!({ version: '0.5.0' })
    assert.deepEqual(installs, [], 'the relaunch waits for the splash')
    release()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(installs, [false], 'Windows shows the installer progress window during the relaunch')
    updater.stop()

    fail = true
    const offline = new Updater(feed, { busy: () => false, notify: () => {}, log: () => {}, startupTimeout: 1, checked: outcome => outcomes.push(outcome) })
    await offline.start()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(outcomes, ['none', 'error'])
    offline.stop()
})

test('splash texts in French and English', () => {
    const base: SplashView = { phase: 'checking', language: 'fr', percent: null, transferred: null, total: null, version: '0.4.0', reducedMotion: false }
    assert.deepEqual(splashText(base), { status: 'Recherche de mises à jour…', detail: 'Version 0.4.0' })
    assert.equal(splashText({ ...base, language: 'en' }).status, 'Checking for updates…')
    const downloading = splashText({ ...base, phase: 'downloading', percent: 42, transferred: 36_120_000, total: 86_000_000, version: '0.5.0' })
    assert.equal(downloading.status, 'Téléchargement de la mise à jour · 42\u202f%')
    assert.equal(downloading.detail, 'Version 0.5.0 · 36,1\u00a0Mo sur 86,0\u00a0Mo')
    const english = splashText({ ...base, language: 'en', phase: 'downloading', percent: 42, transferred: 36_120_000, total: 86_000_000, version: '0.5.0' })
    assert.equal(english.status, 'Downloading the update · 42%')
    assert.equal(english.detail, 'Version 0.5.0 · 36.1\u00a0MB of 86.0\u00a0MB')
    assert.equal(splashText({ ...base, phase: 'welcome' }).status, 'Bienvenue')
    assert.equal(splashText({ ...base, phase: 'installing', percent: 100 }).status, 'Installation…')
    assert.equal(splashText({ ...base, phase: 'restarting' }).status, 'Redémarrage…')
    assert.equal(percentText('fr', 140), '100\u202f%')
    assert.equal(sizeText('en', 0), '0.0\u00a0MB')
    for (const view of [base, { ...base, language: 'en' as const }]) {
        for (const phase of ['welcome', 'checking', 'downloading', 'installing', 'restarting'] as const) {
            assert.doesNotMatch(splashText({ ...view, phase }).status, /—/u, 'no em dash')
        }
    }
})

test('the page refuses views it does not understand', () => {
    const view = { phase: 'downloading', language: 'en', percent: 3, transferred: null, total: null, version: '0.5.0', reducedMotion: true }
    assert.deepEqual(parseView(view), view)
    assert.equal(parseView({ ...view, phase: 'exploding' }), null)
    assert.equal(parseView({ ...view, language: 'de' }), null)
    assert.equal(parseView(null), null)
    assert.equal(parseView({ ...view, version: '<img src=x>' })!.version, null)
    assert.equal(parseView({ ...view, percent: 'NaN' })!.percent, null)
})
