const API = 'https://api.github.com'
const PAGE_SIZE = 100
const MAX_PAGES = 5

export class GitHubIssueError extends Error {
  constructor(status) {
    super(`GitHub Issues 返回 HTTP ${status}。核对仓库、凭据权限和限流。`)
    this.status = status
  }
}

export function githubIssues(repository, tokenEnv) {
  const root = `/repos/${repository}/issues`
  async function request(path, signal, method = 'GET', data) {
    const token = process.env[tokenEnv]?.trim()
    if (!token) throw new Error(`宿主环境缺少 GitHub 凭据变量 ${tokenEnv}。`)
    const response = await fetch(API + path, {
      method, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json', 'User-Agent': 'dsh-workspace-governance' },
      ...(data ? { body: JSON.stringify(data) } : {}),
    })
    if (!response.ok) throw new GitHubIssueError(response.status)
    return response.status === 204 ? undefined : response.json()
  }
  async function pages(path, params, signal) {
    const result = []
    for (let page = 1; page <= MAX_PAGES; page++) {
      const query = new URLSearchParams({ ...params, per_page: PAGE_SIZE, page })
      const items = await request(`${path}?${query}`, signal)
      if (!Array.isArray(items)) throw new Error('GitHub 列表响应格式异常。')
      result.push(...items)
      if (items.length < PAGE_SIZE) return result
    }
    throw new Error('GitHub 列表超出本次读取范围。缩小试点标签范围或归档长讨论。')
  }
  return {
    issue: (number, signal) => request(`${root}/${number}`, signal),
    issues: (label, signal) => pages(root, { state: 'open', labels: label, sort: 'created', direction: 'asc' }, signal),
    comments: (number, signal) => pages(`${root}/${number}/comments`, {}, signal),
    recent: async signal => {
      const rows = await request(root + '?state=open&sort=created&direction=desc&per_page=100', signal)
      if (!Array.isArray(rows)) throw new Error('GitHub 列表响应格式异常。')
      return rows
    },
    viewer: signal => request('/user', signal),
    comment: (number, body, signal) => request(`${root}/${number}/comments`, signal, 'POST', { body }),
    close: (number, signal) => request(`${root}/${number}`, signal, 'PATCH', { state: 'closed', state_reason: 'completed' }),
    async syncLabel(number, labels, desired, current, signal) {
      if (!current.includes(desired)) await request(`${root}/${number}/labels`, signal, 'POST', { labels: [desired] })
      for (const label of labels.filter(name => name !== desired && current.includes(name))) {
        try {
          await request(`${root}/${number}/labels/${encodeURIComponent(label)}`, signal, 'DELETE')
        } catch (error) {
          if (!(error instanceof GitHubIssueError && error.status === 404)) throw error
        }
      }
    },
  }
}
