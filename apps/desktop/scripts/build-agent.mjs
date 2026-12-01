#!/usr/bin/env node
/**
 * Builds the agent the desktop app carries: agent/main.ts bundled into one file
 * and put inside an official Node binary (a Node "single executable
 * application"), saved where Tauri looks for it:
 * src-tauri/binaries/inktrace-agent-<target triple>[.exe].
 *
 * Node comes from nodejs.org (checked against its SHA-256 list) for the target,
 * not from this machine: a Homebrew or distro Node depends on libraries other
 * computers do not have. Downloads are kept in .cache/.
 *
 *   node scripts/build-agent.mjs            for this computer
 *   TARGET=x86_64-apple-darwin node …       for another (same OS family)
 */
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const cache = path.join(root, '.cache')
const NODE_MAJOR = 24
mkdirSync(cache, { recursive: true })

const triple = process.env.TARGET || process.env.TAURI_ENV_TARGET_TRIPLE || /host: (\S+)/.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))[1]
const PLATFORMS = {
  'aarch64-apple-darwin': { dist: 'darwin-arm64', ext: 'tar.gz' },
  'x86_64-apple-darwin': { dist: 'darwin-x64', ext: 'tar.gz' },
  'x86_64-unknown-linux-gnu': { dist: 'linux-x64', ext: 'tar.xz' },
  'aarch64-unknown-linux-gnu': { dist: 'linux-arm64', ext: 'tar.xz' },
  'x86_64-pc-windows-msvc': { dist: 'win-x64', ext: 'zip' },
  'aarch64-pc-windows-msvc': { dist: 'win-arm64', ext: 'zip' },
}
const plat = PLATFORMS[triple]
if (!plat) throw new Error(`no Node build for ${triple}`)
const windows = triple.includes('windows')
const mac = triple.includes('apple')
const say = (s) => console.log(`[agent] ${s}`)

// ---- 1. the agent, in one file
const bundle = path.join(cache, 'agent.cjs')
await build({
  entryPoints: [path.join(root, 'agent/main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: `node${NODE_MAJOR}`,
  outfile: bundle,
  // optional speed-ups of the WebSocket library; it works without them
  external: ['bufferutil', 'utf-8-validate'],
  legalComments: 'none',
  logLevel: 'warning',
})
say(`bundled ${(readFileSync(bundle).length / 1024).toFixed(0)} KB`)

// ---- 2. Node for the target, from nodejs.org
async function get(url) {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`${url}: ${r.status}`)
  return Buffer.from(await r.arrayBuffer())
}
const versions = JSON.parse((await get('https://nodejs.org/dist/index.json')).toString())
const version = (process.env.NODE_VERSION ? `v${process.env.NODE_VERSION.replace(/^v/, '')}` : null) ?? versions.find((v) => v.version.startsWith(`v${NODE_MAJOR}.`) && v.lts)?.version
if (!version) throw new Error(`no Node ${NODE_MAJOR} release found`)
const name = `node-${version}-${plat.dist}`
const nodeBin = path.join(cache, name, windows ? 'node.exe' : 'bin/node')
if (!existsSync(nodeBin)) {
  const file = `${name}.${plat.ext}`
  say(`downloading ${file} from nodejs.org`)
  const [archive, sums] = await Promise.all([get(`https://nodejs.org/dist/${version}/${file}`), get(`https://nodejs.org/dist/${version}/SHASUMS256.txt`)])
  const want = sums.toString().split('\n').find((l) => l.endsWith('  ' + file))?.split(/\s+/)[0]
  const got = createHash('sha256').update(archive).digest('hex')
  if (!want || want !== got) throw new Error(`${file}: checksum does not match nodejs.org's SHASUMS256.txt`)
  const at = path.join(cache, file)
  writeFileSync(at, archive)
  // only the node binary is needed
  execFileSync('tar', ['-xf', at, '-C', cache, windows ? `${name}/node.exe` : `${name}/bin/node`], { stdio: 'inherit' })
  rmSync(at)
}
say(`Node ${version} (${plat.dist})`)

// ---- 3. the blob, made by that same Node, put into a copy of it
const blob = path.join(cache, 'agent.blob')
const seaConfig = path.join(cache, 'sea-config.json')
writeFileSync(seaConfig, JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }))
const sameOs = (process.platform === 'darwin') === mac && (process.platform === 'win32') === windows
// the blob is made by running the target's Node; on another architecture of the same OS, this machine's Node stands in
execFileSync(sameOs && plat.dist.endsWith(process.arch === 'arm64' ? 'arm64' : 'x64') ? nodeBin : process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' })

const outDir = path.join(root, 'src-tauri/binaries')
mkdirSync(outDir, { recursive: true })
const out = path.join(outDir, `inktrace-agent-${triple}${windows ? '.exe' : ''}`)
rmSync(out, { force: true })
copyFileSync(nodeBin, out)
chmodSync(out, 0o755)
if (mac) execFileSync('codesign', ['--remove-signature', out])
const postject = path.join(root, 'node_modules/.bin', windows && process.platform === 'win32' ? 'postject.cmd' : 'postject')
execFileSync(postject, [out, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2', ...(mac ? ['--macho-segment-name', 'NODE_SEA'] : [])], { stdio: 'inherit', shell: process.platform === 'win32' })
// macOS runs only signed code on Apple silicon: an ad-hoc signature here; Tauri then signs the whole app
// (bundle.macOS.signingIdentity "-"), without which a downloaded copy counts as damaged
if (mac) execFileSync('codesign', ['--sign', '-', '--force', out])
say(`built ${path.relative(root, out)} (${(readFileSync(out).length / 1048576).toFixed(0)} MB)`)
