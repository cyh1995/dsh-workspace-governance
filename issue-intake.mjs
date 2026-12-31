import { createHash } from 'node:crypto'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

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

// An explicit, small queue of previously reviewed issues. A missing entry
// never grants permission to pick up an arbitrary discussed ticket.
export function backlogItems(policy) {
  const jobs = new Set(intakeRules(policy).map(r => r.job))
  const rows = policy.backlog?.items
  if (!jobs.size || policy.backlog?.enabled !== true || !Array.isArray(rows) ||
      rows.length > 8 || new Set(rows.map(r => r?.issue)).size !== rows.length) return []
  return rows.filter(r => Number.isSafeInteger(r?.issue) && r.issue > 0 &&
    r.issue < policy.intake.fromIssue && jobs.has(r.job) &&
    policy.jobs[r.job]?.kind === 'review' && policy.jobs[r.job].enabled === true &&
    typeof r.recipeDigest === 'string' && /^[a-f0-9]{64}$/u.test(r.recipeDigest) &&
    policy.jobs[r.job].digest === r.recipeDigest &&
    Number.isSafeInteger(r.comments) && r.comments >= 0 && r.comments <= 400 &&
    typeof r.version === 'string' && typeof r.history === 'string' &&
    /^sha256:[a-f0-9]{64}$/u.test(r.version) && /^[a-f0-9]{64}$/u.test(r.history) &&
    typeof r.source === 'string' && /^[a-z0-9_-]{1,64}\.txt$/u.test(r.source) && r.source !== 'version.txt' &&
    typeof r.question === 'string' && r.question.trim() && r.question.length <= 480)
}

// Pin the human discussion. Only the original task's own claim and reviewed
// receipt may follow it. Their exact bodies are checked by the queue itself.
export function backlogMatches(pin, comments, actor, task) {
  const prior = comments.slice(0,pin.comments)
  if (prior.length !== pin.comments || prior.some(c => /^<!-- dsh-(?:claim|workspace):/u.test(c.body)) ||
      hash(prior.map(c=>[c.id,c.user?.id,c.created_at,c.updated_at,c.body])) !== pin.history) return false
  const extra = comments.slice(pin.comments)
  return extra.length <= 2 && extra.every((c,i) => c.user?.id === actor.id && c.created_at === c.updated_at &&
    c.body?.startsWith(i === 0 ? '<!-- dsh-claim:' + task + ' -->' : '<!-- dsh-workspace:' + task + ':'))
}

// Reserved internal name, never a valid operator or GitHub job identifier.
export const BRIEF = '@issue'
export function generalEnabled(p, config) {
  return config.generalIntake === true && p.enabled === true && p.intake?.enabled === true &&
    Number.isSafeInteger(p.intake.fromIssue) && p.intake.fromIssue > 0
}

export function intakeJob(policy, issue, approvers, config={}) {
  const rules = intakeRules(policy)
  const general = generalEnabled(policy,config)
  if ((!general && !rules.length) || !Number.isSafeInteger(issue.number) ||
      !approvers.includes(issue.user?.id) || issue.state !== 'open' || issue.pull_request || issue.locked ||
      !Array.isArray(issue.assignees) || issue.assignees.length || !Array.isArray(issue.labels) ||
      issue.labels.some(l => typeof l?.name !== 'string' ||
        (general && issue.number >= policy.intake.fromIssue ?
          /^(?:dsh:|blocked$|paused$|on hold$|暂停$|已暂停$)/iu.test(l.name) || l.name === config.issueLabel :
          !['bug','enhancement'].includes(l.name))) ||
      typeof issue.title !== 'string' || !issue.title.trim() || /^\s*\[job:/iu.test(issue.title) ||
      !(typeof issue.body === 'string' || (general && issue.body === null))) return
  if (issue.number < policy.intake.fromIssue) {
    const pin = backlogItems(policy).find(r => r.issue === issue.number)
    if (pin?.version === 'sha256:' + hash([policy.repository,issue.number,issue.title,issue.body])) return pin.job
    return
  }
  // Moving the start point must not reinterpret an already pinned discussion.
  if (policy.backlog?.items?.some?.(r=>r?.issue===issue.number)) return
  const title = issue.title.normalize('NFKC').toLowerCase()
  const matches = rules.filter(r => r.titles.some(t => title.includes(t.normalize('NFKC').toLowerCase())))
  if (matches.length !== 1 || !issue.body?.trim()) return general ? BRIEF : undefined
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
