import { spawnSync } from 'node:child_process'
import * as trace from './agent-trace.js'
import { requireCredential } from './agent-credential.js'
import { requireValue } from './workspace-schema.js'

export async function runTraceCommand({ command, target, detail, flags, passthrough, actor, context, execute, evidence, note = null }) {
  // A task's linked commits, each from its signed Activity entry, with that entry's signer line: the commit named is
  // its author's statement, which Pardner does not check against any repository.
  if (command === 'trace' && target === 'task') {
    requireValue(detail, 'Supply a task ID')
    const { items, boardVersion } = await evidence(detail)
    return { taskId: detail, boardVersion, evidence: items.reverse().map(item => ({ ...(item.payload?.commit ?? {}), entry: item.entry, operationId: item.operationId,
      actorId: item.actorId, timestamp: item.timestamp, flags: item.flags, review: item.review, signers: item.signers, signerLine: item.signerLine })), ...(note ? { note } : {}) }
  }
  const repoPath = trace.findGitRoot()
  requireValue(repoPath, 'Run this command inside a Git repository', 'GIT_REPOSITORY_REQUIRED')
  if (command === 'trace') {
    if (target === 'list') return { traces: trace.listTraces(repoPath, { limit: Number(flags.limit ?? 20) }) }
    requireValue(target === 'show' && detail, 'Use trace list, show <commit>, or task <task>')
    const record = trace.getTraceByCommit(repoPath, detail)
    requireValue(record, 'Commit trace not found', 'NOT_FOUND')
    return { trace: record }
  }
  requireCredential(actor)
  requireValue(passthrough.length > 0, 'Put Git commit arguments after --')
  if (flags.task) await context(flags.task)
  const commit = spawnSync('git', ['commit', ...passthrough], { cwd: repoPath, encoding: 'utf8' })
  if (commit.stdout) process.stderr.write(commit.stdout)
  if (commit.stderr) process.stderr.write(commit.stderr)
  requireValue(commit.status === 0, commit.error?.message ?? 'Git commit failed', 'GIT_COMMIT_FAILED')
  const info = trace.getLatestCommit(repoPath)
  requireValue(info, 'Commit succeeded, but its metadata could not be read', 'COMMIT_METADATA_FAILED')
  const diffStats = trace.getDiffStats(repoPath, info.hash)
  const { trace: record } = trace.createTrace({ repoPath, commitHash: info.hash, commitMessage: info.message,
    commitAuthor: info.author, agent: actor, model: flags.model, sessionKey: flags.session, taskId: flags.task, diffStats })
  let receipt = null
  if (flags.task) {
    try { receipt = await execute('task.link-commit', { taskId: flags.task, commit: { hash: info.hash, message: info.message, diff: diffStats } }) } catch (error) {
      error.details = { ...error.details, commitHash: info.hash, traceRecorded: true,
        recovery: 'Use link-commit with this existing commit; do not create another Git commit' }
      throw error
    }
  }
  return { trace: record, receipt }
}
