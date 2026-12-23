import { sessionEvents } from './task-reads.mjs'

// Only the host's own fresh user input is authoritative. An argument, quoted
// command, tool output or relay cannot supply consent. Never use this for operations.
const windowMs = 15 * 60_000
const noNumber = /^(?:我)?(?:同意|允许|可以|确认|批准|请|直接|帮我|麻烦)?(?:关闭|关掉|关了|关单|结单)(?:这(?:个|张)工单|它)?(?:吧|了)?[。！!]?$/u
const withNumber = /^(?:我)?(?:同意|允许|可以|确认|批准|请|直接|帮我|麻烦)?(?:关闭|关掉|关了|关单|结单)(?:工单|issue)?#?([1-9]\d*)(?:号工单|号|吧)?[。！!]?$/iu
const numberFirst = /^(?:把|将)?(?:工单|issue)?#?([1-9]\d*)(?:号工单|号)?(?:可以|同意|允许|确认|直接)?(?:关闭|关掉|关了|关单|结单)(?:吧|了)?[。！!]?$/iu

// DSH can append runtime context after the human message in the very same step.
// Other inputs (including a relay or scheduler) invalidate prior consent.
const isInput = event => event.type === 'user/message' && event.data?.source?.kind !== 'runtime-context'

function singleRecommendation(events, before, issue, since) {
  for (let i = before - 1; i >= 0; i--) {
    const event = events[i]
    if (isInput(event)) return false
    if (event.type !== 'assistant/message') continue
    const parts = event.data?.message?.content
    if (!Array.isArray(parts) || parts.some(p => !['text','thinking','reasoning'].includes(p?.type))) return false
    const text = parts.filter(p => p.type === 'text').map(p => p.text).join(' ').normalize('NFKC')
    const numbers = new Set([...text.matchAll(/(?:#|issue\s*|工单\s*)([1-9]\d*)/giu)].map(m => Number(m[1])))
    return event.time >= since && event.time <= events[before].time &&
      numbers.size === 1 && numbers.has(issue) && /关闭|关单|结单/u.test(text)
  }
  return false
}

export function closeConsent(session, record) {
  const events = sessionEvents(session)
  const index = events.findLastIndex(isInput)
  const event = events[index]
  const since = Date.parse(record.github_publication.recommendedAt ?? record.updated_at)
  const now = Date.now()
  if (!event || event.data?.source?.kind !== 'user' || !Number.isSafeInteger(event.seq) ||
      !Number.isSafeInteger(event.time) || !Number.isFinite(since) || event.time < since ||
      event.time > now || now - event.time > windowMs ||
      events.slice(index + 1).some(e => ['turn/end','turn/start'].includes(e.type))) return
  const parts = event.data.content
  if (!Array.isArray(parts) || parts.length !== 1 || parts[0]?.type !== 'text' || typeof parts[0].text !== 'string') return
  const input = parts[0].text.normalize('NFKC').trim().replace(/[ \t]+/gu,'')
  const issue = record.github.issue_number
  const explicit = withNumber.exec(input) ?? numberFirst.exec(input)
  if (explicit ? Number(explicit[1]) !== issue :
      !(noNumber.test(input) && singleRecommendation(events,index,issue,since))) return
  return { source:'user_message', seq:event.seq, time:event.time, explicit:!!explicit }
}
