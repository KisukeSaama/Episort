import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'

// ssh2 is bundled into the lazy SFTP chunk so no node_modules tree ships for it. Its optional native
// accelerators stay external: ssh2 requires them inside try/catch and falls back to pure JavaScript.
const optionalNative = [/^cpu-features$/u, /\.node$/u]

export default defineConfig(({ command }) => ({
    main: {
        build: {
            outDir: 'dist/main', minify: command === 'build',
            rolldownOptions: {
                input: { index: resolve('desktop/main/index.ts'), host: resolve('desktop/main/host.ts') },
                external: optionalNative,
            },
        },
    },
    preload: {
        build: {
            outDir: 'dist/preload', minify: command === 'build',
            rolldownOptions: {
                // Two sandboxed preloads, each one self-contained file: the main window's and the small windows' (panel.cjs).
                input: { index: resolve('desktop/preload/index.ts'), panel: resolve('desktop/preload/panel.ts') },
                output: { format: 'cjs', entryFileNames: '[name].cjs' },
            },
        },
    },
    renderer: {
        root: 'desktop/renderer',
        define: command === 'build' ? { 'process.env.NODE_ENV': JSON.stringify('production') } : {},
        // electron-vite leaves the renderer unminified by default; `true` is Vite 8's Oxc (JS) and Lightning CSS minifiers.
        build: { minify: true, outDir: resolve('dist/renderer'), rolldownOptions: {
            input: {
                index: resolve('desktop/renderer/index.html'), splash: resolve('desktop/renderer/splash.html'),
                about: resolve('desktop/renderer/about.html'), shortcuts: resolve('desktop/renderer/shortcuts.html'),
            },
            // lucide-react marks its modules "use client"; there are no React Server Components here, so the directive is moot.
            onLog(level, log, handler) {
                if (log.code === 'MODULE_LEVEL_DIRECTIVE' && log.message.includes('"use client"')) return
                handler(level, log)
            },
        } },
    },
}))
