// A small in-memory trace of what the plugin did, and a step-by-step self-check, both rendered
// as plain text the person can copy and paste into a bug report.
import { readFileSync } from 'node:fs'
import os from 'node:os'
import { childEnv, resolveSshProgram, runRaw, shq, sshBaseArgs, sshCandidatesOnPath } from './git-runner.mjs'

const MAX_ENTRIES = 200
const MAX_TEXT = 1500

const clip = (text, max = MAX_TEXT) => {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, max)}… [${s.length - max} more chars]` : s
}

export function createTrace(orca) {
  const entries = []
  function add(kind, data) {
    const entry = { t: new Date().toISOString(), kind, ...data }
    entries.push(entry)
    if (entries.length > MAX_ENTRIES) entries.shift()
    // Also into `orca plugin logs`, one line each.
    try {
      orca.log(`[${kind}] ${JSON.stringify(data).slice(0, 600)}`)
    } catch {}
  }
  function text(limit = 60) {
    return entries
      .slice(-limit)
      .map((e) => {
        const { t, kind, ...rest } = e
        const body = Object.entries(rest)
          .filter(([, v]) => v !== undefined && v !== '' && v !== null)
          .map(([k, v]) => {
            const value = typeof v === 'string' ? v : JSON.stringify(v)
            return value.includes('\n') ? `  ${k}:\n${indent(value, '    ')}` : `  ${k}: ${value}`
          })
          .join('\n')
        return `${t.slice(11, 23)} ${kind}\n${body}`
      })
      .join('\n')
  }
  return { add, text, clip }
}

const indent = (text, pad) =>
  String(text)
    .split('\n')
    .map((l) => pad + l)
    .join('\n')

function pluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')).version
  } catch {
    return 'unknown'
  }
}

/**
 * Runs each check in order and reports what it saw. Never throws: a failing step is reported
 * and the next steps still run where they can.
 */
export async function runDiagnostics(orca, { trace, settings, hostMap, resolveTarget, runGit, graphCommands }) {
  const lines = []
  const section = (title) => lines.push('', `## ${title}`)
  const kv = (k, v) => lines.push(`${k}: ${v}`)
  const block = (label, text, max = MAX_TEXT) => {
    const t = String(text ?? '').trim()
    lines.push(t ? `${label}:\n${indent(clip(t, max), '    ')}` : `${label}: (empty)`)
  }
  const step = async (title, fn) => {
    const started = Date.now()
    try {
      const ok = await fn()
      lines.push(`→ ${ok === false ? 'FAIL' : 'ok'} (${Date.now() - started} ms): ${title}`)
      return ok !== false
    } catch (e) {
      lines.push(`→ ERROR (${Date.now() - started} ms): ${title}: ${e?.code ? `[${e.code}] ` : ''}${e?.message || e}`)
      return false
    }
  }

  lines.push('# Remote Git Graph diagnostics', `generated ${new Date().toISOString()}`)

  section('Environment (desktop, where the plugin worker runs)')
  kv('plugin version', pluginVersion())
  kv('host API', orca.api ? `${orca.api.major}.${orca.api.minor}` : 'unknown')
  kv('granted capabilities', (orca.grantedCapabilities || []).join(', ') || 'unknown')
  kv('platform', `${process.platform} ${os.release()} ${process.arch}`)
  kv('node', process.version)
  kv('SSH_AUTH_SOCK set', Boolean(process.env.SSH_AUTH_SOCK))
  kv('env names present', Object.keys(process.env).sort().join(' '))
  kv('home', `HOME=${process.env.HOME ?? ''} USERPROFILE=${process.env.USERPROFILE ?? ''}`)
  kv('PATH', clip(process.env.PATH || '', 400))

  section('Plugin settings')
  let s = {}
  await step('settings.get', async () => {
    s = await settings()
    kv('sshHost', JSON.stringify(s.sshHost ?? ''))
    kv('sshHostMap', JSON.stringify(s.sshHostMap ?? ''))
    kv('parsed host map', JSON.stringify([...hostMap(s.sshHostMap)]))
    kv('sshOptions', JSON.stringify(s.sshOptions ?? ''))
    kv('sshMultiplex', String(s.sshMultiplex))
    kv('sshPath', JSON.stringify(s.sshPath ?? ''))
    kv('pageSize / autoRefreshSeconds', `${s.pageSize} / ${s.autoRefreshSeconds}`)
  })

  section('Focused workspace')
  let ctx = null
  await step('workspace.readContext', async () => {
    ctx = await orca.host.call('workspace.readContext', {})
    kv('context', JSON.stringify(ctx ? { ...ctx, terminals: ctx.terminals?.length } : null))
    return Boolean(ctx)
  })
  await step('workspace.list', async () => {
    const { workspaces, truncated } = await orca.host.call('workspace.list', {})
    kv('workspaces listed', `${workspaces.length}${truncated ? ' (truncated)' : ''}`)
    const hosts = {}
    for (const w of workspaces) hosts[w.hostId ?? 'null'] = (hosts[w.hostId ?? 'null'] || 0) + 1
    kv('host ids', JSON.stringify(hosts))
    const match = ctx?.workspaceId ? workspaces.find((w) => w.id === ctx.workspaceId) : null
    kv('match by id', match ? JSON.stringify(match) : 'none')
    if (!match && ctx) {
      const byName = workspaces.filter((w) => w.name === ctx.displayName)
      kv('rows with the same name', JSON.stringify(byName.slice(0, 5)))
    }
    return Boolean(match)
  })

  section('Resolved target')
  let resolved = null
  await step('resolve target', async () => {
    resolved = await resolveTarget()
    kv('info', JSON.stringify(resolved.info ?? null))
    if (resolved.error) kv('error', JSON.stringify(resolved.error))
    if (resolved.target) {
      const { kind, host, cwd, sshOptions, multiplex } = resolved.target
      kv('target', JSON.stringify({ kind, host, cwd, sshOptions, multiplex }))
    }
    return Boolean(resolved.target)
  })

  const target = resolved?.target
  if (target?.kind === 'ssh') {
    section('SSH')
    kv('ssh program used', target.sshProgram || 'ssh')
    const candidates = sshCandidatesOnPath()
    kv('ssh programs on PATH', candidates.length ? '' : '(none)')
    for (const c of candidates) lines.push(`    ${c}`)
    const programs = [...new Set([target.sshProgram || 'ssh', ...candidates.slice(0, 5)])]
    for (const program of programs) {
      await step(`${program} -V`, async () => {
        const r = await runRaw(program, ['-V'], 5000)
        kv('  exit', r.code)
        block('  output', `${r.out}${r.err}`)
        return r.code === 0
      })
    }
    if (process.platform === 'win32') {
      // Same check with the worker's environment exactly as Orca gives it, to show whether the
      // restored Windows folders are what makes the difference.
      await step(`${programs[0]} -V with Orca's unmodified worker environment`, async () => {
        const r = await runRaw(programs[0], ['-V'], 5000, null, { ...process.env })
        kv('  exit', r.code)
        block('  output', `${r.out}${r.err}`)
        return r.code === 0
      })
      const added = Object.keys(childEnv()).filter((k) => !(k in process.env))
      kv('added for child programs', added.join(' ') || '(none)')
    }
    const program = target.sshProgram || 'ssh'
    const base = sshBaseArgs(target)
    kv('ssh argv', JSON.stringify([program, ...base, 'sh -s']))
    await step('connect and inspect the remote shell', async () => {
      const probe = [
        'echo "user=$(id -un) host=$(hostname)"',
        'echo "login shell=$SHELL"',
        'echo "git=$(command -v git || echo MISSING)"',
        'git --version 2>&1',
        `if [ -d ${shq(target.cwd)} ]; then echo "path exists"; else echo "path MISSING: ${target.cwd.replace(/["$`\\]/g, '')}"; fi`,
        `cd ${shq(target.cwd)} 2>&1 && git rev-parse --show-toplevel 2>&1 && git rev-parse --abbrev-ref HEAD 2>&1`
      ].join('\n')
      const r = await runRaw(program, ['-v', ...base, 'sh -s'], 25000, `${probe}\nexit 0\n`)
      kv('exit', r.code)
      kv('time', `${r.ms} ms`)
      block('stdout', r.out)
      // -v: ssh's own debug lines show where the connection stops (DNS, auth, host key).
      block('stderr (ssh -v)', r.err.split('\n').slice(-60).join('\n'), 6000)
      return r.code === 0 && !/MISSING/.test(r.out)
    })
  } else if (target?.kind === 'local') {
    section('Local git')
    await step('git --version (on this computer)', async () => {
      const r = await runRaw('git', ['--version'], 5000)
      kv('exit', r.code)
      block('output', `${r.out}${r.err}`)
      return r.code === 0
    })
  }

  if (target) {
    section('Graph load (same commands the panel runs)')
    await step('graph commands', async () => {
      const commands = graphCommands({ limit: 20, skip: 0, scope: 'all', showRemotes: true, showTags: true })
      const results = await runGit(target, commands, { timeoutMs: 30000 })
      results.forEach((r, i) => {
        const name = commands[i].filter((a) => !a.startsWith('--format')).slice(0, 4).join(' ')
        const out = r.out.trim().split('\n')
        lines.push(`  [${r.code}] git ${name}  (${out.filter(Boolean).length} lines)${r.err ? `\n${indent(clip(r.err, 500), '      ')}` : ''}`)
      })
      kv('commands / results', `${commands.length} / ${results.length}`)
      return results.length === commands.length && results[0].code === 0
    })
  }

  section('Recent activity (newest last)')
  lines.push(trace.text(40) || '(nothing recorded yet)')
  return lines.join('\n')
}
