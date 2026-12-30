export function requireJobProof(record, evidence) {
  const job = record.github.job
  if (job && (!job.result || !evidence?.some(e => e.path === job.result.path && e.sha256 === job.result.sha256))) {
    throw new Error('缺少对应版本的真实执行回执，不能交验。')
  }
  if (job?.assessment && !evidence.some(e => job.result.materials?.[e.path] === e.sha256 &&
      (!job.source || e.path.endsWith('/' + job.source)))) {
    throw new Error('普通单核查还要引用对应源码或材料原文。')
  }
}
