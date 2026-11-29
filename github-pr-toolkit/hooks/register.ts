import type { Register } from 'claude-code'

// Bridges hooks/guard.mjs into the mod API. Organization-managed Claude Code skips a user-installed plugin's classic
// hook entries and runs only its mod, so every rule the guard enforces must reach the call from here too: the hard
// blocks (merge gate, destruction gate, outbound git) as a tool.call deny, the subagent grants as a tool.check allow,
// and the one-time nudges as a tool result. The decisions stay in guard.mjs (run with --mod-nudge); this module only
// feeds it the call and applies the answer. Where the classic entry also runs, it agrees; a second identical answer
// is harmless.

const COVERED = /^(Bash|mcp__github__.*|mcp__plugin_github-pr-toolkit_github__.*)$/
// Cheap pre-filter so a subagent's call spawns the guard only when the guard could act on it; guard.mjs decides.
const PLUGIN_AGENT = /(^|:)(github-worker|critic-worker|code-reviewer-[a-z0-9-]+)$/

const subagentTypes = new Map<string, string>() // tool.call carries agentId only; the guard needs the type
const grants = new Map<string, string>() // tool_use_id → reason, from tool.call to the tool.check that follows it

export const register: Register = on => {
  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    if (r.agentId && e.subagentType) subagentTypes.set(r.agentId, e.subagentType)
    return r
  })

  // A grant settles only an ask, as a classic PreToolUse allow does: a deny rule beneath (the user's, the repo's, the
  // organization's) still refuses the call.
  on('tool.check', async ($, e, next) => {
    const r = await next(e)
    const reason = e.tool_use_id !== undefined ? grants.get(e.tool_use_id) : undefined
    return reason !== undefined && r.decision === 'ask' ? { decision: 'allow' as const, reason } : r
  })

  on('tool.call', async ($, e, next) => {
    if (!COVERED.test(e.tool)) return next(e)
    const { tool, tool_use_id, consent: _consent, agentId, ...tool_input } = e as any
    const agentType = agentId ? subagentTypes.get(agentId) : undefined
    if (agentId && !PLUGIN_AGENT.test(agentType ?? '')) return next(e)

    let answer: { deny?: unknown; allow?: unknown; nudge?: unknown } = {}
    try {
      const ran = await $.process.run(['node', `${$.plugin.root}/hooks/guard.mjs`, '--mod-nudge'], {
        stdin: JSON.stringify({
          session_id: await $.session.id(),
          cwd: await $.session.cwd(),
          tool_name: tool,
          tool_input,
          ...(agentId && { agent_id: agentId, agent_type: agentType }),
        }),
        timeoutMs: 5000,
      })
      if (ran.exitCode === 0 && ran.stdout.trim()) answer = JSON.parse(ran.stdout)
    } catch {
      // a broken guard run never blocks a tool; the classic entry, where it runs, still decides
    }

    if (typeof answer.deny === 'string') return { deny: `[github-pr-toolkit] BLOCKED. ${answer.deny}` }
    if (typeof answer.allow === 'string' && tool_use_id) {
      grants.set(tool_use_id, answer.allow)
      try {
        return await next(e)
      } finally {
        grants.delete(tool_use_id)
      }
    }
    if (typeof answer.nudge !== 'string' || agentId) return next(e) // nudges are for the main agent
    const text = `[github-pr-toolkit] NOT RUN. ${answer.nudge}`
    if (tool === 'Bash') return { result: { stdout: text, stderr: '', interrupted: false } }
    return { deny: text }
  })
}
