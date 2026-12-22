import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createRequire } from 'node:module'

test('manifest declares compatibility with every published 0.3.0 version', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.engines.dsh, '^0.3.0-alpha.1')
  const semver = createRequire(import.meta.url)('../../dsh-http-proxy/node_modules/.pnpm/semver@7.8.6/node_modules/semver')
  for (const version of ['0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0', '0.3.1']) {
    assert.ok(semver.satisfies(version, manifest.engines.dsh), `must accept ${version}`)
  }
  for (const version of ['0.2.9', '0.4.0-alpha.1', '0.4.0', '1.0.0']) {
    assert.ok(!semver.satisfies(version, manifest.engines.dsh), `must reject ${version}`)
  }
})
