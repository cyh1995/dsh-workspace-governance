import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { evaluatePluginCompatibility, getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)))
const runtime = getDshRuntimeVersion()
for (const version of [runtime, '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.4', '0.3.0-rc.99', '0.3.1-rc.2', '0.3.9']) {
  assert.equal(evaluatePluginCompatibility(pkg, {}, version), undefined, 'unsupported runtime ' + version)
}
for (const version of ['0.3.0-alpha.1', '0.4.0-alpha.1', '0.4.0', '1.0.0']) {
  assert.ok(evaluatePluginCompatibility(pkg, {}, version), 'unexpected match ' + version)
}
const { apply } = await import('./index.mjs')
console.log(pkg.name, pkg.version, 'DSH', runtime)
const tools = new Map()
apply({
  tools: { guard() {}, register: tool => tools.set(tool.name, tool) },
  systemPrompt: { section() {} }, logger: { info() {} }, fs: {},
  on() {}, provide() {}, get() {},
}, { mode: 'prompt' })
const session = { id: 'test' }
const identity = await tools.get('workspace_session_identity').execute(
  { details: true }, { agent: { session }, signal: new AbortController().signal })
assert.equal(identity.diagnostics.plugin_version, pkg.version)
