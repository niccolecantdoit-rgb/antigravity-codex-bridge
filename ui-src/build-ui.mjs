#!/usr/bin/env node
/**
 * Builds self-contained `ui/settings-app.html` from `ui-src/settings.mjs` and
 * `ui-src/settings.css`, and copies it to both the release folder and the
 * installed plugin folder (when present).
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const RELEASE_PLUGIN_ROOT = resolve(__dirname, '..')
const INSTALLED_PLUGIN_ROOT = join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-bridge')
const ENTRY_JS = join(__dirname, 'settings.mjs')
const STYLE_CSS = join(__dirname, 'settings.css')

const result = await build({
  entryPoints: [ENTRY_JS],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2022'],
  write: false,
  define: {
    'process.env.NODE_ENV': '"production"'
  }
})

const bundledJs = result.outputFiles[0].text
const rawCss = await readFile(STYLE_CSS, 'utf8')

const safeScript = (code) => code.replace(/<\/script/gi, '<\\/script')
const safeStyle = (css) => css.replace(/<\/style/gi, '<\\/style')

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>Codex Bridge 设置</title>
  <style>
${safeStyle(rawCss)}
  </style>
</head>
<body>
  <div id="root"></div>
  <script>
${safeScript(bundledJs)}
  </script>
</body>
</html>
`

const targets = [join(RELEASE_PLUGIN_ROOT, 'ui', 'settings-app.html')]
if (existsSync(INSTALLED_PLUGIN_ROOT) && resolve(INSTALLED_PLUGIN_ROOT) !== RELEASE_PLUGIN_ROOT) {
  targets.push(join(INSTALLED_PLUGIN_ROOT, 'ui', 'settings-app.html'))
}

for (const outPath of targets) {
  await mkdir(dirname(outPath), { recursive: true })
  await writeFile(outPath, html, 'utf8')
  console.log(`Built ${outPath} (${Buffer.byteLength(html, 'utf8')} bytes)`)
}
