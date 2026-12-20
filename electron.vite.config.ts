import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

export default defineConfig(({ command }) => ({
    main: {
        plugins: [externalizeDepsPlugin()],
        build: { outDir: 'dist/main', rollupOptions: { input: resolve('desktop/main/index.ts') } },
    },
    preload: {
        build: {
            outDir: 'dist/preload',
            rollupOptions: {
                input: resolve('desktop/preload/index.ts'),
                output: { format: 'cjs', entryFileNames: 'index.cjs' },
            },
        },
    },
    renderer: {
        root: 'desktop/renderer',
        define: command === 'build' ? { 'process.env.NODE_ENV': JSON.stringify('production') } : {},
        build: { minify: 'esbuild', outDir: resolve('dist/renderer'), rollupOptions: { input: resolve('desktop/renderer/index.html') } },
    },
}))
