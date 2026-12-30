// Git commands the panel needs, and parsers for their output.

import { parseWorktrees } from './branch-sync.mjs'

const US = '\x1f'
const RS = '\x1e'

export const LOG_FORMAT = `--format=%H${'%x1f'}%P${'%x1f'}%an${'%x1f'}%ae${'%x1f'}%at${'%x1f'}%s${'%x1e'}`
const REF_FORMAT = '--format=%(objectname)%1f%(*objectname)%1f%(refname)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(HEAD)'

/** Commands for one graph load, in the order parseGraph expects. */
export function graphCommands({ limit, skip, scope, showRemotes, showTags, selected = [], includeHead = true }) {
  // Selected branches go in as globs, so a branch deleted since it was picked matches nothing
  // instead of failing the whole log with "bad revision". A glob without ?, * or [ gets "/*"
  // added by git, so the last character is wrapped in brackets: refs/heads/mai[n] matches only
  // refs/heads/main (ref names can't contain brackets themselves).
  const exact = (full) => `${full.slice(0, -1)}[${full.slice(-1)}]`
  const selectedRevs = selected.map((r) => `--glob=${exact(r.full)}`)
  const revs =
    scope === 'current'
      ? ['HEAD']
      : scope === 'selected' && selectedRevs.length
        ? [...selectedRevs, ...(includeHead ? ['HEAD'] : [])]
        : ['--branches', ...(showRemotes ? ['--remotes'] : []), ...(showTags ? ['--tags'] : []), 'HEAD']
  const compare =
    scope === 'selected' && selected.length === 2
      ? [['rev-list', '--left-right', '--count', `${selected[0].full}...${selected[1].full}`, '--']]
      : []
  return [
    ['rev-parse', '--show-toplevel'],
    ['symbolic-ref', '-q', '--short', 'HEAD'],
    ['rev-parse', '-q', '--verify', 'HEAD'],
    ['for-each-ref', REF_FORMAT, 'refs/heads', 'refs/remotes', 'refs/tags'],
    ['status', '--porcelain=v1', '--untracked-files=normal'],
    ['rev-parse', '-q', '--verify', 'MERGE_HEAD'],
    ['rev-parse', '-q', '--verify', 'REBASE_HEAD'],
    ['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'],
    ['rev-parse', '-q', '--verify', 'REVERT_HEAD'],
    ['remote'],
    ['stash', 'list', `--format=%H${'%x1f'}%P${'%x1f'}%gd${'%x1f'}%at${'%x1f'}%an${'%x1f'}%s`],
    ['worktree', 'list', '--porcelain'],
    ['log', '--date-order', LOG_FORMAT, `--max-count=${limit + 1}`, `--skip=${skip}`, ...revs, '--'],
    ...compare
  ]
}

/** Checks a picked branch and gives its full ref name: {type: 'head'|'remote', name}. */
export function selectedRef(r) {
  if (!r || (r.type !== 'head' && r.type !== 'remote') || !isRefName(r.name)) return null
  return { type: r.type, name: r.name, full: `${r.type === 'head' ? 'refs/heads' : 'refs/remotes'}/${r.name}` }
}

export function parseGraph(results, { limit }) {
  const [top, sym, head, refs, status, merge, rebase, pick, revert, remotes, stash, worktrees, log, compare] = results
  if (top.code !== 0) {
    return { ok: false, error: { kind: 'not_repo', message: top.err || 'Not a Git repository' } }
  }
  const commits = []
  // An empty repository (no commits yet) makes `log` fail; show it as empty instead.
  if (log.code === 0) {
    for (const record of log.out.split(RS)) {
      const line = record.replace(/^\n+/, '')
      if (!line) continue
      const [h, p, an, ae, at, s] = line.split(US)
      commits.push({ h, p: p ? p.split(' ') : [], an, ae, at: Number(at), s: s ?? '' })
    }
  } else if (head.code === 0) {
    return { ok: false, error: { kind: 'git_failed', message: log.err || 'git log failed' } }
  }
  const hasMore = commits.length > limit
  if (hasMore) commits.length = limit

  const refList = []
  for (const line of refs.out.split('\n')) {
    if (!line) continue
    const [obj, peeled, name, upstream, track, isHead] = line.split(US)
    const sha = peeled || obj
    if (name.startsWith('refs/heads/')) {
      refList.push({ type: 'head', name: name.slice(11), sha, upstream: upstream || null, track: track || '', current: isHead === '*' })
    } else if (name.startsWith('refs/remotes/')) {
      const short = name.slice(13)
      if (short.endsWith('/HEAD')) continue
      refList.push({ type: 'remote', name: short, sha })
    } else if (name.startsWith('refs/tags/')) {
      refList.push({ type: 'tag', name: name.slice(10), sha, annotated: Boolean(peeled) })
    }
  }

  const changes = status.out.split('\n').filter(Boolean)
  const operation = merge.code === 0 ? 'merge' : rebase.code === 0 ? 'rebase' : pick.code === 0 ? 'cherry-pick' : revert.code === 0 ? 'revert' : null
  return {
    ok: true,
    root: top.out.trim(),
    branch: sym.code === 0 ? sym.out.trim() : null,
    head: head.code === 0 ? head.out.trim() : null,
    refs: refList,
    remotes: remotes.out.split('\n').filter(Boolean),
    // Each stash is a commit whose first parent is the commit it was made on.
    stashes:
      stash.code === 0
        ? stash.out
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const [h, p, ref, at, an, s] = line.split(US)
              return { h, base: (p || '').split(' ')[0] || null, ref, at: Number(at) || 0, an: an ?? '', s: s ?? '' }
            })
        : [],
    uncommitted: {
      total: changes.length,
      untracked: changes.filter((l) => l.startsWith('??')).length
    },
    operation,
    // Where each branch is checked out; another worktree's branch can't be checked out here.
    worktrees: worktrees.code === 0 ? parseWorktrees(worktrees.out).filter((w) => !w.bare) : [],
    commits,
    hasMore,
    // Two picked branches: commits only on the first (left) and only on the second (right).
    compare:
      compare && compare.code === 0 && /^\d+\s+\d+/.test(compare.out.trim())
        ? { left: Number(compare.out.trim().split(/\s+/)[0]), right: Number(compare.out.trim().split(/\s+/)[1]) }
        : null
  }
}

export function detailCommands(sha) {
  return [
    ['show', '--no-patch', `--format=%H${'%x1f'}%P${'%x1f'}%an${'%x1f'}%ae${'%x1f'}%at${'%x1f'}%cn${'%x1f'}%ce${'%x1f'}%ct${'%x1f'}%B`, sha, '--'],
    // Merges are shown against their first parent, as most Git UIs do.
    ['show', '--format=', '-M', '--numstat', '-z', '--diff-merges=first-parent', sha, '--'],
    ['show', '--format=', '-M', '--name-status', '-z', '--diff-merges=first-parent', sha, '--'],
    ['branch', '-a', '--contains', sha, '--format=%(refname)']
  ]
}

export function parseDetails([show, numstat, names, contains]) {
  if (show.code !== 0) return { ok: false, error: { kind: 'git_failed', message: show.err } }
  const [h, p, an, ae, at, cn, ce, ct, ...body] = show.out.split(US)
  const files = []
  // --name-status -z: STATUS\0path\0 (or R100\0old\0new\0)
  const parts = names.out.split('\0')
  for (let i = 0; i < parts.length; ) {
    const st = parts[i++]
    if (!st) continue
    if (st[0] === 'R' || st[0] === 'C') files.push({ status: st[0], from: parts[i++], path: parts[i++] })
    else files.push({ status: st[0], path: parts[i++] })
  }
  // --numstat -z: "add\tdel\tpath\0" or "add\tdel\t\0old\0new\0"
  const stats = []
  const np = numstat.out.split('\0')
  for (let i = 0; i < np.length; ) {
    const head = np[i++]
    if (!head) continue
    const [add, del, path] = head.split('\t')
    let file = path
    if (path === '') {
      i++
      file = np[i++]
    }
    stats.push({ path: file, add: add === '-' ? null : Number(add), del: del === '-' ? null : Number(del) })
  }
  for (const f of files) {
    const s = stats.find((x) => x.path === f.path)
    if (s) Object.assign(f, { add: s.add, del: s.del })
  }
  return {
    ok: true,
    commit: {
      h,
      p: p ? p.split(' ') : [],
      an,
      ae,
      at: Number(at),
      cn,
      ce,
      ct: Number(ct),
      body: body.join(US).replace(/\n+$/, '')
    },
    files: files.slice(0, 500),
    filesTruncated: files.length > 500,
    branches:
      contains.code === 0
        ? contains.out
            .split('\n')
            .filter((r) => r && !/^refs\/remotes\/[^/]+\/HEAD$/.test(r))
            .map((r) => r.replace(/^refs\/(heads|remotes)\//, ''))
            .slice(0, 50)
        : []
  }
}

// ---------- actions ----------

const SHA = /^[0-9a-f]{4,64}$/i
const REMOTE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Same rules as `git check-ref-format --branch`, close enough to refuse anything unsafe. */
export function isRefName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 250 &&
    !name.startsWith('-') &&
    !name.startsWith('/') &&
    !name.endsWith('/') &&
    !name.endsWith('.') &&
    !name.endsWith('.lock') &&
    !name.includes('..') &&
    !name.includes('//') &&
    !name.includes('@{') &&
    name !== '@' &&
    !/[\s~^:?*[\\\x00-\x1f\x7f]/.test(name) &&
    !name.split('/').some((part) => part.startsWith('.'))
  )
}

class InputError extends Error {}

function need(test, message) {
  if (!test) throw new InputError(message)
}
const sha = (v) => (need(typeof v === 'string' && SHA.test(v), 'Invalid commit id'), v)
const ref = (v) => (need(isRefName(v), `Invalid name: ${v}`), v)
const remote = (v) => (need(typeof v === 'string' && REMOTE.test(v), `Invalid remote: ${v}`), v)
const mode = (v) => (need(['soft', 'mixed', 'hard'].includes(v), 'Invalid reset mode'), v)
const stashRef = (v) => (need(typeof v === 'string' && /^stash@\{\d{1,5}\}$/.test(v), 'Invalid stash'), v)
const target = (v) => (typeof v === 'string' && SHA.test(v) ? v : ref(v))

/**
 * The git commands for one action. Input comes from the panel; every value is checked here and
 * passed as its own argument, never through a shell.
 */
export function actionCommands(action, a = {}) {
  switch (action) {
    case 'checkout':
      return [['checkout', ref(a.branch)]]
    case 'checkoutDetached':
      return [['checkout', '--detach', target(a.target)]]
    case 'checkoutRemote':
      return [['checkout', '-b', ref(a.local), '--track', `refs/remotes/${ref(a.remoteBranch)}`]]
    case 'createBranch':
      return a.checkout
        ? [['checkout', '-b', ref(a.name), target(a.target)]]
        : [['branch', ref(a.name), target(a.target)]]
    case 'renameBranch':
      return [['branch', '-m', ref(a.from), ref(a.to)]]
    case 'deleteBranch':
      return [['branch', a.force ? '-D' : '-d', ref(a.name)]]
    case 'deleteRemoteBranch':
      return [['push', remote(a.remote), '--delete', ref(a.name)]]
    case 'createTag':
      return a.message
        ? [['tag', '-a', ref(a.name), '-m', String(a.message).slice(0, 10000), target(a.target)]]
        : [['tag', ref(a.name), target(a.target)]]
    case 'deleteTag':
      return [['tag', '-d', ref(a.name)]]
    case 'pushTag':
      return [['push', remote(a.remote), `refs/tags/${ref(a.name)}`]]
    case 'deleteRemoteTag':
      return [['push', remote(a.remote), '--delete', `refs/tags/${ref(a.name)}`]]
    case 'pushBranch':
      return [
        [
          'push',
          ...(a.setUpstream ? ['--set-upstream'] : []),
          ...(a.forceWithLease ? ['--force-with-lease'] : []),
          remote(a.remote),
          `${ref(a.name)}:${ref(a.name)}`
        ]
      ]
    case 'pushUpstream':
      // The current branch to the branch it tracks, which may have another name.
      return [['push', remote(a.remote), `HEAD:refs/heads/${ref(a.branch)}`]]
    case 'pull':
      return [['pull', a.rebase ? '--rebase' : a.ffOnly ? '--ff-only' : '--no-rebase', '--no-edit']]
    case 'fetch':
      return [['fetch', '--all', '--prune', ...(a.tags ? ['--tags'] : [])]]
    case 'merge':
      return [
        [
          'merge',
          ...(a.squash ? ['--squash'] : a.noCommit ? ['--no-commit'] : ['--no-edit']),
          // --no-commit cannot stop a fast-forward, so it always needs --no-ff.
          ...((a.noFf || a.noCommit) && !a.squash ? ['--no-ff'] : []),
          target(a.target)
        ]
      ]
    case 'rebase':
      return [['rebase', target(a.target)]]
    case 'cherryPick':
      return [['cherry-pick', ...(a.merge ? ['-m', '1'] : []), ...(a.noCommit ? ['--no-commit'] : []), sha(a.target)]]
    case 'revert':
      return [['revert', '--no-edit', ...(a.merge ? ['-m', '1'] : []), sha(a.target)]]
    case 'reset':
      return [['reset', `--${mode(a.mode)}`, target(a.target)]]
    case 'stash':
      return [['stash', 'push', '--include-untracked']]
    case 'stashPop':
      return [['stash', 'pop', ...(a.ref ? [stashRef(a.ref)] : [])]]
    case 'stashApply':
      return [['stash', 'apply', ...(a.index ? ['--index'] : []), stashRef(a.ref)]]
    case 'stashDrop':
      return [['stash', 'drop', stashRef(a.ref)]]
    case 'stashBranch':
      return [['stash', 'branch', ref(a.name), stashRef(a.ref)]]
    case 'abortOperation': {
      const op = a.operation
      need(['merge', 'rebase', 'cherry-pick', 'revert'].includes(op), 'Invalid operation')
      return [[op, '--abort']]
    }
    case 'continueOperation': {
      const op = a.operation
      need(['merge', 'rebase', 'cherry-pick', 'revert'].includes(op), 'Invalid operation')
      // A merge stopped by --no-commit or conflicts is finished with a commit.
      if (op === 'merge') return [['commit', '--no-edit']]
      return [[op, '--continue']]
    }
    default:
      throw new InputError(`Unknown action ${action}`)
  }
}

export { InputError }
