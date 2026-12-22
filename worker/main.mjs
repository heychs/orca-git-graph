// Remote Git Graph worker: finds the focused workspace's repository (on this machine, or on the
// `orca serve` / SSH host that owns it) and answers the panel's requests.
import { resolveSshProgram, runGit as runGitRaw, splitArgs, SshError } from './git-runner.mjs'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { createTrace, runDiagnostics } from './diagnostics.mjs'
import { buildSnapshot, writeSnapshot } from './diff-snapshot.mjs'
import { inspectWorktreeRemoval, planBranchSync, planWorktreeRemoval } from './branch-sync.mjs'
import {
  actionCommands,
  detailCommands,
  graphCommands,
  InputError,
  parseDetails,
  parseGraph,
  selectedRef
} from './git-model.mjs'

/** @param {import('orca/worker').OrcaWorkerApi} orca */
export default function activate(orca) {
  let listCache = null

  const trace = createTrace(orca)

  // Orca accepts only strict JSON from a handler: an `undefined` field or NaN anywhere makes it
  // refuse the whole answer ("answered with a non-JSON value"). Round-trip every answer, and turn
  // a throw into an answer the panel can show, so nothing fails without a trace.
  const QUIET = new Set(['graph.fingerprint', 'git.preview', 'diag.log', 'diag.run', 'panel.alive'])
  const handle = (name, fn) =>
    orca.panels.handle(name, async (input, context) => {
      const started = Date.now()
      let result
      try {
        result = await fn(input, context)
      } catch (e) {
        trace.add('exception', { request: name, error: String(e?.stack || e) })
        result = { ok: false, error: { kind: 'exception', message: `${name}: ${e?.message || e}` } }
      }
      const failed = result && result.ok === false
      if (!QUIET.has(name) || failed) {
        trace.add(failed ? 'request-failed' : 'request', {
          request: name,
          input: input && Object.keys(input).length ? trace.clip(JSON.stringify(input), 300) : undefined,
          ms: Date.now() - started,
          error: failed ? result.error : undefined,
          commits: Array.isArray(result?.commits) ? result.commits.length : undefined
        })
      }
      try {
        return JSON.parse(JSON.stringify(result ?? null))
      } catch (e) {
        trace.add('exception', { request: name, error: `answer is not serializable: ${e.message}` })
        return { ok: false, error: { kind: 'exception', message: `${name} produced an answer that is not JSON` } }
      }
    })

  /** runGit with a trace of what ran where, how long it took and what failed. */
  async function runGit(target, commands, options) {
    const started = Date.now()
    const where = target.kind === 'ssh' ? `ssh ${target.host}:${target.cwd}` : `local ${target.cwd}`
    const summary = commands.map((c) => c.filter((a) => !a.startsWith('--format')).slice(0, 3).join(' '))
    try {
      const results = await runGitRaw(target, commands, options)
      const failures = results
        .map((r, i) => ({ r, i }))
        .filter(({ r }) => r.code !== 0)
        // `rev-parse --verify MERGE_HEAD` etc. fail on purpose when nothing is in progress.
        .filter(({ i }) => !/verify (MERGE|REBASE|CHERRY_PICK|REVERT)_HEAD|symbolic-ref/.test(commands[i].join(' ')))
      // Polls are logged only when something fails, so they don't push real requests out.
      if (!failures.length && options?.quiet) return results
      trace.add(failures.length ? 'git-nonzero' : 'git', {
        where,
        commands: summary.length > 3 ? `${summary.length} commands` : summary.join(' ; '),
        ms: Date.now() - started,
        results: `${results.length}/${commands.length}`,
        failures: failures.length
          ? failures.map(({ r, i }) => `[${r.code}] git ${summary[i]}: ${trace.clip(r.err, 400)}`).join('\n')
          : undefined
      })
      return results
    } catch (e) {
      trace.add('git-error', { where, commands: summary.join(' ; '), ms: Date.now() - started, kind: e.kind, error: trace.clip(e.message) })
      throw e
    }
  }

  async function workspaces() {
    if (listCache && Date.now() - listCache.at < 4000) return listCache.rows
    const { workspaces: rows } = await orca.host.call('workspace.list', {})
    listCache = { at: Date.now(), rows }
    return rows
  }

  async function settings() {
    const { settings: s } = await orca.host.call('settings.get', {})
    return s ?? {}
  }

  /** Parses "hostId = target" lines. */
  function hostMap(text) {
    const map = new Map()
    for (const line of String(text || '').split('\n')) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      const i = t.indexOf('=')
      if (i > 0) map.set(t.slice(0, i).trim(), t.slice(i + 1).trim())
    }
    return map
  }

  /** Builds a workspace row from a worktree id (`<repoId>::<path>`) when workspace.list lacks it. */
  function workspaceFromId(ctx) {
    let id = ctx.workspaceId || ''
    if (id.startsWith('worktree:')) id = id.slice('worktree:'.length)
    const sep = id.indexOf('::')
    if (sep <= 0) return null
    const path = id.slice(sep + 2)
    if (!path) return null
    const windowsPath = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')
    // A POSIX path seen from Windows can only be on another machine; elsewhere, check the disk.
    let looksLocal = process.platform === 'win32' ? windowsPath : false
    if (process.platform !== 'win32') {
      try {
        looksLocal = existsSync(path)
      } catch {}
    }
    return {
      id: ctx.workspaceId,
      name: ctx.displayName,
      project: path.split(/[\\/]/).filter(Boolean).slice(-2, -1)[0] ?? null,
      path,
      branch: ctx.branch,
      kind: 'worktree',
      hostId: null,
      repoId: id.slice(0, sep),
      fromId: true,
      looksLocal
    }
  }

  async function resolveTarget() {
    const ctx = await orca.host.call('workspace.readContext', {})
    if (!ctx) return { error: { kind: 'no_workspace', message: 'No workspace is focused.' } }
    const rows = await workspaces()
    let ws = ctx.workspaceId ? rows.find((w) => w.id === ctx.workspaceId) : null
    if (!ws) {
      listCache = null
      const fresh = await workspaces()
      ws =
        (ctx.workspaceId && fresh.find((w) => w.id === ctx.workspaceId)) ||
        fresh.find((w) => w.name === ctx.displayName && (w.branch ?? '') === (ctx.branch ?? '')) ||
        null
    }
    if (!ws) {
      // A desktop connected to an `orca serve` host may list none of that host's workspaces, but
      // the focused workspace's id still carries its path: `<repoId>::<path on its host>`.
      ws = workspaceFromId(ctx)
      if (ws) trace.add('workspace-from-id', { id: ctx.workspaceId, path: ws.path, hostId: ws.hostId })
    }
    if (!ws) {
      return {
        error: {
          kind: 'no_workspace',
          message: `Could not find workspace "${ctx.displayName}" (id ${ctx.workspaceId ?? 'none'}) among ${listCache?.rows.length ?? 0} workspaces Orca lists.`
        }
      }
    }
    const info = {
      workspaceId: ws.id ?? ctx.workspaceId ?? null,
      name: ws.name,
      project: ws.project ?? null,
      hostId: ws.hostId,
      path: ws.path,
      kind: ws.kind,
      ...(ws.fromId ? { resolvedFrom: 'workspace id (not in workspace.list)' } : {})
    }
    if (ws.hostId === 'local' || (!ws.hostId && !ws.fromId)) {
      return { info, target: { kind: 'local', cwd: ws.path } }
    }
    const s = await settings()
    const map = hostMap(s.sshHostMap)
    const host =
      (ws.hostId && map.get(ws.hostId)) || (ws.repoId && map.get(ws.repoId)) || String(s.sshHost || '').trim()
    if (ws.fromId && ws.looksLocal) {
      return { info: { ...info, hostId: 'local' }, target: { kind: 'local', cwd: ws.path } }
    }
    if (!host) {
      return {
        info,
        error: {
          kind: 'ssh_not_configured',
          hostId: ws.hostId ?? ws.repoId ?? 'unknown',
          message: `This workspace lives on ${ws.hostId ?? 'another host'}. Set an SSH host for it in Settings → Plugins → Remote Git Graph.`
        }
      }
    }
    info.sshHost = host
    return {
      info,
      target: {
        kind: 'ssh',
        host,
        cwd: ws.path,
        sshOptions: splitArgs(s.sshOptions),
        multiplex: s.sshMultiplex !== false,
        sshProgram: resolveSshProgram(s.sshPath)
      }
    }
  }

  function failure(error, info) {
    if (error instanceof InputError) return { ok: false, info, error: { kind: 'invalid', message: error.message } }
    if (error instanceof SshError) return { ok: false, info, error: { kind: error.kind, message: error.message } }
    orca.log(`error: ${error?.stack || error}`)
    return { ok: false, info, error: { kind: 'failed', message: String(error?.message || error) } }
  }

  handle('graph.load', async (input = {}, { signal }) => {
    const { info, target, error } = await resolveTarget()
    if (error) return { ok: false, info, error }
    const s = await settings()
    const limit = Math.min(Math.max(Number(input.limit) || Number(s.pageSize) || 300, 50), 3000)
    const opts = {
      limit,
      skip: Math.max(0, Number(input.skip) || 0),
      scope: ['current', 'selected'].includes(input.scope) ? input.scope : 'all',
      showRemotes: input.showRemotes !== false,
      showTags: input.showTags !== false,
      selected: (Array.isArray(input.selected) ? input.selected : []).slice(0, 20).map(selectedRef).filter(Boolean),
      includeHead: input.includeHead !== false
    }
    try {
      const results = await runGit(target, graphCommands(opts), { signal, timeoutMs: 60000 })
      const graph = parseGraph(results, opts)
      return { ...graph, info }
    } catch (e) {
      return failure(e, info)
    }
  })

  // A cheap fingerprint (HEAD, refs, worktree status) so the panel can auto-refresh only on change.
  handle('graph.fingerprint', async (_input, { signal }) => {
    const { target, error } = await resolveTarget()
    if (error) return { ok: false }
    try {
      const r = await runGit(
        target,
        [
          ['rev-parse', '-q', '--verify', 'HEAD'],
          ['for-each-ref', '--format=%(objectname) %(refname)'],
          ['status', '--porcelain=v1', '--untracked-files=normal']
        ],
        { signal, timeoutMs: 20000, quiet: true }
      )
      return { ok: true, key: `${target.kind}:${target.host ?? ''}:${target.cwd}\n${r.map((x) => x.out).join('\n')}` }
    } catch {
      return { ok: false }
    }
  })

  handle('commit.details', async (input = {}, { signal }) => {
    const { info, target, error } = await resolveTarget()
    if (error) return { ok: false, info, error }
    try {
      if (typeof input.sha !== 'string' || !/^[0-9a-f]{4,64}$/i.test(input.sha)) throw new InputError('Invalid commit id')
      const results = await runGit(target, detailCommands(input.sha), { signal, timeoutMs: 30000 })
      return parseDetails(results)
    } catch (e) {
      return failure(e, info)
    }
  })

  // Opens a file from the commit details in an Orca editor tab. Git gives paths from the
  // repository root; Orca wants them from the workspace folder, which can be a subfolder.
  handle('file.open', async (input = {}) => {
    const { info, error } = await resolveTarget()
    if (error) return { ok: false, info, error }
    const file = String(input.path || '')
    const root = String(input.root || info.path || '')
    if (!file || file.includes('\0')) return { ok: false, error: { kind: 'invalid', message: 'No file' } }
    const posix = !/^[A-Za-z]:[\\/]|^\\\\/.test(info.path)
    const p = posix ? path.posix : path.win32
    const abs = p.resolve(root, ...file.split('/'))
    const rel = p.relative(info.path, abs)
    if (!rel || rel.startsWith('..') || p.isAbsolute(rel)) {
      return { ok: false, error: { kind: 'outside', message: `${file} is outside this workspace folder.` } }
    }
    if (!info.workspaceId) return { ok: false, error: { kind: 'no_workspace', message: 'No workspace id to open the file in.' } }
    try {
      await orca.host.call('editor.open', { workspaceId: info.workspaceId, path: rel.split(p.sep).join('/') })
      return { ok: true }
    } catch (e) {
      const message =
        e?.code === 'capability_denied'
          ? 'Opening files needs the "workspace:write" permission. Approve the update in Settings → Plugins.'
          : `${e?.code ? `[${e.code}] ` : ''}${e?.message || e}`
      return { ok: false, error: { kind: e?.code || 'failed', message } }
    }
  })

  // Opens one file's change in a commit as a diff tab: snapshot file + the plugin's diff editor.
  handle('diff.open', async (input = {}, { signal }) => {
    const { info, target, error } = await resolveTarget()
    if (error) return { ok: false, info, error }
    if (!info.workspaceId) return { ok: false, error: { kind: 'no_workspace', message: 'No workspace id to open the diff in.' } }
    try {
      const snapshot = await buildSnapshot(target, {
        sha: input.sha,
        file: input.path,
        from: input.from,
        worktree: input.worktree === true,
        untracked: input.untracked === true,
        signal
      })
      const rel = await writeSnapshot(target, info.path, snapshot, { signal })
      trace.add('diff-snapshot', { file: input.path, sha: input.sha, snapshot: rel, bytes: snapshot.patch.length })
      await orca.host.call('editor.open', { workspaceId: info.workspaceId, path: rel })
      return { ok: true, snapshot: rel }
    } catch (e) {
      const message =
        e?.code === 'capability_denied'
          ? 'Opening diffs needs the "workspace:write" permission. Approve the update in Settings → Plugins.'
          : `${e?.code ? `[${e.code}] ` : ''}${e?.message || e}`
      return { ok: false, error: { kind: e?.code || 'failed', message } }
    }
  })

  // ---------- background watch ----------
  // The panel's own timers stop or slow down when it is hidden (another sidebar panel, Orca in the
  // background), so the worker watches instead: it checks HEAD/refs/status every few seconds and
  // fetches every few minutes while a panel has said it is alive, and tells panels when something
  // changed. The panel sends a heartbeat even while hidden.
  const watch = { aliveAt: 0, key: null, busy: false, lastFetchAt: 0, fetchStatus: null, timer: null, target: '' }
  const ALIVE_MS = 3 * 60 * 1000

  async function watchTick() {
    if (watch.busy || Date.now() - watch.aliveAt > ALIVE_MS) return
    watch.busy = true
    try {
      const s = await settings()
      const { target, error } = await resolveTarget()
      if (error || !target) return
      const where = `${target.kind}:${target.host ?? ''}:${target.cwd}`
      if (where !== watch.target) {
        // Another workspace: start over, the panel reloads on its own focus change.
        watch.target = where
        watch.key = null
      }
      const fetchMinutes = Number(s.autoFetchMinutes ?? 5)
      if (fetchMinutes > 0 && Date.now() - watch.lastFetchAt > fetchMinutes * 60000) {
        watch.lastFetchAt = Date.now()
        const [r] = await runGit(target, [['fetch', '--all', '--prune', '--quiet']], { timeoutMs: 110000, quiet: true }).catch((e) => [
          { code: 1, err: String(e.message || e) }
        ])
        watch.fetchStatus = { ok: r.code === 0, at: Date.now(), error: r.code === 0 ? null : trace.clip(r.err || `exit ${r.code}`, 400) }
        orca.panels.post('fetch.status', watch.fetchStatus)
      }
      const r = await runGit(
        target,
        [
          ['rev-parse', '-q', '--verify', 'HEAD'],
          ['for-each-ref', '--format=%(objectname) %(refname)'],
          ['status', '--porcelain=v1', '--untracked-files=normal'],
          ['stash', 'list', '--format=%H']
        ],
        { timeoutMs: 20000, quiet: true }
      )
      const key = `${where}\n${r.map((x) => x.out).join('\n')}`
      if (watch.key !== null && key !== watch.key) orca.panels.post('graph.changed', { at: Date.now() })
      watch.key = key
    } catch (e) {
      trace.add('watch-error', { error: trace.clip(String(e?.message || e), 400) })
    } finally {
      watch.busy = false
    }
  }

  async function restartWatch() {
    clearInterval(watch.timer)
    const s = await settings().catch(() => ({}))
    const seconds = Number(s.autoRefreshSeconds ?? 10)
    if (seconds > 0) watch.timer = setInterval(watchTick, Math.max(3, seconds) * 1000)
  }
  restartWatch()

  // The panel says it is open (and repeats it every minute, hidden or not).
  handle('panel.alive', async (input = {}) => {
    const wasIdle = Date.now() - watch.aliveAt > ALIVE_MS
    watch.aliveAt = Date.now()
    if (input.settingsChanged) await restartWatch()
    if (wasIdle) watchTick()
    return { ok: true, fetch: watch.fetchStatus }
  })

  // What the plugin did recently, as text to paste into a bug report.
  handle('diag.log', async () => ({ ok: true, text: trace.text(200) || '(nothing recorded yet)' }))

  // A step-by-step self-check (settings, workspace lookup, ssh, remote git, graph commands).
  handle('diag.run', async () => ({
    ok: true,
    text: await runDiagnostics(orca, { trace, settings, hostMap, resolveTarget, runGit, graphCommands })
  }))

  // The working tree's changed files, like Source Control: staged, unstaged, untracked, conflicts.
  handle('worktree.status', async (_input, { signal }) => {
    const { info, target, error } = await resolveTarget()
    if (error) return { ok: false, info, error }
    try {
      const [st, staged, unstaged] = await runGit(
        target,
        [
          ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
          ['diff', '--cached', '--numstat', '-z', '-M'],
          ['diff', '--numstat', '-z', '-M']
        ],
        { signal, timeoutMs: 30000 }
      )
      if (st.code !== 0) return { ok: false, error: { kind: 'git_failed', message: st.err } }
      const counts = new Map()
      for (const r of [staged, unstaged]) {
        const np = r.out.split('\0')
        for (let i = 0; i < np.length; ) {
          const head = np[i++]
          if (!head) continue
          const [add, del, p] = head.split('\t')
          let file = p
          if (p === '') {
            i++
            file = np[i++]
          }
          const c = counts.get(file) || { add: 0, del: 0, binary: false }
          if (add === '-') c.binary = true
          else {
            c.add += Number(add)
            c.del += Number(del)
          }
          counts.set(file, c)
        }
      }
      const files = []
      const parts = st.out.split('\0')
      for (let i = 0; i < parts.length; ) {
        const entry = parts[i++]
        if (!entry || entry.length < 4) continue
        const x = entry[0]
        const y = entry[1]
        const file = entry.slice(3)
        // Renames and copies carry the old path in the next field.
        const from = x === 'R' || x === 'C' || y === 'R' || y === 'C' ? parts[i++] : null
        const conflict = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
        const c = counts.get(file)
        files.push({
          path: file,
          from,
          index: x,
          work: y,
          group: conflict ? 'conflict' : x === '?' ? 'untracked' : x !== ' ' && y === ' ' ? 'staged' : x !== ' ' ? 'both' : 'changed',
          add: c && !c.binary ? c.add : null,
          del: c && !c.binary ? c.del : null
        })
        if (files.length >= 2000) break
      }
      return { ok: true, files, truncated: files.length >= 2000 }
    } catch (e) {
      return failure(e, info)
    }
  })

  // What removing a branch's worktree would lose, for the warning before it.
  handle('worktree.inspect', async (input = {}, { signal }) => {
    const { target, error } = await resolveTarget()
    if (error) return { ok: false, error }
    const facts = await inspectWorktreeRemoval(target, input.branch, (t, c) => runGit(t, c, { signal, timeoutMs: 30000, quiet: true }))
    return facts.error ? { ok: false, error: { kind: 'invalid', message: facts.error } } : { ok: true, ...facts }
  })

  // The exact commands an action would run, shown in the confirmation dialog before it runs.
  handle('git.preview', async (input = {}, { signal }) => {
    if (input.action === 'removeWorktreeBranch') {
      const { target, error } = await resolveTarget()
      if (error) return { ok: false, error }
      const plan = await planWorktreeRemoval(target, input.args, (t, c) => runGit(t, c, { signal, timeoutMs: 30000, quiet: true }))
      return plan.error ? { ok: false, error: { kind: 'invalid', message: plan.error } } : { ok: true, commands: plan.lines }
    }
    if (input.action === 'syncBranch') {
      const { target, error } = await resolveTarget()
      if (error) return { ok: false, error }
      const plan = await planBranchSync(target, input.args, (t, c) => runGit(t, c, { signal, timeoutMs: 30000, quiet: true }))
      return plan.error ? { ok: false, error: { kind: 'invalid', message: plan.error } } : { ok: true, commands: plan.lines }
    }
    try {
      const commands = actionCommands(input.action, input.args)
      const q = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)
      return { ok: true, commands: commands.map((c) => ['git', ...c].map(q).join(' ')) }
    } catch (e) {
      return { ok: false, error: { kind: 'invalid', message: String(e?.message || e) } }
    }
  })

  handle('git.action', async (input = {}, { signal }) => {
    const { info, target, error } = await resolveTarget()
    if (error) return { ok: false, info, error }
    try {
      let results
      if (input.action === 'removeWorktreeBranch') {
        const plan = await planWorktreeRemoval(target, input.args, (t, c) => runGit(t, c, { signal, timeoutMs: 30000 }))
        if (plan.error) return { ok: false, info, error: { kind: 'invalid', message: plan.error } }
        results = await runGit(target, plan.steps[0].commands, { signal, timeoutMs: 110000, stopOnError: true })
        trace.add('remove-worktree', { branch: input.args?.branch, path: plan.facts.path, lines: plan.lines.join(' ; ') })
      } else if (input.action === 'syncBranch') {
        // Possibly in another worktree: plan (which re-reads where the branch is checked out,
        // never trusting a path from the panel), then run each step where it belongs.
        const plan = await planBranchSync(target, input.args, (t, c) => runGit(t, c, { signal, timeoutMs: 30000 }))
        if (plan.error) return { ok: false, info, error: { kind: 'invalid', message: plan.error } }
        results = []
        for (const step of plan.steps) {
          const r = await runGit(step.target, step.commands, { signal, timeoutMs: 110000, stopOnError: true })
          results.push(...r)
          if (r.some((x) => x.code !== 0)) break
        }
        trace.add('sync-branch', { branch: input.args?.branch, mode: input.args?.mode, where: plan.where, lines: plan.lines.join(' ; ') })
      } else {
        const commands = actionCommands(input.action, input.args)
        results = await runGit(target, commands, { signal, timeoutMs: 110000, stopOnError: true })
      }
      const failed = results.find((r) => r.code !== 0)
      const output = results
        .map((r) => [r.out, r.err].filter((x) => x && x.trim()).join('\n'))
        .join('\n')
        .trim()
      orca.log(`${input.action} on ${info.hostId ?? 'local'}:${info.path} → ${failed ? `exit ${failed.code}` : 'ok'}`)
      if (input.action === 'fetch') {
        watch.lastFetchAt = Date.now()
        watch.fetchStatus = { ok: !failed, at: Date.now(), error: failed ? trace.clip(output, 400) : null }
      }
      return failed
        ? { ok: false, info, error: { kind: 'git_failed', message: output || `git exited with ${failed.code}` } }
        : { ok: true, output }
    } catch (e) {
      return failure(e, info)
    }
  })
}
