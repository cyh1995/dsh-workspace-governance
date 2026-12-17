// Run from the trusted checkout. Never import any code from the profile.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const files = ['package.json', 'cordis.patch.yml', ...readdirSync(root).filter(name =>
  name.endsWith('.mjs') && !name.endsWith('.test.mjs') && name !== 'check-install.mjs').sort()]
function digest(dir) {
  const hash = createHash('sha256')
  for (const name of files) {
    const body = readFileSync(join(dir, name))
    hash.update(JSON.stringify([name, body.length])).update(body)
  }
  return hash.digest('hex')
}
export function checkInstall(profile) {
  if (!profile) throw new Error('需要指定测试 profile 目录。')
  const base = realpathSync(profile)
  const manifest = join(base, 'package.json')
  const declared = JSON.parse(readFileSync(manifest, 'utf8')).dependencies?.[pkg.name]
  if (!declared) throw new Error('测试 profile 未声明插件依赖。')
  const direct = realpathSync(join(base, 'node_modules', pkg.name))
  const resolved = realpathSync(createRequire(manifest).resolve(pkg.name + '/package.json'))
  if (dirname(resolved) !== direct) throw new Error('实际解析路径与 profile 依赖不一致。')
  const installed = JSON.parse(readFileSync(resolved, 'utf8'))
  if (installed.name !== pkg.name || installed.version !== pkg.version) {
    throw new Error('插件名称或版本不匹配，预期 ' + pkg.version)
  }
  const sha256 = digest(direct)
  if (sha256 !== digest(root)) throw new Error('插件文件与检出版本不一致。')
  return { status: 'files_match', version: installed.version, directory: direct, sha256, runtime_verified: false }
}
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(checkInstall(process.argv[2])))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
