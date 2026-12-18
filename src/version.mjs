// The package's own version, read once from the manifest the deployment ships.
//
// Two processes need it: the ACP client identifies itself to doubao with it, and the MCP shim
// reports it to doubao as its `serverInfo`. Reading `package.json` here keeps one number in one
// place, so an upgrade cannot leave a stale identity on either side.

import { readFileSync } from 'node:fs'

/**
 * Read this package's version.
 * @param {string|URL} [manifestUrl] - manifest location; tests point this at a missing file to
 *   exercise the fallback without deleting the shipped manifest. Production leaves it unset.
 * @returns {string} the manifest version, or `0.0.0` when the manifest cannot be read or holds no
 *   usable version, so a broken deployment still starts.
 */
export function packageVersion (manifestUrl) {
  try {
    const url = manifestUrl ?? new URL('../package.json', import.meta.url)
    const manifest = JSON.parse(readFileSync(url, 'utf8'))
    return typeof manifest.version === 'string' && manifest.version !== '' ? manifest.version : '0.0.0'
  } catch { return '0.0.0' }
}
