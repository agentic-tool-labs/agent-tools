import { expect, test } from 'claude-code/testing'

// `process.run` stands in for guard.mjs, whose real decisions guard.test.sh covers. It nudges the first gh Bash call
// or toolkit MCP call per session and records every payload the mod feeds it.
const setup = async ($: any, on: any, sessionId: string) => {
  const runs: { argv: string[]; input: any }[] = []
  let spent = false

  on('session.id', () => ({ value: sessionId }))
  on('session.cwd', () => ({ value: '/tmp' }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('process.run', (_: unknown, e: { argv: string[]; init?: { stdin?: string } }) => {
    const input = JSON.parse(e.init?.stdin ?? '{}')
    runs.push({ argv: e.argv, input })
    const isGh = input.tool_name.startsWith('mcp__') || /^gh /.test(input.tool_input?.command ?? '')
    let stdout = ''
    const what = input.tool_input?.command ?? input.tool_name
    if (/merge|reset --hard/.test(what)) {
      stdout = JSON.stringify({ deny: 'gate: no.' })
    } else if (input.agent_id && /pull_request_read|^git diff/.test(what)) {
      stdout = JSON.stringify({ allow: `granted for ${input.agent_type}` })
    } else if (isGh && !spent) {
      spent = true
      stdout = JSON.stringify({ nudge: 'Use the worker. Re-run unchanged to proceed.' })
    }
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', () => ({ result: { stdout: 'real output', stderr: '', interrupted: false } }))
  // A spawned agent's id is its prompt. Beneath every plugin, a subagent's call is an ask nobody answers (the kit
  // refuses it), the non-interactive subagent's auto-deny the guard's grants exist to settle; agent 'locked' meets a
  // deny rule instead, which no grant may override.
  on('agent.spawn', (_: unknown, e: { prompt: string }) => ({ model: 'haiku', agentId: e.prompt }))
  on('tool.check', (_: unknown, e: { agentId?: string }) =>
    e.agentId === 'locked' ? { decision: 'deny', reason: 'deny rule' } : e.agentId ? { decision: 'ask' } : { decision: 'allow' })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  return runs
}

test('Bash gh: the first call is answered NOT RUN, the re-run passes through', { options: { github_pat: 'unused' } }, async ($, on) => {
  await setup($, on, 'sGh')

  const first = await $.tool.call({ tool: 'Bash', command: 'gh pr view 5' })
  expect(first.deny).toBeUndefined()
  expect(first.result.stdout).toBe('[github-pr-toolkit] NOT RUN. Use the worker. Re-run unchanged to proceed.')

  const second = await $.tool.call({ tool: 'Bash', command: 'gh pr view 5' })
  expect(second.result.stdout).toBe('real output')
})

test('a toolkit MCP call is denied rather than answered', { options: { github_pat: 'unused' } }, async ($, on) => {
  await setup($, on, 'sMcp')

  const first = await $.tool.call({ tool: 'mcp__plugin_github-pr-toolkit_github__list_pull_requests' })
  expect(first.result).toBeUndefined()
  expect(first.deny.startsWith('[github-pr-toolkit] NOT RUN. ')).toBe(true)
})

test('a tool outside the covered set never reaches the script', { options: { github_pat: 'unused' } }, async ($, on) => {
  const runs = await setup($, on, 'sOther')

  const read = await $.tool.call({ tool: 'Read', file_path: '/x' })
  expect(read.result.stdout).toBe('real output')
  expect(runs.length).toBe(0)
})

test('the mod feeds the script the session, cwd and tool input', { options: { github_pat: 'unused' } }, async ($, on) => {
  const runs = await setup($, on, 'sFeed')
  await $.tool.call({ tool: 'Bash', command: 'gh api x' })

  const call = runs[0]
  expect(call.argv[2]).toBe('--mod-nudge')
  expect(call.input.session_id).toBe('sFeed')
  expect(call.input.cwd).toBe('/tmp')
  expect(call.input.tool_name).toBe('Bash')
  expect(call.input.tool_input).toEqual({ command: 'gh api x' })
})

const spawn = ($: any, agentId: string, subagentType: string) => $.agent.spawn({ prompt: agentId, subagentType })

test('a hard block from the guard denies the call outright, for Bash too', { options: { github_pat: 'unused' } }, async ($, on) => {
  await setup($, on, 'sMerge')
  const r = await $.tool.call({ tool: 'Bash', command: 'gh pr merge 5' })
  expect(r.result).toBeUndefined()
  expect(r.deny).toBe('[github-pr-toolkit] BLOCKED. gate: no.')
})

test("a plugin subagent's call carries its type to the guard and takes its block", { options: { github_pat: 'unused' } }, async ($, on) => {
  const runs = await setup($, on, 'sSub')
  await spawn($, 'a1', 'github-pr-toolkit:critic-worker')
  const r = await $.tool.call({ tool: 'Bash', command: 'git reset --hard', agentId: 'a1' })
  expect(r.deny).toBe('[github-pr-toolkit] BLOCKED. gate: no.')
  expect(runs[0].input.agent_id).toBe('a1')
  expect(runs[0].input.agent_type).toBe('github-pr-toolkit:critic-worker')
})

test("a guard grant becomes the call's tool.check allow", { options: { github_pat: 'unused' } }, async ($, on) => {
  await setup($, on, 'sGrant')
  await spawn($, 'a2', 'code-reviewer-general')
  const ungranted = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a2' })
  expect((ungranted.result as any)?.stdout).not.toBe('real output') // refused beneath: the grant below is what lets the call run
  const r = await $.tool.call({ tool: 'Bash', command: 'git diff origin/main', agentId: 'a2' })
  expect(r.deny).toBeUndefined()
  expect(r.result.stdout).toBe('real output')
})

test('a non-plugin subagent never reaches the guard', { options: { github_pat: 'unused' } }, async ($, on) => {
  const runs = await setup($, on, 'sOtherAgent')
  await spawn($, 'a3', 'general-purpose')
  const r = await $.tool.call({ tool: 'Bash', command: 'gh pr merge 5', agentId: 'a3' })
  expect(r.deny).toBeUndefined() // no BLOCKED from the mod; the call goes on to the normal permission flow
  expect(runs.length).toBe(0)
})

test('a guard grant never overrides a deny beneath it', { options: { github_pat: 'unused' } }, async ($, on) => {
  await setup($, on, 'sLocked')
  await spawn($, 'locked', 'code-reviewer-general')
  const r = await $.tool.call({ tool: 'Bash', command: 'git diff origin/main', agentId: 'locked' })
  expect((r.result as any)?.stdout).not.toBe('real output')
})
