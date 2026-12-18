// The package version the ACP client and the MCP shim report to doubao.
//
// The normal path reads the shipped manifest; the fallback matters when a deployment ships without
// it, so both the real number and the missing-manifest `0.0.0` path are pinned here.

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { packageVersion } from '../../src/version.mjs'

const shippedVersion = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
).version

test('reads the version from the shipped manifest', () => {
  assert.equal(packageVersion(), shippedVersion)
})

test('falls back to 0.0.0 when the manifest cannot be read', () => {
  const missing = new URL('./no-such-manifest.json', import.meta.url)

  assert.equal(packageVersion(missing), '0.0.0')
})
