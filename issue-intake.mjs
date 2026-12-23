// Ordinary issues only supply a question. All files, executables and acceptance
// steps come from an operator-reviewed recipe, never from the GitHub payload.
export function intakeRules(policy) {
  const scope = policy.intake
  if (policy.enabled !== true || scope?.enabled !== true || !Number.isSafeInteger(scope.fromIssue) ||
      scope.fromIssue < 1 || !Array.isArray(scope.rules) || scope.rules.length > 16) return []
  const rules = []
  for (const rule of scope.rules) {
    if (!rule || typeof rule.job !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/u.test(rule.job) ||
        !Array.isArray(rule.titles) || !rule.titles.length || rule.titles.length > 16 ||
        rule.titles.some(t => typeof t !== 'string' || t.trim().length < 2 || t.length > 64 || t.trim() !== t)) return []
    const recipe = policy.jobs[rule.job]
    if (!recipe || !['review','cpu'].includes(recipe.kind)) return []
    rules.push(rule)
  }
  return rules
}

export function intakeJob(policy, issue, approvers) {
  const rules = intakeRules(policy)
  if (!rules.length || !Number.isSafeInteger(issue.number) || issue.number < policy.intake.fromIssue ||
      !approvers.includes(issue.user?.id) || issue.state !== 'open' || issue.pull_request || issue.locked ||
      !Array.isArray(issue.assignees) || issue.assignees.length || !Array.isArray(issue.labels) ||
      issue.labels.some(l => !['bug','enhancement'].includes(l?.name)) ||
      typeof issue.title !== 'string' || !issue.title.trim() || issue.title.length > 220 ||
      /^\s*\[job:/iu.test(issue.title) || typeof issue.body !== 'string' || !issue.body.trim() ||
      Buffer.byteLength(JSON.stringify(issue.body)) > 4096) return
  const title = issue.title.normalize('NFKC').toLowerCase()
  const matches = rules.filter(r => r.titles.some(t => title.includes(t.normalize('NFKC').toLowerCase())))
  if (matches.length !== 1) return
  const name = matches[0].job
  return policy.jobs[name].enabled === true ? name : undefined
}

// Pin evidence to the material listed by the runner. An assessment cannot use
// just the PASS line or cite files from an unrelated older run.
export async function assessmentSources(job, files, resultPath, resultText) {
  if (job.level === 1) {
    const rows = resultText.split(/\r?\n/u).flatMap(line => {
      const match = /^(checks\/[a-z0-9_-]+\/[a-z0-9_-]+\.txt) ([a-f0-9]{64})$/u.exec(line)
      return match && !match[1].endsWith('/version.txt') ? [[match[1],match[2]]] : []
    })
    if (!rows.length) throw new Error('核查回执没有对应材料。')
    return Object.fromEntries(rows)
  }
  const source = resultPath.replace(/result\.txt$/u,'source.txt')
  return { [source]: (await files.read(source)).sha256 }
}
