// Brings a local branch in line with the branch it tracks (fast-forward, or reset to it) without
// checking it out here. Git won't move a branch that another worktree has checked out, and
// `git checkout` refuses it, so when one does, the commands run in that worktree instead.
import { isRefName } from './git-model.mjs'

/** `git worktree list --porcelain` → [{ path, head, branch|null, bare, detached }] */
export function parseWorktrees(text) {
  const out = []
  let cur = null
  for (const line of String(text || '').split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9), head: null, branch: null, bare: false, detached: false }
      out.push(cur)
    } else if (!cur) continue
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5)
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '')
    else if (line === 'bare') cur.bare = true
    else if (line === 'detached') cur.detached = true
  }
  return out
}

const same = (a, b) => String(a).replace(/[\\/]+$/, '') === String(b).replace(/[\\/]+$/, '')

/**
 * Works out what a sync would run, and where. `run(target, commands)` runs git and returns results.
 * Returns { steps: [{ target, commands }], lines: [human-readable], where } or { error }.
 */
export async function planBranchSync(target, args, run) {
  const branch = args?.branch
  const mode = args?.mode
  if (!isRefName(branch)) return { error: `Invalid branch: ${branch}` }
  if (mode !== 'ff' && mode !== 'reset') return { error: 'Invalid mode' }

  const [top, wts, up, dirtyHere] = await run(target, [
    ['rev-parse', '--show-toplevel'],
    ['worktree', 'list', '--porcelain'],
    ['for-each-ref', '--format=%(upstream)%09%(upstream:short)%09%(upstream:remotename)', `refs/heads/${branch}`],
    ['status', '--porcelain=v1', '--untracked-files=no']
  ])
  if (up.code !== 0 || !up.out.trim()) return { error: `No local branch named ${branch}` }
  const [upstreamFull, upstreamShort, remoteName] = up.out.trim().split('\t')
  if (!upstreamFull) return { error: `${branch} doesn't track a remote branch` }

  const here = top.out.trim()
  const holder = parseWorktrees(wts.out).find((w) => w.branch === branch) || null
  const elsewhere = holder && !same(holder.path, here)
  const wtTarget = holder ? { ...target, cwd: holder.path } : null
  const steps = []
  const lines = []

  // Fetch the remote first, so "origin/staging" is what the server has now.
  if (args.fetch !== false && remoteName && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remoteName)) {
    steps.push({ target, commands: [['fetch', '--prune', remoteName]] })
    lines.push(`git fetch --prune ${remoteName}`)
  }

  if (mode === 'ff') {
    if (holder) {
      steps.push({ target: wtTarget, commands: [['merge', '--ff-only', upstreamFull]] })
      lines.push(`${elsewhere ? `in ${holder.path}: ` : ''}git merge --ff-only ${upstreamShort}`)
    } else {
      // Not checked out anywhere: move the ref only if it is a fast-forward.
      steps.push({ target, commands: [['fetch', '.', `${upstreamFull}:refs/heads/${branch}`]] })
      lines.push(`git fetch . ${upstreamShort}:${branch}   (fast-forward only)`)
    }
  } else if (holder) {
    // Resetting a checked-out branch rewrites that worktree's files: refuse to drop changes
    // silently.
    const [st] = elsewhere
      ? await run(wtTarget, [['status', '--porcelain=v1', '--untracked-files=no']])
      : [dirtyHere]
    const dirty = st.out.split('\n').filter(Boolean).length
    if (dirty && !args.discard) {
      return {
        error: `${holder.path} has ${dirty} uncommitted change${dirty > 1 ? 's' : ''}. Tick "Discard uncommitted changes" to reset anyway, or commit or stash them first.`,
        dirty,
        where: holder.path
      }
    }
    steps.push({ target: wtTarget, commands: [['reset', '--hard', upstreamFull]] })
    lines.push(`${elsewhere ? `in ${holder.path}: ` : ''}git reset --hard ${upstreamShort}`)
  } else {
    steps.push({ target, commands: [['branch', '--force', branch, upstreamFull]] })
    lines.push(`git branch --force ${branch} ${upstreamShort}`)
  }
  return { steps, lines, where: holder ? holder.path : null, elsewhere: Boolean(elsewhere), upstream: upstreamShort }
}

/**
 * What removing the worktree that has `branch` checked out would throw away, and whether it is
 * allowed at all. Read fresh from git every time; nothing from the panel is trusted.
 */
export async function inspectWorktreeRemoval(target, branch, run) {
  if (!isRefName(branch)) return { error: `Invalid branch: ${branch}` }
  const [top, wts] = await run(target, [
    ['rev-parse', '--show-toplevel'],
    ['worktree', 'list', '--porcelain']
  ])
  const all = parseWorktrees(wts.out)
  const holder = all.find((w) => w.branch === branch)
  if (!holder) return { error: `${branch} is not checked out in any worktree` }
  if (same(holder.path, top.out.trim())) return { error: `${branch} is checked out in this worktree; switch to another branch first` }
  // The first entry is the main worktree (the repository itself): git never removes it.
  if (all[0] && same(all[0].path, holder.path)) return { error: `${holder.path} is the main worktree of the repository; it can't be removed` }
  const wtTarget = { ...target, cwd: holder.path }
  const [status, ignored] = await run(wtTarget, [
    ['status', '--porcelain=v1', '--untracked-files=all'],
    ['status', '--porcelain=v1', '--ignored=traditional', '--untracked-files=normal']
  ])
  const [unmerged] = await run(target, [
    // Commits on this branch that no other branch or remote branch has.
    ['rev-list', '--count', `refs/heads/${branch}`, '--not', `--exclude=${branch}`, '--branches', '--remotes']
  ])
  const changes = status.code === 0 ? status.out.split('\n').filter(Boolean) : []
  const ignoredTop = ignored.code === 0
    ? ignored.out.split('\n').filter((l) => l.startsWith('!! ')).map((l) => l.slice(3))
    : []
  return {
    path: holder.path,
    reachable: status.code === 0,
    changes: changes.filter((l) => !l.startsWith('??')).length,
    untracked: changes.filter((l) => l.startsWith('??')).length,
    ignored: ignoredTop.slice(0, 12),
    ignoredCount: ignoredTop.length,
    unmerged: unmerged.code === 0 ? Number(unmerged.out.trim()) || 0 : null
  }
}

/** The commands that remove the worktree and then the branch, after checking it is allowed. */
export async function planWorktreeRemoval(target, args, run) {
  const facts = await inspectWorktreeRemoval(target, args?.branch, run)
  if (facts.error) return facts
  const dirty = facts.changes + facts.untracked
  if (dirty && !args.force) {
    return { error: `${facts.path} has ${dirty} uncommitted or untracked file${dirty > 1 ? 's' : ''}. Tick "Discard uncommitted changes" to remove it anyway.`, facts }
  }
  if (facts.unmerged && !args.forceBranch) {
    return { error: `${args.branch} has ${facts.unmerged} commit${facts.unmerged > 1 ? 's' : ''} no other branch has. Tick "Delete even if not merged" to delete it anyway.`, facts }
  }
  const remove = ['worktree', 'remove', ...(args.force ? ['--force'] : []), facts.path]
  const del = ['branch', args.forceBranch ? '-D' : '-d', args.branch]
  return {
    facts,
    steps: [{ target, commands: [remove, del] }],
    lines: [`git worktree remove ${args.force ? '--force ' : ''}${facts.path}`, `git branch ${args.forceBranch ? '-D' : '-d'} ${args.branch}`]
  }
}
