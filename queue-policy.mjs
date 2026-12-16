import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'

const bounds = { maxActive: [0, 16], cooldownMinutes: [0, 1440], pollMinutes: [1, 1440] }

export function queuePolicy(root, file, eligible) {
  const defaults = { workers: [...eligible], maxActive: 1, cooldownMinutes: 30, pollMinutes: 5 }
  if (file === undefined) return () => defaults
  if (typeof file !== 'string' || !isAbsolute(file)) throw new Error('policyFile 需要宿主绝对路径。')
  return () => {
    // An explicit policy must be complete. Never revert to a wider grant on a bad edit.
    let policy
    try {
      const info = lstatSync(file)
      const path = realpathSync(file)
      const rel = relative(realpathSync(root), path)
      if (!info.isFile() || info.size > 16384 ||
          !(isAbsolute(rel) || rel.startsWith('..' + sep))) throw new Error()
      policy = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''))
    } catch {
      throw new Error('无法读取工作区外的 policyFile，暂停新领单。')
    }
    if (!policy || !Array.isArray(policy.workers) ||
        policy.workers.some(id => !eligible.has(id)) ||
        new Set(policy.workers).size !== policy.workers.length ||
        Object.keys(policy).some(k => !Object.hasOwn(defaults, k)) ||
        Object.entries(bounds).some(([key, [min, max]]) =>
          !Number.isInteger(policy[key]) || policy[key] < min || policy[key] > max)) {
      throw new Error('policyFile 字段不完整、超限或会话未授权，暂停新领单。')
    }
    return policy
  }
}
