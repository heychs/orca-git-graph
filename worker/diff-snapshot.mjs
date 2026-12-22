// Diffs open in an Orca editor tab through a small snapshot file: the worker writes the patch as
// JSON into the workspace (on its host, over SSH when remote), and the plugin's custom editor for
// `.gitgraphdiff` files draws it. Orca has no host API to open a historical diff directly, and its
// editor tabs already handle files on remote hosts, so a file is the one way in that works for both.
import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { runGit, runShellScript, shq } from './git-runner.mjs'

export const SNAPSHOT_DIR = '.orca/remote-git-graph-diffs'
export const SNAPSHOT_EXT = '.gitgraphdiff'
const EXCLUDE_RULE = `**/${SNAPSHOT_DIR}/`
const KEEP = 40
const MAX_PATCH = 3 * 1024 * 1024

const SHA = /^[0-9a-f]{4,64}$/i

function safeName(text) {
  return String(text)
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 60) || 'file'
}

/** Git paths come from git output; refuse anything that could escape the repository or be an option. */
function checkRepoPath(p) {
  if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0') || p.startsWith('-')) return false
  return !p.split('/').some((part) => part === '..')
}

/**
 * Builds the snapshot: commit info, the file's unified diff against the first parent, and, when
 * small enough, the same diff with the whole file as context ("full file" view).
 */
export async function buildSnapshot(target, { sha, file, from, signal, worktree, untracked }) {
  if (worktree) return buildWorktreeSnapshot(target, { file, from, signal, untracked })
  if (!SHA.test(sha || '')) throw new Error('Invalid commit id')
  if (!checkRepoPath(file) || (from && !checkRepoPath(from))) throw new Error('Invalid file path')
  const paths = from && from !== file ? [from, file] : [file]
  const base = ['show', '--no-color', '--no-ext-diff', '-M', '--diff-merges=first-parent', '--format=']
  const results = await runGit(
    target,
    [
      ['show', '--no-patch', `--format=%H${'%x1f'}%P${'%x1f'}%an${'%x1f'}%at${'%x1f'}%s`, sha, '--'],
      [...base, '--unified=3', sha, '--', ...paths],
      [...base, '--unified=100000', sha, '--', ...paths]
    ],
    { signal, timeoutMs: 60000 }
  )
  const [meta, patch, full] = results
  if (meta.code !== 0) throw new Error(meta.err || 'git show failed')
  if (patch.code !== 0) throw new Error(patch.err || 'git diff failed')
  const [h, parents, an, at, subject] = meta.out.trim().split('\x1f')
  const truncated = patch.out.length > MAX_PATCH
  return {
    v: 1,
    sha: h,
    parent: (parents || '').split(' ')[0] || null,
    merge: (parents || '').split(' ').length > 1,
    author: an,
    at: Number(at) || 0,
    subject: subject || '',
    path: file,
    from: from && from !== file ? from : null,
    patch: truncated ? patch.out.slice(0, MAX_PATCH) : patch.out,
    truncated,
    // The whole-file version is optional: skipped when large, so the tab stays quick.
    patchFull: full.code === 0 && full.out.length <= MAX_PATCH ? full.out : null
  }
}

/**
 * Uncommitted changes to one file: the working tree against HEAD (staged and unstaged together,
 * as Orca's Source Control shows a file), or the whole file as added when it is untracked.
 */
async function buildWorktreeSnapshot(target, { file, from, signal, untracked }) {
  if (!checkRepoPath(file) || (from && !checkRepoPath(from))) throw new Error('Invalid file path')
  const paths = from && from !== file ? [from, file] : [file]
  const diff = (u) =>
    untracked
      ? // Exit code 1 means "they differ", which is the normal answer here.
        ['diff', '--no-color', '--no-ext-diff', '--no-index', `--unified=${u}`, '--', '/dev/null', file]
      : ['diff', '--no-color', '--no-ext-diff', '-M', `--unified=${u}`, 'HEAD', '--', ...paths]
  const [head, patch, full] = await runGit(
    target,
    [['log', '-1', `--format=%H${'%x1f'}%an${'%x1f'}%at${'%x1f'}%s`, 'HEAD', '--'], diff(3), diff(100000)],
    { signal, timeoutMs: 60000 }
  )
  const ok = (r) => r.code === 0 || (untracked && r.code === 1)
  if (!ok(patch)) throw new Error(patch.err || 'git diff failed')
  const [h] = head.code === 0 ? head.out.trim().split('\x1f') : ['']
  const truncated = patch.out.length > MAX_PATCH
  return {
    v: 1,
    worktree: true,
    untracked: Boolean(untracked),
    sha: h || '',
    parent: h || null,
    merge: false,
    author: '',
    at: Math.floor(Date.now() / 1000),
    subject: untracked ? 'Untracked file' : 'Uncommitted changes (working tree vs HEAD)',
    path: file,
    from: from && from !== file ? from : null,
    patch: truncated ? patch.out.slice(0, MAX_PATCH) : patch.out,
    truncated,
    patchFull: ok(full) && full.out.length <= MAX_PATCH ? full.out : null
  }
}

/** Writes the snapshot into the workspace and returns its path relative to the workspace folder. */
export async function writeSnapshot(target, workspacePath, snapshot, { signal }) {
  const name = `${safeName(path.posix.basename(snapshot.path))}@${snapshot.worktree ? 'working' : snapshot.sha.slice(0, 7)}${SNAPSHOT_EXT}`
  const rel = `${SNAPSHOT_DIR}/${name}`
  const text = JSON.stringify(snapshot)

  // Keep the snapshots out of `git status`: one line in the repository's info/exclude.
  const [excl] = await runGit(target, [['rev-parse', '--git-path', 'info/exclude']], { signal, timeoutMs: 20000 })
  const excludePath = excl.code === 0 ? excl.out.trim() : ''

  if (target.kind === 'local') {
    const dir = path.join(workspacePath, ...SNAPSHOT_DIR.split('/'))
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, name), text, { encoding: 'utf8', mode: 0o600 })
    if (excludePath) {
      const file = path.resolve(workspacePath, excludePath)
      const current = await readFile(file, 'utf8').catch(() => '')
      if (!current.split(/\r?\n/).includes(EXCLUDE_RULE)) {
        await mkdir(path.dirname(file), { recursive: true })
        await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}${EXCLUDE_RULE}\n`)
      }
    }
    const entries = await readdir(dir).catch(() => [])
    const snaps = await Promise.all(
      entries
        .filter((f) => f.endsWith(SNAPSHOT_EXT))
        .map(async (f) => ({ f, t: (await stat(path.join(dir, f)).catch(() => ({ mtimeMs: 0 }))).mtimeMs }))
    )
    snaps.sort((a, b) => b.t - a.t)
    for (const { f } of snaps.slice(KEEP)) await rm(path.join(dir, f), { force: true })
    return rel
  }

  // Remote: one ssh round trip. The JSON is a single line, so a quoted heredoc with a delimiter
  // that cannot occur in it carries it byte for byte.
  const delim = `ORCAGG_${Math.random().toString(36).slice(2)}_EOF`
  const script = [
    'set -e',
    `cd ${shq(workspacePath)}`,
    'umask 077',
    `mkdir -p ${shq(SNAPSHOT_DIR)}`,
    `cat > ${shq(rel)} <<'${delim}'`,
    text,
    delim,
    ...(excludePath
      ? [
          `ex=${shq(excludePath)}`,
          'mkdir -p "$(dirname "$ex")"',
          `grep -qxF ${shq(EXCLUDE_RULE)} "$ex" 2>/dev/null || printf '%s\\n' ${shq(EXCLUDE_RULE)} >> "$ex"`
        ]
      : []),
    `ls -1t ${shq(SNAPSHOT_DIR)} 2>/dev/null | grep ${shq(`\\${SNAPSHOT_EXT}$`)} | tail -n +${KEEP + 1} | while IFS= read -r f; do rm -f ${shq(SNAPSHOT_DIR)}/"$f"; done`,
    'echo ORCAGG_WROTE'
  ].join('\n')
  const r = await runShellScript(target, script, { signal, timeoutMs: 60000 })
  if (!r.out.includes('ORCAGG_WROTE')) {
    throw new Error(`Could not write the diff snapshot on ${target.host}: ${(r.err || r.out).trim() || `exit ${r.code}`}`)
  }
  return rel
}
