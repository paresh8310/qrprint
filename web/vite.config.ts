import { copyFileSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { brotliCompressSync, constants } from 'node:zlib'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// GitHub Pages has no rewrite rules. Hash routes do not need one, and a copy of
// index.html as 404.html keeps any unknown path working too.
function copy404(): Plugin {
  let outDir = 'dist'
  return {
    name: 'copy-404',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      copyFileSync(resolve(outDir, 'index.html'), resolve(outDir, '404.html'))
    },
  }
}

// Write a .br (Brotli) copy next to each built asset. Hosts that support
// precompressed files (or a CDN rule) can serve these directly.
function precompress(): Plugin {
  let outDir = 'dist'
  return {
    name: 'precompress',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir)) {
          const full = resolve(dir, entry)
          const stat = statSync(full)
          if (stat.isDirectory()) {
            walk(full)
            continue
          }
          if (!/\.(js|css|html|svg|json)$/.test(entry)) continue
          if (stat.size < 1024) continue
          const data = readFileSync(full)
          writeFileSync(
            `${full}.br`,
            brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }),
          )
        }
      }
      walk(outDir)
    },
  }
}

export default defineConfig({
  plugins: [react(), copy404(), precompress()],
  base: './',
  server: { host: '0.0.0.0', port: 3000 },
  preview: { host: '0.0.0.0', port: 4173 },
})
