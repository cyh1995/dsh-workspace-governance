import { sessionEvents } from './task-reads.mjs'

// The assistant interprets the conversation. The plugin checks provenance and
// scope only. No text, message formatting or previous assistant reply is parsed.
export function currentUserInput(session) {
  const events = sessionEvents(session)
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type === 'turn/end' || event.type === 'turn/start') return
    if (event.type !== 'user/message' || event.data?.source?.kind === 'runtime-context') continue
    if (event.data?.source?.kind !== 'user' || !Number.isSafeInteger(event.seq) ||
        !Number.isSafeInteger(event.time) || event.time > Date.now()) return
    return { session:session.id, seq:event.seq, time:event.time }
  }
}
