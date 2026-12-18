// A process-local GitHub substitute for isolated host validation. No HTTP or token access.
export function queueDrill(makePlan) {
  const issues = new Map()
  const threads = new Map()
  const actor = { id: 2, login: 'local-publisher' }
  let serial = 0
  function append(number, body, user) {
    const row = { id: ++serial, user, body, created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z', html_url: 'local:queue-drill/' + number + '/' + serial }
    threads.get(number).push(row)
    return structuredClone(row)
  }
  for (const number of [1, 2, 3]) {
    const issue = { number, state: 'open', labels: [{ name: 'dsh:drill' }],
      title: '本地演练 ' + number,
      body: '### 线路\npicture\n### 目标\n读取 AGENTS.md 首行，记录原文。\n### 停止条件\n只读和记录本地证据，禁止外部操作。\n### 验收标准\n第一行引用与文件哈希匹配。' }
    issues.set(number, issue)
    threads.set(number, [])
    if (number !== 1) append(number, '/dsh ready ' + makePlan(issue).revision, { id: 1, login: 'local-review' })
  }
  return {
    viewer: () => structuredClone(actor),
    issues: () => structuredClone([...issues.values()]),
    issue(number) {
      if (!issues.has(number)) throw new Error('本地演练仅有 1、2、3 三张模拟卡。')
      return structuredClone(issues.get(number))
    },
    comments: number => structuredClone(threads.get(number)),
    comment: (number, body) => append(number, body, actor),
    syncLabel(number, statuses, desired) {
      const issue = issues.get(number)
      issue.labels = [...issue.labels.filter(l => !statuses.includes(l.name)), { name: desired }]
    },
    status: () => ({ simulation: true, cards: [...issues.values()].map(({ number, labels }) => ({
      number, labels: labels.map(l => l.name),
      publications: threads.get(number).filter(row => row.user.id === actor.id).map(row => row.id),
    })) }),
  }
}
