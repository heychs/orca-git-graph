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
