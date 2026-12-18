#!/usr/bin/env node
/**
 * Rebuild the vendored dependency tree the plugin imports at runtime.
 *
 * A `link:` plugin cannot resolve `@deepseek-ai/*` from the host: those packages live inside the
 * Desktop `app.asar`, and a Windows directory junction cannot point into an archive. So the packages
 * this plugin imports, plus the closure they pull in, are copied out of the running installation into
 * `.deps/<label>/node_modules` and linked from `node_modules` with directory junctions.
 *
 * The copy is keyed by the host version, so an upgrade leaves the old tree in place and produces a
 * new one; `node_modules` then points at the tree that matches the running host.
 *
 * Reading `app.asar` needs the Desktop runtime (`ELECTRON_RUN_AS_NODE=1 <app>.exe`). When this script
 * is started under plain node and `DSH_NODE_EXECUTABLE` is set (any shell DSH spawned), it re-executes
 * itself under that runtime, so `npm run deps:sync` works from a DSH terminal.
 *
 * Usage:
 *   npm run deps:sync                       # copy from the running installation
 *   node tools/sync-deps.mjs --from <dir>   # copy from a plain node_modules directory
 *   node tools/sync-deps.mjs --label custom # directory name under .deps (default: dsh-<version>)
 *
 * @module dsh-subagent-doubao/tools/sync-deps
 */

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const depsRoot = join(pluginRoot, '.deps')

/**
 * Every package the vendored tree contains: the seven the plugin imports, plus the closure their
 * imports reach. Copying a fixed list keeps the result identical to the tree that was verified
 * against the running host, and a package the host drops shows up as a hard error here rather than
 * as a module-not-found at plugin load.
 */
export const VENDORED = [
  '@agentclientprotocol/sdk',
  '@deepseek-ai/cordis',
  '@deepseek-ai/cordis-plugin-include',
  '@deepseek-ai/cordis-plugin-loader',
  '@deepseek-ai/cosmokit',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-brand',
  '@deepseek-ai/dsh-error',
  '@deepseek-ai/dsh-http-proxy',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-scope',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-session-data',
  '@deepseek-ai/dsh-session-persistence',
  '@deepseek-ai/dsh-session-projection',
  '@deepseek-ai/dsh-storage',
  '@deepseek-ai/dsh-storage-domain',
  '@deepseek-ai/dsh-subprocess',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-timeout',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-typert-protocol',
  '@deepseek-ai/dsh-user-approval',
  '@deepseek-ai/dsh-util-crypto',
  '@deepseek-ai/dsh-util-values',
  '@deepseek-ai/dsh-workspace',
  '@deepseek-ai/schemastery',
  '@standard-schema/spec',
  'node-addon-native-custom-loader',
  'node-addon-require-builtin',
  'p-limit',
  'undici',
  'yaml',
  'yocto-queue',
  'zod',
]

/**
 * The packages `src/` imports directly, plus `@deepseek-ai/cordis` for the activation contract test.
 * Only these get junctions; the rest of the vendored tree is reached through their own imports.
 */
const LINKED = [
  '@agentclientprotocol/sdk',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-storage-domain',
  '@deepseek-ai/dsh-subprocess',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/schemastery',
  'zod',
]

/** @param {string[]} argv - process arguments. @returns {{from: string|null, label: string|null, help: boolean}} */
function parseArgs (argv) {
  const out = { from: null, label: null, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--from') out.from = argv[++i] ?? null
    else if (arg === '--label') out.label = argv[++i] ?? null
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

/**
 * Locate one package directory inside an installation or a plain node_modules tree.
 * `package.json` is not always exported, so the entry module is resolved and its directory walked up
 * until the manifest whose `name` matches turns up.
 * @param {string} name - package name.
 * @param {string[]} paths - directories to resolve from.
 * @returns {string} absolute package directory.
 */
function packageDir (name, paths) {
  let entry
  try {
    entry = require.resolve(name + '/package.json', { paths })
  } catch {
    entry = require.resolve(name, { paths })
  }
  let dir = dirname(entry)
  for (;;) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      const json = JSON.parse(readFileSync(manifest, 'utf8'))
      if (json.name === name) return dir
    }
    const parent = dirname(dir)
    if (parent === dir) throw new Error(`cannot locate ${name} from ${paths.join(', ')}`)
    dir = parent
  }
}

/**
 * Copy a directory tree. `fs.cpSync` is not usable here: inside an asar it treats the source as a
 * single file, so the walk and the per-file copy are done by hand.
 * @param {string} from - source directory.
 * @param {string} to - destination directory.
 * @returns {number} files copied.
 */
function copyTree (from, to) {
  mkdirSync(to, { recursive: true })
  let files = 0
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      files += copyTree(source, target)
    } else if (entry.isFile()) {
      copyFileSync(source, target)
      files++
    }
  }
  return files
}

/**
 * Point one directory junction at a vendored package, replacing whatever link is there.
 * @param {string} link - junction path under the plugin's node_modules.
 * @param {string} target - vendored package directory.
 * @returns {void}
 */
function relink (link, target) {
  const stat = lstatSync(link, { throwIfNoEntry: false })
  if (stat !== undefined) {
    if (stat.isSymbolicLink()) {
      unlinkSync(link)
    } else if (stat.isDirectory()) {
      // npm ci installs peerDependencies as regular directories. Replacing those copies with
      // junctions to the running host's vendored tree is the whole point of this rebuild.
      rmSync(link, { recursive: true, force: true })
    } else {
      throw new Error(`${relative(pluginRoot, link)} exists and is not a directory or junction`)
    }
  }
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(target, link, 'junction')
}

/** Start over under the Desktop runtime when this process is plain node and the archive is in play. */
function reexecUnderElectron (argv) {
  const exe = process.env.DSH_NODE_EXECUTABLE
  if (!exe) {
    throw new Error('reading app.asar needs the Desktop runtime: set DSH_NODE_EXECUTABLE, or pass --from <node_modules dir>')
  }
  const result = spawnSync(exe, [fileURLToPath(import.meta.url), ...argv], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  process.exit(result.status ?? 1)
}

function main () {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('usage: node tools/sync-deps.mjs [--from <node_modules dir>] [--label <name>]')
    return
  }
  const anchor = process.env.DSH_INSTALL_DIR
  if (args.from === null && process.versions.electron === undefined && process.platform === 'win32' && anchor) {
    reexecUnderElectron(process.argv.slice(2))
  }
  if (args.from === null && !anchor) {
    throw new Error('DSH_INSTALL_DIR is not set; pass --from <node_modules dir> to copy from a prepared tree')
  }
  const hostVersion = args.from === null
    ? JSON.parse(readFileSync(join(anchor, 'package.json'), 'utf8')).version
    : null
  const label = args.label ?? (hostVersion ? `dsh-${hostVersion}` : 'local')
  const targetRoot = join(depsRoot, label, 'node_modules')
  const searchPaths = args.from === null ? [anchor] : [resolve(args.from)]

  console.log(`source: ${searchPaths[0]}`)
  console.log(`target: ${relative(pluginRoot, targetRoot)}`)
  rmSync(join(depsRoot, label), { recursive: true, force: true })
  mkdirSync(targetRoot, { recursive: true })

  let files = 0
  for (const name of VENDORED) {
    const source = packageDir(name, searchPaths)
    files += copyTree(source, join(targetRoot, ...name.split('/')))
  }
  console.log(`copied ${VENDORED.length} packages, ${files} files`)

  for (const name of LINKED) {
    const link = join(pluginRoot, 'node_modules', ...name.split('/'))
    const target = join(targetRoot, ...name.split('/'))
    if (!existsSync(target)) throw new Error(`vendored tree is missing ${name}`)
    relink(link, target)
  }
  console.log(`linked ${LINKED.length} junctions from node_modules`)
  if (hostVersion) console.log(`host version: ${hostVersion}`)
  console.log('next: npm run preflight && npm test')
}

main()
