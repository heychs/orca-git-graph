import { layoutGraph, LANE_COLORS } from './graph.js'

const orca = window.orca
const $ = (id) => document.getElementById(id)
const els = {
  repoName: $('repo-name'),
  repoHost: $('repo-host'),
  repo: $('repo'),
  graph: $('graph'),
  spacer: $('spacer'),
  rows: $('rows'),
  empty: $('empty'),
  banner: $('banner'),
  search: $('search'),
  searchCount: $('search-count'),
  details: $('details'),
  detailsBody: $('details-body'),
  detailsResize: $('details-resize'),
  menu: $('menu'),
  modal: $('modal'),
  toast: $('toast'),
  clip: $('clip'),
  filterbar: $('filterbar'),
  fetch: $('btn-fetch'),
  fetchDot: $('fetch-dot'),
  pull: $('btn-pull'),
  push: $('btn-push'),
  pullCount: $('pull-count'),
  pushCount: $('push-count'),
  refresh: $('btn-refresh'),
  options: $('btn-options')
}

const BASE_ROW = 26
// Text size: rows, lanes and type all scale with it (View options → Text size).
const SCALES = [0.85, 0.92, 1, 1.08, 1.17, 1.27, 1.4]
let ROW_H = BASE_ROW
const WORKTREE = '*worktree*'

// ---------- view options (kept per plugin in the frame's localStorage) ----------
const OPTION_DEFAULTS = {
  scope: 'all',
  showRemotes: true,
  showTags: true,
  dateMode: 'relative',
  showMeta: true,
  scale: 1,
  // Branches only on the remote (no local branch) drawn gray and faint; off draws them in color.
  dimRemoteOnly: true,
  includeHead: true,
  selectedByRepo: {}
}
function loadOptions() {
  try {
    return { ...OPTION_DEFAULTS, ...JSON.parse(localStorage.getItem('gg.options') || '{}') }
  } catch {
    return { ...OPTION_DEFAULTS }
  }
}
function saveOptions() {
  try {
    localStorage.setItem('gg.options', JSON.stringify(state.options))
  } catch {}
}

const state = {
  options: loadOptions(),
  data: null,
  items: [],
  layout: null,
  refsBySha: new Map(),
  selected: null,
  limit: 0,
  pageSize: 300,
  loading: false,
  fingerprint: null,
  search: '',
  matches: [],
  matchIndex: -1,
  laneW: 14,
  graphW: 40,
  generation: 0
}

// ---------- helpers ----------
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

// Panel-side trace: failed requests and script errors, added to the diagnostics report.
const panelLog = []
function panelTrace(kind, text) {
  panelLog.push(`${new Date().toISOString().slice(11, 23)} ${kind} ${text}`)
  if (panelLog.length > 100) panelLog.shift()
}
window.addEventListener('error', (e) => panelTrace('error', `${e.message} @ ${e.filename?.split('/').pop()}:${e.lineno}`))
window.addEventListener('unhandledrejection', (e) => panelTrace('rejection', String(e.reason?.stack || e.reason)))

async function request(name, input, timeoutMs = 60000) {
  const started = Date.now()
  try {
    // Orca accepts only strict JSON both ways: drop undefined fields before sending.
    const clean = input === undefined ? {} : JSON.parse(JSON.stringify(input))
    const result = await orca.plugin.request(name, clean, { timeoutMs })
    if (result && result.ok === false && name !== 'git.preview') {
      panelTrace('answer', `${name} ok:false ${JSON.stringify(result.error)}`)
    }
    return result
  } catch (error) {
    panelTrace('request-error', `${name} after ${Date.now() - started} ms: [${error.code ?? '?'}] ${error.message}`)
    throw error
  }
}

function toast(message, kind = '') {
  els.toast.textContent = message
  els.toast.className = `toast ${kind}`
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => els.toast.classList.add('hidden'), kind === 'error' ? 5000 : 2200)
}

function copy(text) {
  // navigator.clipboard is refused in plugin frames; execCommand works inside a click.
  els.clip.value = text
  els.clip.select()
  const ok = document.execCommand('copy')
  toast(ok ? `Copied ${text.length > 40 ? text.slice(0, 40) + '…' : text}` : 'Copy failed', ok ? '' : 'error')
}

function relTime(sec) {
  const d = Date.now() / 1000 - sec
  if (d < 60) return 'now'
  if (d < 3600) return `${Math.floor(d / 60)}m`
  if (d < 86400) return `${Math.floor(d / 3600)}h`
  if (d < 86400 * 30) return `${Math.floor(d / 86400)}d`
  if (d < 86400 * 365) return `${Math.floor(d / (86400 * 30))}mo`
  return `${Math.floor(d / (86400 * 365))}y`
}
function absTime(sec) {
  const t = new Date(sec * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`
}
const shortSha = (h) => h.slice(0, 7)

function applyScale() {
  const scale = SCALES.includes(state.options.scale) ? state.options.scale : 1
  state.options.scale = scale
  ROW_H = Math.round(BASE_ROW * scale)
  document.documentElement.style.setProperty('--s', String(scale))
}

// ---------- branch filter (per repository) ----------
/** Badge color for a branch outside the graph rows: its own lane, or its tracking branch's. */
function branchColor(type, name) {
  if (type === 'remote') {
    const local = state.trackedBy?.get(name)
    if (local) return state.headColor.get(local.name) ?? 'var(--lane-9)'
  }
  return state.headColor?.get(name) ?? 'var(--lane-9)'
}

function selectionFor(root) {
  return (root && state.options.selectedByRepo?.[root]) || []
}

// ---------- loading ----------
async function load({ reset = false, keepScroll = true } = {}) {
  if (state.loading) {
    state.reloadQueued = true
    return
  }
  state.loading = true
  els.refresh.classList.add('busy')
  const generation = ++state.generation
  if (reset) {
    state.limit = state.pageSize
    state.selected = null
  }
  const scrollTop = els.graph.scrollTop
  try {
    const res = await request('graph.load', {
      limit: state.limit || state.pageSize,
      skip: 0,
      scope: state.options.scope,
      showRemotes: state.options.showRemotes,
      showTags: state.options.showTags,
      selected: selectionFor(state.lastRoot),
      includeHead: state.options.includeHead
    })
    if (generation !== state.generation) return
    if (!res.ok) {
      showError(res)
      return
    }
    // The filter is kept per repository; after switching to another one, ask again with its own.
    if (
      state.options.scope === 'selected' &&
      res.root !== state.lastRoot &&
      JSON.stringify(selectionFor(res.root)) !== JSON.stringify(selectionFor(state.lastRoot))
    ) {
      state.lastRoot = res.root
      state.loading = false
      els.refresh.classList.remove('busy')
      return load({ reset: true })
    }
    state.lastRoot = res.root
    state.data = res
    buildModel()
    renderHeader()
    renderBanner()
    els.empty.classList.add('hidden')
    layoutRows()
    renderFilterBar()
    if (!keepScroll || reset) els.graph.scrollTop = 0
    else els.graph.scrollTop = scrollTop
    applySearch(false)
    render()
    if (state.selected && !state.items.some((c) => c.h === state.selected)) closeDetails()
    else if (state.selected && !els.details.classList.contains('hidden')) {
      if (state.selected === WORKTREE) showWorktreeDetails(true)
      else showDetails(state.selected, true)
    }
  } catch (error) {
    showError({ error: { kind: error.code || 'failed', message: error.message } })
  } finally {
    state.loading = false
    els.refresh.classList.remove('busy')
    if (state.reloadQueued) {
      state.reloadQueued = false
      load()
    }
  }
}

function buildModel() {
  const d = state.data
  const items = []
  // Uncommitted changes hang off HEAD, so only when HEAD's commit is in the list.
  if (d.uncommitted.total > 0 && d.head && d.commits.some((c) => c.h === d.head)) {
    items.push({ h: WORKTREE, p: [d.head], virtual: true, s: '', an: '', at: Date.now() / 1000 })
  }
  for (const c of d.commits) items.push(c)
  // Stashes: drawn as their own nodes branching off the commit they were made on, placed by date
  // but always above that commit. Stashes on commits not loaded yet are left out.
  state.hiddenStashes = 0
  for (const st of d.stashes) {
    const baseIndex = items.findIndex((c) => c.h === st.base)
    if (baseIndex < 0) {
      state.hiddenStashes++
      continue
    }
    let at = baseIndex
    for (let i = 0; i < baseIndex; i++) {
      if (!items[i].virtual && items[i].at <= st.at) {
        at = i
        break
      }
    }
    items.splice(at, 0, { h: st.h, p: [st.base], stash: st.ref, s: st.s, an: st.an, at: st.at })
  }
  state.items = items
  state.index = new Map(items.map((c, i) => [c.h, i]))

  const by = new Map()
  const get = (sha) => {
    let r = by.get(sha)
    if (!r) by.set(sha, (r = { heads: [], remotes: [], tags: [] }))
    return r
  }
  for (const r of d.refs) {
    if (r.type === 'head') get(r.sha).heads.push(r)
    else if (r.type === 'remote') get(r.sha).remotes.push(r)
    else get(r.sha).tags.push(r)
  }
  // Fold "origin/main" into the "main" badge when both point at the same commit.
  for (const r of by.values()) {
    for (const h of r.heads) {
      h.syncedRemotes = []
      r.remotes = r.remotes.filter((rm) => {
        const slash = rm.name.indexOf('/')
        const remote = rm.name.slice(0, slash)
        const branch = rm.name.slice(slash + 1)
        if (branch === h.name && (!h.upstream || h.upstream === rm.name)) {
          h.syncedRemotes.push(remote)
          return false
        }
        return true
      })
    }
    r.heads.sort((a, b) => Number(b.current) - Number(a.current))
  }
  state.refsBySha = by
  state.currentBranch = d.refs.find((r) => r.type === 'head' && r.current) || null
  // Branches checked out in other worktrees: git won't check them out (or delete them) here.
  const sameDir = (a, b) => String(a).replace(/[\\/]+$/, '') === String(b).replace(/[\\/]+$/, '')
  state.worktreeOf = new Map(
    (d.worktrees || []).filter((w) => w.branch && !sameDir(w.path, d.root)).map((w) => [w.branch, w.path])
  )
}

/** Same branch, same color: hash the branch name a lane starts at; main/master/trunk get color 0. */
function laneColorFor(c) {
  if (c.stash) return LANE_COLORS - 1
  const r = state.refsBySha.get(c.h)
  let name = c.virtual ? state.currentBranch?.name : r?.heads[0]?.name
  if (!name && r?.remotes[0]) name = r.remotes[0].name.slice(r.remotes[0].name.indexOf('/') + 1)
  if (!name) return undefined
  if (/^(main|master|trunk|develop)$/.test(name)) return name === 'develop' ? 2 : 0
  let h = 0
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) | 0
  return 1 + (Math.abs(h) % (LANE_COLORS - 1))
}

function layoutRows() {
  const complete = !state.data.hasMore
  // HEAD's first-parent line stays on the left.
  const pinned = new Set()
  let sha = state.items[0]?.virtual ? WORKTREE : state.data.head
  while (sha && state.index.has(sha) && !pinned.has(sha)) {
    pinned.add(sha)
    sha = state.items[state.index.get(sha)].p[0]
  }
  // Commits reached only by remote branches that have no local branch (no local branch tracks
  // them or shares their name) are drawn faint. Remote branches a local one tracks stay bright,
  // so the commits main is behind origin/main still stand out.
  const localNames = new Set(state.data.refs.filter((r) => r.type === 'head').map((r) => r.name))
  const upstreams = new Set(state.data.refs.filter((r) => r.type === 'head' && r.upstream).map((r) => r.upstream))
  const local = new Set()
  const stack = [
    ...state.data.refs.filter((r) => r.type === 'head').map((r) => r.sha),
    ...state.data.refs
      .filter((r) => r.type === 'remote' && (upstreams.has(r.name) || localNames.has(r.name.slice(r.name.indexOf('/') + 1))))
      .map((r) => r.sha),
    ...(state.data.head ? [state.data.head] : []),
    ...state.items.filter((c) => c.virtual || c.stash).map((c) => c.h)
  ]
  while (stack.length) {
    const sha = stack.pop()
    if (local.has(sha) || !state.index.has(sha)) continue
    local.add(sha)
    for (const p of state.items[state.index.get(sha)].p) stack.push(p)
  }
  state.localReach = local
  state.layout = layoutGraph(state.items, {
    complete,
    colorHint: laneColorFor,
    pinned,
    isDim: state.options.dimRemoteOnly ? (c) => !local.has(c.h) : undefined
  })
  // Each local branch's lane color, and which local branch tracks each remote branch.
  state.headColor = new Map()
  state.trackedBy = new Map()
  for (const ref of state.data.refs) {
    if (ref.type !== 'head') continue
    const i = state.index.get(ref.sha)
    if (i !== undefined) state.headColor.set(ref.name, `var(--lane-${state.layout.rows[i].color})`)
    if (ref.upstream) state.trackedBy.set(ref.upstream, ref)
  }
  const lanes = Math.max(1, state.layout.maxWidth)
  state.laneW = lanes <= 12 ? 14 : Math.max(6, Math.floor(168 / lanes))
  state.graphW = Math.ceil(lanes * state.laneW + 8)
  const extra = state.data.hasMore ? 40 : 8
  els.spacer.style.height = `${state.items.length * ROW_H + extra}px`
}

// ---------- header, banner, errors ----------
function renderHeader() {
  const d = state.data
  const info = d.info || {}
  const name = info.project || info.name || d.root.split('/').pop()
  els.repoName.textContent = name
  const where = info.sshHost ? `${info.sshHost}` : info.hostId && info.hostId !== 'local' ? info.hostId : 'local'
  const branch = d.branch ?? (d.head ? `detached @ ${shortSha(d.head)}` : 'no commits')
  els.repoHost.textContent = `${branch} · ${where}`
  els.repo.title = `${d.root}\non ${where}`
  renderSyncButtons()
}

/** Pull/push buttons for the checked-out branch, with how far it is behind/ahead of its upstream. */
function renderSyncButtons() {
  const ref = state.currentBranch
  const track = ref?.track || ''
  const ahead = Number(/ahead (\d+)/.exec(track)?.[1] || 0)
  const behind = Number(/behind (\d+)/.exec(track)?.[1] || 0)
  const gone = track === 'gone'
  els.pullCount.textContent = behind ? String(behind) : ''
  els.pushCount.textContent = ahead ? String(ahead) : ''
  els.pull.classList.toggle('has-count', behind > 0)
  els.push.classList.toggle('has-count', ahead > 0)
  els.pull.disabled = !ref || !ref.upstream || gone
  els.push.disabled = !ref || !state.data.remotes.length
  els.pull.title = !ref
    ? 'Pull (no branch checked out)'
    : !ref.upstream || gone
      ? `Pull: ${ref.name} has no upstream branch`
      : `Pull ${ref.upstream} into ${ref.name}${behind ? ` (${behind} new commit${behind > 1 ? 's' : ''})` : ''}`
  els.push.title = !ref
    ? 'Push (no branch checked out)'
    : ref.upstream && !gone
      ? `Push ${ref.name} to ${ref.upstream}${ahead ? ` (${ahead} commit${ahead > 1 ? 's' : ''})` : ''}`
      : `Push ${ref.name} and set its upstream…`
}

function renderBanner() {
  const d = state.data
  const b = els.banner
  if (!d.operation) {
    b.classList.add('hidden')
    return
  }
  const label = { merge: 'Merge', rebase: 'Rebase', 'cherry-pick': 'Cherry-pick', revert: 'Revert' }[d.operation]
  b.className = 'banner warn'
  const isMerge = d.operation === 'merge'
  b.innerHTML = `<span class="grow"><b>${label} in progress.</b> ${
    isMerge
      ? 'Resolve any conflicts and review the changes, then commit the merge or abort.'
      : 'Resolve conflicts in Source Control, then continue or abort.'
  }</span>
    <button class="btn" data-op="continue">${isMerge ? 'Commit merge' : 'Continue'}</button>
    <button class="btn" data-op="abort">Abort</button>`
  b.querySelectorAll('button').forEach((btn) =>
    btn.addEventListener('click', () => {
      const op = btn.dataset.op
      if (op === 'abort') {
        confirmAction({
          title: `Abort ${label.toLowerCase()}?`,
          text: 'Your branch goes back to how it was before it started. Conflict resolutions made so far are lost.',
          danger: true,
          confirmLabel: 'Abort',
          build: () => ({ action: 'abortOperation', args: { operation: d.operation } })
        })
      } else {
        runAction('continueOperation', { operation: d.operation }, isMerge ? 'Merge committed' : `${label} continued`)
      }
    })
  )
}

function showError(res) {
  const e = res.error || {}
  state.data = null
  state.items = []
  els.rows.innerHTML = ''
  els.spacer.style.height = '0px'
  els.banner.classList.add('hidden')
  els.filterbar.classList.add('hidden')
  closeDetails()
  const info = res.info || {}
  els.repoName.textContent = info.project || info.name || 'Git Graph'
  els.repoHost.textContent = info.hostId && info.hostId !== 'local' ? info.hostId : ''
  let html
  if (e.kind === 'ssh_not_configured') {
    html = `<h3>Set up SSH for this host</h3>
      <p>This workspace lives on <code>${esc(e.hostId)}</code>. Orca runs plugins on this computer, so
      Git Graph reads the repository over your own SSH.</p>
      <p>Open <b>Settings → Plugins → Remote Git Graph</b> and set <b>SSH host</b> to a target this
      computer can reach without a password prompt (an alias from <code>~/.ssh/config</code> or
      <code>user@host</code>). For several servers, use <b>SSH host per Orca host</b>:</p>
      <pre>${esc(e.hostId)} = my-server</pre>`
  } else if (e.kind === 'ssh_failed' || e.kind === 'ssh_missing') {
    html = `<h3>Could not connect over SSH</h3>
      <p>Check that <code>ssh ${esc(info.sshHost || '')}</code> works from a terminal on this computer
      without asking for a password (key or agent), then refresh.</p><pre>${esc(e.message)}</pre>`
  } else if (e.kind === 'no_workspace') {
    html = `<h3>No workspace</h3><p>${esc(e.message)}</p>`
  } else if (e.kind === 'not_repo') {
    html = `<h3>Not a Git repository</h3><p>${esc(info.path || '')}</p><pre>${esc(e.message)}</pre>`
  } else {
    html = `<h3>Could not load the graph</h3><pre>${esc(e.message || e.kind)}</pre>`
  }
  els.empty.innerHTML = `${html}<p><button class="btn" id="retry">Retry</button> <button class="btn" id="diag">Run diagnostics</button></p>`
  els.empty.classList.remove('hidden')
  $('retry').addEventListener('click', () => load({ reset: true }))
  $('diag').addEventListener('click', openDiagnostics)
}

// ---------- rendering ----------
const x = (lane) => 4 + lane * state.laneW + state.laneW / 2

function segPath(x1, y1, x2, y2) {
  if (x1 === x2) return `M${x1} ${y1}V${y2}`
  const my = (y1 + y2) / 2
  return `M${x1} ${y1}C${x1} ${my} ${x2} ${my} ${x2} ${y2}`
}

function laneSvg(item, row) {
  // Drawn at the base row size; the <svg> box scales it to the text size.
  const H = BASE_ROW
  const mid = H / 2
  let paths = ''
  const virtual = item.virtual
  // Top edge → middle, then middle → bottom edge: rows join exactly at their borders.
  const stroke = (s) =>
    s.dim ? 'stroke="var(--dim-lane)" stroke-width="1.1" stroke-dasharray="2.5 2.5"' : `stroke="var(--lane-${s.color})"`
  for (const s of row.incoming) {
    paths += `<path d="${segPath(x(s.from), 0, x(s.to), mid)}" ${stroke(s)}/>`
  }
  for (const s of row.outgoing) {
    const dash = virtual && s.fromNode && !s.dim ? ' stroke-dasharray="2 2"' : ''
    paths += `<path d="${segPath(x(s.from), mid, x(s.to), H)}" ${stroke(s)}${dash}/>`
  }
  const cx = x(row.col)
  const color = row.dim ? 'var(--dim-lane)' : `var(--lane-${row.color})`
  const isHead = state.data.head === item.h
  let node
  if (row.dim && !item.stash && !virtual) {
    node = `<circle cx="${cx}" cy="${mid}" r="3" fill="var(--bg)" stroke="${color}" stroke-width="1.3"/>`
  } else if (item.stash) {
    node = `<rect x="${cx - 4}" y="${mid - 4}" width="8" height="8" rx="2" fill="var(--bg)" stroke="${color}" stroke-width="1.6"/>`
  } else if (virtual) {
    node = `<circle cx="${cx}" cy="${mid}" r="4" fill="var(--bg)" stroke="${color}" stroke-width="1.6" stroke-dasharray="2 1.6"/>`
  } else if (isHead) {
    node = `<circle cx="${cx}" cy="${mid}" r="6" fill="var(--bg)" stroke="${color}" stroke-width="2"/><circle cx="${cx}" cy="${mid}" r="3" fill="${color}"/>`
  } else if (row.merge) {
    node = `<circle cx="${cx}" cy="${mid}" r="3.6" fill="var(--bg)" stroke="${color}" stroke-width="1.8"/>`
  } else {
    node = `<circle cx="${cx}" cy="${mid}" r="4" fill="${color}" stroke="var(--bg)" stroke-width="1.2"/>`
  }
  return `<svg class="lanes" width="${(state.graphW * state.options.scale).toFixed(2)}" height="${ROW_H}" viewBox="0 0 ${state.graphW} ${H}" preserveAspectRatio="none"><g fill="none" stroke-width="1.8" stroke-linecap="round">${paths}</g>${node}</svg>`
}

// Two stacked folders: "checked out in another worktree".
const WORKTREE_ICON = '<svg viewBox="0 0 12 12"><path d="M1.5 4h3l1 1h5v5h-9zM3.5 4V2.5h3l1 1h3V5"/></svg>'
const CLOUD_ICON = '<svg viewBox="0 0 12 12"><path d="M3.6 9.5h-.2a2.2 2.2 0 0 1-.3-4.4 3.2 3.2 0 0 1 6-.6 2.1 2.1 0 0 1 .3 5z"/></svg>'
const TAG_ICON = '<svg viewBox="0 0 12 12"><path d="M1.5 1.5h4l5 5-4 4-5-5zM4 4h.01"/></svg>'

const STASH_ICON = '<svg viewBox="0 0 12 12"><path d="M2 4.5h8v5.5H2zM1.5 2h9v2.5h-9zM5 6.5h2"/></svg>'

function refBadges(item, row) {
  const r = state.refsBySha.get(item.h)
  const out = []
  if (item.stash) {
    return `<span class="ref stash" data-ref-type="stash" data-ref="${esc(item.stash)}" title="${esc(item.stash)}">${STASH_ICON}<span>${esc(item.stash)}</span></span>`
  }
  if (state.data.head === item.h && !state.data.branch) {
    out.push(`<span class="ref headref" data-ref-type="detached" title="Detached HEAD"><span>HEAD</span></span>`)
  }
  if (!r) return out.join('')
  const color = `var(--lane-${row.color})`
  for (const h of r.heads) {
    // Ahead/behind on every local branch that tracks one, not only the checked-out one.
    const track = h.track ? trackText(h.track) : ''
    const remotes = h.syncedRemotes.length ? `<span class="remotes">⇄ ${esc(h.syncedRemotes.join(', '))}</span>` : ''
    const elsewhere = state.worktreeOf.get(h.name)
    const title = [
      h.current ? `${h.name} (checked out)` : elsewhere ? `${h.name} (checked out in another worktree: ${elsewhere})` : h.name,
      h.upstream ? `tracks ${h.upstream}${h.track ? ` [${h.track}]` : ' (up to date)'}` : 'no upstream',
      h.syncedRemotes.length ? `same commit as ${h.syncedRemotes.map((x) => `${x}/${h.name}`).join(', ')}` : ''
    ]
      .filter(Boolean)
      .join('\n')
    out.push(
      `<span class="ref${h.current ? ' current' : ''}${h.track && h.track !== 'gone' ? ' diverged' : ''}" style="--c:${state.headColor.get(h.name) ?? color}" data-ref-type="head" data-ref="${esc(h.name)}" title="${esc(title)}">${elsewhere ? WORKTREE_ICON : ''}<span>${esc(h.name)}</span>${remotes}${track}</span>`
    )
  }
  for (const rm of r.remotes) {
    // A remote branch that a local branch tracks takes that branch's color, so origin/main is
    // easy to find next to main; the tooltip says how far apart they are.
    const local = state.trackedBy.get(rm.name)
    const short = rm.name.slice(rm.name.indexOf('/') + 1)
    // Only on the remote: no local branch tracks it or has its name. Drawn gray, like its lane.
    const remoteOnly =
      state.options.dimRemoteOnly && !local && !state.data.refs.some((r) => r.type === 'head' && r.name === short)
    const c = local ? state.headColor.get(local.name) ?? color : color
    const title = local
      ? `${rm.name} (remote) · tracked by ${local.name}${local.track ? `: ${local.name} is ${local.track}` : ''}`
      : remoteOnly
        ? `${rm.name} (only on the remote; no local branch)`
        : `${rm.name} (remote)`
    out.push(
      `<span class="ref remote${local ? ' tracked' : ''}${remoteOnly ? ' remote-only' : ''}" style="--c:${c}" data-ref-type="remote" data-ref="${esc(rm.name)}" title="${esc(title)}">${CLOUD_ICON}<span>${esc(rm.name)}</span></span>`
    )
  }
  for (const t of r.tags) {
    out.push(
      `<span class="ref tag" data-ref-type="tag" data-ref="${esc(t.name)}" title="${esc(t.name)}${t.annotated ? ' (annotated tag)' : ' (tag)'}">${TAG_ICON}<span>${esc(t.name)}</span></span>`
    )
  }
  return out.join('')
}

function trackText(track) {
  const ahead = /ahead (\d+)/.exec(track)
  const behind = /behind (\d+)/.exec(track)
  if (track === 'gone') return ' <span class="track">✕</span>'
  const parts = []
  if (ahead) parts.push(`↑${ahead[1]}`)
  if (behind) parts.push(`↓${behind[1]}`)
  return parts.length ? ` <span class="track">${parts.join(' ')}</span>` : ''
}

function render() {
  if (!state.data) return
  const top = els.graph.scrollTop
  const height = els.graph.clientHeight
  const start = Math.max(0, Math.floor(top / ROW_H) - 10)
  const end = Math.min(state.items.length, Math.ceil((top + height) / ROW_H) + 10)
  const matchSet = state.matchSet
  const html = []
  for (let i = start; i < end; i++) {
    const item = state.items[i]
    const row = state.layout.rows[i]
    const classes = ['row']
    if (item.h === state.selected) classes.push('selected')
    if (item.virtual) classes.push('virtual')
    if (item.stash) classes.push('stashrow')
    if (item.h === state.data.head) classes.push('head')
    if (row.merge) classes.push('merge')
    if (matchSet) classes.push(matchSet.has(i) ? 'match' : 'dim')
    let subject
    let meta = ''
    if (item.virtual) {
      const u = state.data.uncommitted
      subject = `Uncommitted changes (${u.total}${u.untracked ? `, ${u.untracked} untracked` : ''})`
    } else {
      subject = item.s
      const date = state.options.dateMode === 'relative' ? relTime(item.at) : absTime(item.at)
      meta = `<span class="meta"><span class="author">${esc(item.an)}</span><span class="sha">${shortSha(item.h)}</span><span class="date" title="${absTime(item.at)}">${date}</span></span>`
    }
    html.push(
      `<div class="${classes.join(' ')}" data-i="${i}" style="top:${i * ROW_H}px" title="${item.virtual ? '' : esc(`${item.s}\n${item.an} · ${absTime(item.at)}\n${item.h}`)}">${laneSvg(item, row)}<span class="text">${refBadges(item, row)}<span class="subject">${esc(subject)}</span></span>${state.options.showMeta ? meta : ''}</div>`
    )
  }
  if (state.data.hasMore) {
    html.push(
      `<div class="load-more" style="top:${state.items.length * ROW_H + 3}px"><button class="btn" id="load-more">Load ${state.pageSize} more</button></div>`
    )
  }
  els.rows.innerHTML = html.join('')
  const more = $('load-more')
  if (more) {
    more.addEventListener('click', () => {
      state.limit += state.pageSize
      load()
    })
  }
}

let scrollFrame = 0
els.graph.addEventListener('scroll', () => {
  if (scrollFrame) return
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0
    render()
  })
})
new ResizeObserver(() => render()).observe(els.graph)

// ---------- selection & details ----------
function select(index, { reveal = true, details = true } = {}) {
  const item = state.items[index]
  if (!item) return
  state.selected = item.h
  if (reveal) revealRow(index)
  render()
  if (details) {
    if (item.virtual) showWorktreeDetails()
    else showDetails(item.h)
  }
}

function revealRow(index) {
  const top = index * ROW_H
  const g = els.graph
  if (top < g.scrollTop) g.scrollTop = top
  else if (top + ROW_H > g.scrollTop + g.clientHeight) g.scrollTop = top - g.clientHeight + ROW_H * 2
}

function closeDetails() {
  els.details.classList.add('hidden')
}

const GROUPS = [
  ['conflict', 'Merge conflicts'],
  ['staged', 'Staged'],
  ['both', 'Staged, then changed again'],
  ['changed', 'Changes'],
  ['untracked', 'Untracked']
]

/** The uncommitted row's details: changed files grouped as in Source Control; click for a diff. */
async function showWorktreeDetails(quiet = false) {
  els.details.classList.remove('hidden')
  state.detailsSha = WORKTREE
  if (!quiet) els.detailsBody.innerHTML = `<p style="color:var(--muted)">Loading changes…</p>`
  const res = await request('worktree.status', {}, 30000).catch((e) => ({ ok: false, error: { message: e.message } }))
  if (state.selected !== WORKTREE) return
  if (!res.ok) {
    els.detailsBody.innerHTML = `<pre>${esc(res.error?.message)}</pre>`
    return
  }
  const stashNote = state.data.stashes.length
    ? `<span>Stashes</span><b>${state.data.stashes.length}${state.hiddenStashes ? ` (${state.hiddenStashes} on commits not loaded yet)` : ''}</b>`
    : ''
  const row = (f) => {
    const status = f.group === 'untracked' ? 'U' : f.group === 'conflict' ? '!' : (f.work !== ' ' ? f.work : f.index)
    const label = f.from ? `${f.from} → ${f.path}` : f.path
    return `<div class="file${f.work === 'D' || (f.index === 'D' && f.work === ' ') ? ' gone' : ''}" data-file="${esc(f.path)}"${f.from ? ` data-from="${esc(f.from)}"` : ''}${f.group === 'untracked' ? ' data-untracked="1"' : ''} title="${esc(`${label}\nClick: diff against HEAD · Right-click: more`)}">
      <span class="st st-${status === 'U' ? 'A' : status === '!' ? 'D' : status}">${status}</span>
      <span class="path">&lrm;${esc(label)}</span>
      <span class="num">${f.add == null ? (f.group === 'untracked' ? 'new' : '') : `<span class="add">+${f.add}</span> <span class="del">−${f.del}</span>`}</span></div>`
  }
  const groups = GROUPS.map(([key, title]) => {
    const list = res.files.filter((f) => f.group === key)
    return list.length ? `<div class="group-head">${title} <span>${list.length}</span></div>${list.map(row).join('')}` : ''
  }).join('')
  els.detailsBody.innerHTML = `<button class="icon close" data-close title="Close">✕</button>
    <h4>Uncommitted changes</h4>
    <div class="kv"><span>Files</span><b>${res.files.length}${res.truncated ? '+' : ''}</b>${stashNote}</div>
    <div class="files worktree-files">${groups || '<p class="body">No changes.</p>'}</div>
    <p class="body hint">Click a file for its diff against HEAD. Commit in Orca's Source Control; right-click the row above to stash.</p>`
}

async function showDetails(sha, quiet = false) {
  els.details.classList.remove('hidden')
  if (!quiet) els.detailsBody.innerHTML = `<p style="color:var(--muted)">Loading ${shortSha(sha)}…</p>`
  const res = await request('commit.details', { sha })
  if (state.selected !== sha) return
  if (!res.ok) {
    els.detailsBody.innerHTML = `<pre>${esc(res.error?.message)}</pre>`
    return
  }
  const c = res.commit
  state.detailsSha = c.h
  const [subject, ...rest] = c.body.split('\n')
  const body = rest.join('\n').trim()
  const parents = c.p
    .map((p) => `<a class="sha" data-goto="${p}" title="Go to parent">${shortSha(p)}</a>`)
    .join(' ')
  const committer =
    c.cn !== c.an || c.ce !== c.ae ? `<span>Committer</span><b>${esc(c.cn)} &lt;${esc(c.ce)}&gt; · ${absTime(c.ct)}</b>` : ''
  const totalAdd = res.files.reduce((n, f) => n + (f.add || 0), 0)
  const totalDel = res.files.reduce((n, f) => n + (f.del || 0), 0)
  els.detailsBody.innerHTML = `<button class="icon close" data-close title="Close">✕</button>
    <h4>${esc(subject)}</h4>
    ${body ? `<div class="body">${esc(body)}</div>` : ''}
    <div class="kv">
      <span>Commit</span><b><a class="sha" data-copy="${c.h}" title="Copy">${c.h}</a></b>
      ${c.p.length ? `<span>Parent${c.p.length > 1 ? 's' : ''}</span><b>${parents}${c.p.length > 1 ? ' <span style="color:var(--muted)">(diff vs first)</span>' : ''}</b>` : ''}
      <span>Author</span><b>${esc(c.an)} &lt;${esc(c.ae)}&gt; · ${absTime(c.at)}</b>
      ${committer}
      ${res.branches.length ? `<span>In</span><b>${res.branches.map(esc).join(', ')}</b>` : ''}
    </div>
    <div class="files">
      <div class="kv" style="margin:0 0 4px"><span>${res.files.length}${res.filesTruncated ? '+' : ''} file${res.files.length === 1 ? '' : 's'}</span><b class="num"><span class="add">+${totalAdd}</span> <span class="del">−${totalDel}</span></b></div>
      ${res.files
        .map(
          (f) => `<div class="file${f.status === 'D' ? ' gone' : ''}" data-file="${esc(f.path)}"${f.from ? ` data-from="${esc(f.from)}"` : ''} title="${esc(
            `${f.from ? `${f.from} → ${f.path}` : f.path}\nClick: open the diff · Right-click: more`
          )}">
          <span class="st st-${f.status}">${f.status}</span>
          <span class="path">&lrm;${esc(f.from ? `${f.from} → ${f.path}` : f.path)}</span>
          <span class="num">${f.add == null ? 'bin' : `<span class="add">+${f.add}</span> <span class="del">−${f.del}</span>`}</span></div>`
        )
        .join('')}
    </div>`
}

async function openFileDiff(fileEl) {
  const worktree = state.detailsSha === WORKTREE
  const res = await request(
    'diff.open',
    {
      sha: worktree ? undefined : state.detailsSha,
      worktree,
      untracked: Boolean(fileEl.dataset.untracked),
      path: fileEl.dataset.file,
      from: fileEl.dataset.from || undefined
    },
    60000
  ).catch((err) => ({ ok: false, error: { message: err.message } }))
  if (!res.ok) showOutput('Open diff', res.error?.message || 'Could not open the diff')
}

async function openCurrentFile(fileEl) {
  const res = await request('file.open', { path: fileEl.dataset.file, root: state.data.root }, 15000).catch((err) => ({
    ok: false,
    error: { message: err.message }
  }))
  if (!res.ok) toast(res.error?.message || 'Could not open the file', 'error')
}

els.detailsBody.addEventListener('contextmenu', (e) => {
  const file = e.target.closest('.file[data-file]')
  if (!file || !state.data) return
  e.preventDefault()
  openMenu(
    [
      { title: file.dataset.file },
      { label: 'Open diff', run: () => openFileDiff(file) },
      { label: 'Open current version', disabled: file.classList.contains('gone'), run: () => openCurrentFile(file) },
      '-',
      { label: 'Copy path', run: () => copy(file.dataset.file) }
    ],
    e.clientX,
    e.clientY
  )
})

els.detailsBody.addEventListener('click', async (e) => {
  const file = e.target.closest('.file[data-file]')
  if (file && state.data) {
    file.classList.add('opening')
    await openFileDiff(file)
    file.classList.remove('opening')
    return
  }
  const t = e.target.closest('[data-goto],[data-copy],[data-close]')
  if (!t) return
  if (t.dataset.close !== undefined) {
    closeDetails()
    return
  }
  if (t.dataset.copy) copy(t.dataset.copy)
  if (t.dataset.goto) {
    const i = state.index.get(t.dataset.goto)
    if (i === undefined) toast('That commit is not loaded yet; load more or switch to All branches.')
    else select(i)
  }
})

// Resize the details pane by dragging its top edge.
els.detailsResize.addEventListener('pointerdown', (e) => {
  const startY = e.clientY
  const startH = els.details.getBoundingClientRect().height
  els.detailsResize.setPointerCapture(e.pointerId)
  const move = (ev) => {
    els.details.style.height = `${Math.max(120, startH - (ev.clientY - startY))}px`
  }
  const up = () => {
    els.detailsResize.removeEventListener('pointermove', move)
    els.detailsResize.removeEventListener('pointerup', up)
  }
  els.detailsResize.addEventListener('pointermove', move)
  els.detailsResize.addEventListener('pointerup', up)
})

// ---------- row events ----------
els.rows.addEventListener('click', (e) => {
  const rowEl = e.target.closest('.row')
  if (!rowEl) return
  select(Number(rowEl.dataset.i), { reveal: false })
})

els.rows.addEventListener('dblclick', (e) => {
  const badge = e.target.closest('.ref')
  if (badge && badge.dataset.refType === 'head') {
    const name = badge.dataset.ref
    if (state.currentBranch?.name !== name) runAction('checkout', { branch: name }, `Switched to ${name}`)
  }
})

els.rows.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  const rowEl = e.target.closest('.row')
  if (!rowEl) return
  const index = Number(rowEl.dataset.i)
  const item = state.items[index]
  select(index, { reveal: false, details: false })
  const badge = e.target.closest('.ref')
  let items
  if (badge && badge.dataset.refType === 'head') items = localBranchMenu(badge.dataset.ref, item)
  else if (badge && badge.dataset.refType === 'remote') items = remoteBranchMenu(badge.dataset.ref, item)
  else if (badge && badge.dataset.refType === 'tag') items = tagMenu(badge.dataset.ref, item)
  else if (item.virtual) items = worktreeMenu()
  else if (item.stash) items = stashMenu(item)
  else items = commitMenu(item)
  openMenu(items, e.clientX, e.clientY)
})

els.graph.addEventListener('keydown', (e) => {
  if (!state.items.length) return
  const i = state.selected ? state.index.get(state.selected) ?? -1 : -1
  if (e.key === 'ArrowDown' || e.key === 'j') {
    e.preventDefault()
    select(Math.min(state.items.length - 1, i + 1))
  } else if (e.key === 'ArrowUp' || e.key === 'k') {
    e.preventDefault()
    select(Math.max(0, i - 1))
  } else if (e.key === 'Escape') {
    closeDetails()
  } else if ((e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) && i >= 0) {
    e.preventDefault()
    const rowEl = els.rows.querySelector(`.row[data-i="${i}"]`)
    const rect = rowEl?.getBoundingClientRect()
    const item = state.items[i]
    openMenu(item.virtual ? worktreeMenu() : item.stash ? stashMenu(item) : commitMenu(item), rect ? rect.left + 40 : 40, rect ? rect.bottom : 40)
  }
})

// ---------- menus ----------
function currentName() {
  return state.currentBranch?.name ?? null
}
function headLabel() {
  return currentName() ?? 'HEAD'
}

function commitMenu(c) {
  const isHead = c.h === state.data.head
  const merge = c.p.length > 1
  const cur = headLabel()
  return [
    { title: `${shortSha(c.h)} · ${c.s}` },
    { label: 'Checkout (detached HEAD)', disabled: isHead, run: () => checkoutDetachedDialog(c.h, shortSha(c.h)) },
    { label: 'Create branch here…', run: () => createBranchDialog(c.h) },
    { label: 'Create tag here…', run: () => createTagDialog(c.h) },
    '-',
    { label: `Merge into ${cur}…`, disabled: isHead, run: () => mergeDialog(c.h, shortSha(c.h)) },
    { label: `Rebase ${cur} onto this…`, disabled: isHead, run: () => rebaseDialog(c.h, shortSha(c.h)) },
    { label: 'Cherry-pick…', disabled: isHead, run: () => cherryPickDialog(c, merge) },
    { label: 'Revert…', run: () => revertDialog(c, merge) },
    '-',
    { label: `Reset ${cur} to here…`, disabled: isHead, run: () => resetDialog(c) },
    '-',
    { label: 'Copy commit SHA', hint: shortSha(c.h), run: () => copy(c.h) },
    { label: 'Copy subject', run: () => copy(c.s) }
  ]
}

function localBranchMenu(name, item) {
  const isCurrent = currentName() === name
  const cur = headLabel()
  const ref = state.data.refs.find((r) => r.type === 'head' && r.name === name)
  const remotes = state.data.remotes
  const elsewhere = state.worktreeOf.get(name)
  const ahead = Number(/ahead (\d+)/.exec(ref?.track || '')?.[1] || 0)
  const behind = Number(/behind (\d+)/.exec(ref?.track || '')?.[1] || 0)
  const menu = [
    { title: elsewhere ? `Branch ${name} · checked out in ${elsewhere}` : `Branch ${name}` },
    {
      label: 'Checkout',
      hint: elsewhere ? 'in another worktree' : 'double-click',
      disabled: isCurrent || Boolean(elsewhere),
      run: () => runAction('checkout', { branch: name }, `Switched to ${name}`)
    },
    { label: `Merge into ${cur}…`, disabled: isCurrent, run: () => mergeDialog(name, name) },
    { label: `Rebase ${cur} onto ${name}…`, disabled: isCurrent, run: () => rebaseDialog(name, name) },
    '-'
  ]
  if (isCurrent && ref?.upstream) menu.push({ label: `Pull from ${ref.upstream}…`, run: () => pullDialog(ref) })
  // Sync with the tracked branch without checking it out (runs in its worktree if it has one).
  if (ref?.upstream && ref.track !== 'gone') {
    menu.push(
      {
        label: `Fast-forward to ${ref.upstream}`,
        hint: behind ? `↓${behind}` : 'up to date',
        disabled: !behind || ahead > 0,
        run: () => syncBranchDialog(ref, 'ff')
      },
      {
        label: `Reset to ${ref.upstream}…`,
        danger: true,
        disabled: !ahead && !behind,
        run: () => syncBranchDialog(ref, 'reset')
      }
    )
  }
  if (remotes.length) menu.push({ label: 'Push…', run: () => pushDialog(name, ref) })
  menu.push(
    { label: 'Create branch from here…', run: () => createBranchDialog(item.h, name) },
    { label: 'Rename…', run: () => renameDialog(name) },
    elsewhere
      ? { label: 'Delete branch and its worktree…', danger: true, run: () => removeWorktreeBranchDialog(name) }
      : { label: 'Delete…', danger: true, disabled: isCurrent, run: () => deleteBranchDialog(name) }
  )
  for (const remote of ref?.syncedRemotes ?? []) {
    menu.push('-', { label: `Delete ${remote}/${name} from ${remote}…`, danger: true, run: () => deleteRemoteBranchDialog(`${remote}/${name}`) })
  }
  menu.push('-', { label: 'Copy branch name', run: () => copy(name) })
  return menu
}

/** Removes the worktree a branch is checked out in, then the branch: two confirmations. */
async function removeWorktreeBranchDialog(name) {
  toast('Checking the worktree…')
  const facts = await request('worktree.inspect', { branch: name }, 40000).catch((e) => ({ ok: false, error: { message: e.message } }))
  els.toast.classList.add('hidden')
  if (!facts.ok) return showOutput('Delete branch and worktree', facts.error?.message || 'Failed')
  const dirty = facts.changes + facts.untracked
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
  const summary = [
    `<li>Folder <code>${esc(facts.path)}</code> is deleted.</li>`,
    dirty ? `<li><b>${plural(facts.changes, 'changed file')}, ${plural(facts.untracked, 'untracked file')}</b> in it ${dirty === 1 ? 'is' : 'are'} lost.</li>` : '<li>It has no uncommitted changes.</li>',
    facts.unmerged
      ? `<li><b>${plural(facts.unmerged, 'commit')}</b> on ${esc(name)} ${facts.unmerged === 1 ? 'is' : 'are'} on no other branch or remote and ${facts.unmerged === 1 ? 'is' : 'are'} lost with it.</li>`
      : `<li>Every commit on ${esc(name)} is also on another branch or remote.</li>`,
    facts.ignoredCount
      ? `<li>Ignored files are deleted too: <code>${facts.ignored.map(esc).join('</code> <code>')}</code>${facts.ignoredCount > facts.ignored.length ? ` and ${facts.ignoredCount - facts.ignored.length} more` : ''}</li>`
      : ''
  ].join('')
  confirmAction({
    title: `Delete ${name} and its worktree`,
    text: `<ul class="facts">${summary}</ul>`,
    fields: [
      ...(dirty ? [{ type: 'check', key: 'force', label: 'Discard uncommitted changes', hint: 'git worktree remove --force', value: false }] : []),
      ...(facts.unmerged ? [{ type: 'check', key: 'forceBranch', label: 'Delete even if not merged', hint: 'git branch -D', value: false }] : [])
    ],
    danger: true,
    confirmLabel: 'Delete…',
    build: (v) => ({ action: 'removeWorktreeBranch', args: { branch: name, force: Boolean(v.force), forceBranch: Boolean(v.forceBranch) } }),
    beforeRun: () =>
      finalWarning({
        title: `Delete the worktree at ${facts.path}?`,
        html: `<p>This can't be undone from Orca.</p><ul class="facts">${summary}</ul>
          <p>If Orca shows this worktree as a workspace, it leaves the sidebar; close its terminals and agents first.</p>`,
        confirmLabel: `Delete worktree and ${name}`
      }),
    success: `Deleted ${name} and its worktree`
  })
}

/** Fast-forward or reset a local branch to its upstream, wherever it is checked out. */
function syncBranchDialog(ref, mode) {
  const elsewhere = state.worktreeOf.get(ref.name)
  const here = state.currentBranch?.name === ref.name
  const where = elsewhere
    ? `It is checked out in another worktree, so this runs there:<br><code>${esc(elsewhere)}</code>`
    : here
      ? 'It is checked out here.'
      : 'It is not checked out anywhere, so only the branch moves; no files change.'
  const checkedOut = Boolean(elsewhere) || here
  if (mode === 'ff') {
    confirmAction({
      title: `Fast-forward ${ref.name} to ${ref.upstream}`,
      text: `${where}`,
      fields: [{ type: 'check', key: 'fetch', label: `Fetch ${ref.upstream.split('/')[0]} first`, value: true }],
      confirmLabel: 'Fast-forward',
      build: (v) => ({ action: 'syncBranch', args: { branch: ref.name, mode: 'ff', fetch: v.fetch } }),
      success: `${ref.name} is now at ${ref.upstream}`
    })
    return
  }
  confirmAction({
    title: `Reset ${ref.name} to ${ref.upstream}?`,
    text: `${where}<br>${esc(ref.name)} will point exactly where ${esc(ref.upstream)} does. Commits only on ${esc(ref.name)}${ref.track ? ` (${esc(ref.track)})` : ''} leave the branch.`,
    fields: [
      { type: 'check', key: 'fetch', label: `Fetch ${ref.upstream.split('/')[0]} first`, value: true },
      ...(checkedOut
        ? [
            {
              type: 'check',
              key: 'discard',
              label: 'Discard uncommitted changes in that worktree',
              hint: 'Needed only if it has changes; they are lost (git reset --hard).',
              value: false
            }
          ]
        : [])
    ],
    danger: true,
    confirmLabel: 'Reset',
    build: (v) => ({ action: 'syncBranch', args: { branch: ref.name, mode: 'reset', fetch: v.fetch, discard: Boolean(v.discard) } }),
    success: `${ref.name} reset to ${ref.upstream}`
  })
}

function remoteBranchMenu(full, item) {
  const cur = headLabel()
  const local = full.slice(full.indexOf('/') + 1)
  const exists = state.data.refs.some((r) => r.type === 'head' && r.name === local)
  const tracker = state.trackedBy.get(full)
  const behind = Number(/behind (\d+)/.exec(tracker?.track || '')?.[1] || 0)
  const ahead = Number(/ahead (\d+)/.exec(tracker?.track || '')?.[1] || 0)
  const syncItems = tracker
    ? [
        {
          label: `Fast-forward ${tracker.name} to this`,
          hint: behind ? `↓${behind}` : 'up to date',
          disabled: !behind || ahead > 0,
          run: () => syncBranchDialog(tracker, 'ff')
        },
        { label: `Reset ${tracker.name} to this…`, danger: true, disabled: !ahead && !behind, run: () => syncBranchDialog(tracker, 'reset') },
        '-'
      ]
    : []
  return [
    { title: `Remote branch ${full}` },
    ...syncItems,
    exists
      ? {
          label: `Checkout ${local}`,
          hint: state.worktreeOf.get(local) ? 'in another worktree' : '',
          disabled: currentName() === local || state.worktreeOf.has(local),
          run: () => runAction('checkout', { branch: local }, `Switched to ${local}`)
        }
      : { label: `Checkout as local ${local}`, run: () => runAction('checkoutRemote', { local, remoteBranch: full }, `Switched to new branch ${local}`) },
    { label: 'Checkout as new branch…', run: () => checkoutRemoteDialog(full) },
    { label: `Merge into ${cur}…`, run: () => mergeDialog(full, full) },
    { label: `Rebase ${cur} onto ${full}…`, run: () => rebaseDialog(full, full) },
    { label: 'Create branch from here…', run: () => createBranchDialog(item.h, full) },
    '-',
    { label: `Delete from ${full.split('/')[0]}…`, danger: true, run: () => deleteRemoteBranchDialog(full) },
    '-',
    { label: 'Copy branch name', run: () => copy(full) }
  ]
}

function tagMenu(name, item) {
  const remotes = state.data.remotes
  return [
    { title: `Tag ${name}` },
    { label: 'Checkout (detached HEAD)', run: () => checkoutDetachedDialog(name, name) },
    { label: `Merge into ${headLabel()}…`, run: () => mergeDialog(name, name) },
    { label: 'Create branch from here…', run: () => createBranchDialog(item.h, name) },
    '-',
    ...(remotes.length ? [{ label: 'Push tag…', run: () => pushTagDialog(name) }] : []),
    { label: 'Delete tag…', danger: true, run: () => deleteTagDialog(name) },
    ...(remotes.length ? [{ label: 'Delete tag from remote…', danger: true, run: () => deleteRemoteTagDialog(name) }] : []),
    '-',
    { label: 'Copy tag name', run: () => copy(name) }
  ]
}

function stashMenu(item) {
  const ref = item.stash
  return [
    { title: `${ref} · ${item.s}` },
    { label: 'Apply', run: () => runAction('stashApply', { ref }, `Applied ${ref}`) },
    { label: 'Apply and restore staged changes', hint: '--index', run: () => runAction('stashApply', { ref, index: true }, `Applied ${ref}`) },
    { label: 'Pop (apply and drop)', run: () => runAction('stashPop', { ref }, `Popped ${ref}`) },
    { label: 'Create branch from stash…', run: () => stashBranchDialog(ref) },
    '-',
    { label: 'Drop…', danger: true, run: () => stashDropDialog(item) },
    '-',
    { label: 'Copy stash name', run: () => copy(ref) },
    { label: 'Copy commit SHA', hint: shortSha(item.h), run: () => copy(item.h) }
  ]
}

function stashDropDialog(item) {
  confirmAction({
    title: `Drop ${item.stash}?`,
    text: esc(item.s),
    warn: 'The stashed changes are deleted. Git can only recover them by SHA until it cleans up.',
    danger: true,
    confirmLabel: 'Drop',
    build: () => ({ action: 'stashDrop', args: { ref: item.stash } }),
    success: `Dropped ${item.stash}`
  })
}

function stashBranchDialog(ref) {
  confirmAction({
    title: `Create branch from ${ref}`,
    text: 'Checks out a new branch at the commit the stash was made on, applies the stash there and drops it.',
    fields: [{ type: 'text', key: 'name', label: 'Branch name', placeholder: 'wip/my-change' }],
    confirmLabel: 'Create',
    build: (v) => {
      if (!v.name) throw new Error('Enter a branch name')
      return { action: 'stashBranch', args: { name: v.name, ref } }
    },
    success: (v) => `Switched to ${v.name}`
  })
}

function worktreeMenu() {
  return [
    { title: 'Uncommitted changes' },
    {
      label: 'Stash changes (including untracked)',
      run: () => runAction('stash', {}, 'Changes stashed')
    },
    {
      label: 'Pop latest stash',
      disabled: !state.data.stashes.length,
      run: () => runAction('stashPop', {}, 'Stash applied')
    }
  ]
}

function openMenu(items, px, py) {
  const m = els.menu
  m.innerHTML = ''
  for (const it of items) {
    if (it === '-') {
      m.appendChild(document.createElement('hr'))
    } else if (it.title) {
      const t = document.createElement('div')
      t.className = 'title'
      t.textContent = it.title
      m.appendChild(t)
    } else {
      const b = document.createElement('button')
      b.innerHTML = `<span>${esc(it.label)}</span>${it.hint ? `<span class="hint">${esc(it.hint)}</span>` : ''}`
      if (it.danger) b.classList.add('danger')
      b.disabled = Boolean(it.disabled)
      b.addEventListener('click', () => {
        closeMenu()
        it.run()
      })
      m.appendChild(b)
    }
  }
  m.classList.remove('hidden')
  const r = m.getBoundingClientRect()
  m.style.left = `${Math.max(4, Math.min(px, window.innerWidth - r.width - 4))}px`
  m.style.top = `${Math.max(4, py + r.height > window.innerHeight - 4 ? py - r.height : py)}px`
  m.querySelector('button:not(:disabled)')?.focus({ preventScroll: true })
}
function closeMenu() {
  els.menu.classList.add('hidden')
}
document.addEventListener('pointerdown', (e) => {
  if (!els.menu.contains(e.target)) closeMenu()
})
els.menu.addEventListener('keydown', (e) => {
  const buttons = [...els.menu.querySelectorAll('button:not(:disabled)')]
  const i = buttons.indexOf(document.activeElement)
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    buttons[(i + 1) % buttons.length]?.focus()
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    buttons[(i - 1 + buttons.length) % buttons.length]?.focus()
  }
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!els.menu.classList.contains('hidden')) closeMenu()
    else if (!els.modal.classList.contains('hidden')) closeModal()
  }
})
window.addEventListener('blur', closeMenu)

// ---------- dialogs ----------
function closeModal() {
  els.modal.classList.add('hidden')
  els.modal.innerHTML = ''
  if (state.stale) {
    state.stale = false
    load()
  }
  els.graph.focus({ preventScroll: true })
}

/**
 * A confirmation dialog for one git action. `fields` collect input; `build(values)` turns them into
 * `{ action, args }`; the exact command is previewed by the worker as the person types.
 */
function confirmAction({ title, text = '', warn = '', fields = [], danger = false, confirmLabel = 'Run', build, success, beforeRun }) {
  const m = els.modal
  m.innerHTML = `<form class="modal" novalidate>
    <h3>${esc(title)}</h3>
    ${text ? `<p>${text}</p>` : ''}
    ${warn ? `<p class="warn">${warn}</p>` : ''}
    ${fields.map(fieldHtml).join('')}
    <div class="cmd" id="cmd-preview"></div>
    <div class="error" id="dlg-error"></div>
    <div class="actions">
      <button type="button" class="btn" data-cancel>Cancel</button>
      <button type="submit" class="btn ${danger ? 'danger' : 'primary'}" id="dlg-ok">${esc(confirmLabel)}</button>
    </div>
  </form>`
  m.classList.remove('hidden')
  const form = m.querySelector('form')
  const values = () => {
    const v = {}
    for (const f of fields) {
      const el = form.elements.namedItem(f.key)
      v[f.key] = f.type === 'check' ? el.checked : el.value.trim()
    }
    return v
  }
  let previewSeq = 0
  const preview = async () => {
    const seq = ++previewSeq
    let spec
    try {
      spec = build(values())
    } catch (e) {
      $('cmd-preview').textContent = ''
      $('dlg-error').textContent = e.message
      return
    }
    const res = await request('git.preview', spec, 10000).catch((e) => ({ ok: false, error: { message: e.message } }))
    if (seq !== previewSeq) return
    $('cmd-preview').textContent = res.ok ? res.commands.join('\n') : ''
    $('dlg-error').textContent = res.ok ? '' : res.error.message
    $('dlg-ok').disabled = !res.ok
  }
  form.addEventListener('input', () => {
    clearTimeout(preview.t)
    preview.t = setTimeout(preview, 120)
  })
  form.querySelector('[data-cancel]').addEventListener('click', closeModal)
  m.addEventListener('pointerdown', (e) => {
    if (e.target === m) closeModal()
  }, { once: true })
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    const spec = build(values())
    const ok = $('dlg-ok')
    // A last warning, for actions that delete things (shown over this dialog).
    if (beforeRun && !(await beforeRun(spec, values()))) return
    ok.disabled = true
    ok.textContent = 'Running…'
    const res = await request('git.action', spec, 115000).catch((err) => ({ ok: false, error: { message: err.message } }))
    if (res.ok) {
      closeModal()
      toast(typeof success === 'function' ? success(values()) : success || 'Done')
      load()
    } else {
      showOutput(title, res.error?.message || 'Failed')
      load()
    }
  })
  preview()
  const first = form.querySelector('input[type=text],textarea,select')
  ;(first || $('dlg-ok')).focus()
  if (first?.select) first.select()
}

function fieldHtml(f) {
  if (f.type === 'check') {
    return `<label class="check"><input type="checkbox" name="${f.key}" ${f.value ? 'checked' : ''}/><span>${esc(f.label)}${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</span></label>`
  }
  if (f.type === 'select') {
    return `<label class="field"><span>${esc(f.label)}</span><select name="${f.key}">${f.options
      .map((o) => `<option value="${esc(o.value)}" ${o.value === f.value ? 'selected' : ''}>${esc(o.label)}</option>`)
      .join('')}</select></label>`
  }
  if (f.type === 'textarea') {
    return `<label class="field"><span>${esc(f.label)}</span><textarea name="${f.key}" placeholder="${esc(f.placeholder || '')}">${esc(f.value || '')}</textarea></label>`
  }
  return `<label class="field"><span>${esc(f.label)}</span><input type="text" name="${f.key}" value="${esc(f.value || '')}" placeholder="${esc(f.placeholder || '')}" spellcheck="false" autocomplete="off"/></label>`
}

/** A second, final warning over the current dialog. Resolves true only on its red button. */
function finalWarning({ title, html, confirmLabel }) {
  return new Promise((resolve) => {
    const layer = document.createElement('div')
    layer.className = 'modal-backdrop final'
    layer.innerHTML = `<div class="modal warning" role="alertdialog">
      <h3>⚠ ${esc(title)}</h3>
      <div class="warning-body">${html}</div>
      <div class="actions">
        <button type="button" class="btn" data-no>Cancel</button>
        <button type="button" class="btn danger" data-yes>${esc(confirmLabel)}</button>
      </div></div>`
    document.body.appendChild(layer)
    const done = (answer) => {
      layer.remove()
      document.removeEventListener('keydown', onKey, true)
      resolve(answer)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        done(false)
      }
    }
    document.addEventListener('keydown', onKey, true)
    layer.querySelector('[data-no]').addEventListener('click', () => done(false))
    layer.querySelector('[data-yes]').addEventListener('click', () => done(true))
    // Focus Cancel, so Enter doesn't delete by accident.
    layer.querySelector('[data-no]').focus()
  })
}

function showOutput(title, output) {
  els.modal.innerHTML = `<div class="modal"><h3>${esc(title)} failed</h3><pre class="output">${esc(output)}</pre>
    <div class="actions"><button class="btn" id="diag-out">Diagnostics</button><button class="btn" id="copy-out">Copy</button><button class="btn primary" id="close-out">Close</button></div></div>`
  els.modal.classList.remove('hidden')
  $('close-out').addEventListener('click', closeModal)
  $('diag-out').addEventListener('click', openDiagnostics)
  $('copy-out').addEventListener('click', () => copy(output))
  $('close-out').focus()
}

async function runAction(action, args, success) {
  toast('Running…')
  const res = await request('git.action', { action, args }, 115000).catch((e) => ({ ok: false, error: { message: e.message } }))
  if (res.ok) toast(success)
  else showOutput(action, res.error?.message || 'Failed')
  load()
}

const dirtyNote = () =>
  state.data.uncommitted.total > 0 ? `You have ${state.data.uncommitted.total} uncommitted change(s).` : ''

function checkoutDetachedDialog(target, label) {
  confirmAction({
    title: `Checkout ${label}?`,
    text: 'HEAD will be detached at this commit. Create a branch to keep new commits.',
    warn: dirtyNote(),
    confirmLabel: 'Checkout',
    build: () => ({ action: 'checkoutDetached', args: { target } }),
    success: `HEAD is now at ${label}`
  })
}

function createBranchDialog(target, suggestion = '') {
  confirmAction({
    title: 'Create branch',
    text: `From <code>${esc(target.length === 40 ? shortSha(target) : target)}</code>`,
    fields: [
      { type: 'text', key: 'name', label: 'Branch name', value: suggestion && !suggestion.includes('/') ? `${suggestion}-copy` : '', placeholder: 'feature/my-change' },
      { type: 'check', key: 'checkout', label: 'Check it out', value: true }
    ],
    confirmLabel: 'Create',
    build: (v) => {
      if (!v.name) throw new Error('Enter a branch name')
      return { action: 'createBranch', args: { name: v.name, target, checkout: v.checkout } }
    },
    success: (v) => `Created ${v.name}`
  })
}

function createTagDialog(target) {
  confirmAction({
    title: 'Create tag',
    text: `At <code>${shortSha(target)}</code>`,
    fields: [
      { type: 'text', key: 'name', label: 'Tag name', placeholder: 'v1.2.0' },
      { type: 'textarea', key: 'message', label: 'Message (makes an annotated tag; leave empty for a lightweight one)' }
    ],
    confirmLabel: 'Create',
    build: (v) => {
      if (!v.name) throw new Error('Enter a tag name')
      return { action: 'createTag', args: { name: v.name, target, message: v.message || undefined } }
    },
    success: (v) => `Tagged ${v.name}`
  })
}

function mergeDialog(target, label) {
  confirmAction({
    title: `Merge ${label} into ${headLabel()}`,
    warn: dirtyNote(),
    fields: [
      { type: 'check', key: 'noFf', label: 'Always create a merge commit (--no-ff)', value: true },
      {
        type: 'check',
        key: 'noCommit',
        label: "Don't commit (--no-commit)",
        hint: 'Stops before the merge commit so you can review or edit the result, then commit or abort from the banner.',
        value: false
      },
      { type: 'check', key: 'squash', label: 'Squash (stage the changes without committing)', value: false }
    ],
    confirmLabel: 'Merge',
    build: (v) => {
      if (v.noCommit && v.squash) throw new Error('Choose either "Don\'t commit" or "Squash", not both.')
      return { action: 'merge', args: { target, noFf: v.noFf, noCommit: v.noCommit, squash: v.squash } }
    },
    success: (v) =>
      v.noCommit ? `Merged ${label} without committing. Commit it from the banner.` : v.squash ? `Squashed ${label} into the index` : `Merged ${label}`
  })
}

function rebaseDialog(target, label) {
  confirmAction({
    title: `Rebase ${headLabel()} onto ${label}`,
    text: 'Commits on the current branch are replayed on top of the target. Their SHAs change; branches already pushed will need a force push.',
    warn: dirtyNote(),
    confirmLabel: 'Rebase',
    build: () => ({ action: 'rebase', args: { target } }),
    success: `Rebased onto ${label}`
  })
}

function cherryPickDialog(c, merge) {
  confirmAction({
    title: `Cherry-pick ${shortSha(c.h)} onto ${headLabel()}`,
    text: esc(c.s),
    fields: [
      { type: 'check', key: 'noCommit', label: 'Stage the changes without committing (--no-commit)', value: false }
    ],
    confirmLabel: 'Cherry-pick',
    build: (v) => ({ action: 'cherryPick', args: { target: c.h, merge, noCommit: v.noCommit } }),
    success: 'Cherry-picked'
  })
}

function revertDialog(c, merge) {
  confirmAction({
    title: `Revert ${shortSha(c.h)}`,
    text: `Creates a new commit on ${esc(headLabel())} that undoes “${esc(c.s)}”.${merge ? ' Merge commits are reverted against their first parent.' : ''}`,
    confirmLabel: 'Revert',
    build: () => ({ action: 'revert', args: { target: c.h, merge } }),
    success: 'Reverted'
  })
}

function resetDialog(c) {
  const confirm = () =>
    confirmAction({
      title: `Reset ${headLabel()} to ${shortSha(c.h)}`,
      text: esc(c.s),
      fields: [
        {
          type: 'select',
          key: 'mode',
          label: 'Mode',
          value: 'mixed',
          options: [
            { value: 'soft', label: 'Soft — keep changes staged' },
            { value: 'mixed', label: 'Mixed — keep changes in the working tree' },
            { value: 'hard', label: 'Hard — discard all changes (cannot be undone)' }
          ]
        }
      ],
      warn: 'Commits after this one leave the branch. Hard mode also deletes uncommitted work.',
      danger: true,
      confirmLabel: 'Reset',
      build: (v) => ({ action: 'reset', args: { target: c.h, mode: v.mode } }),
      success: (v) => `Reset (${v.mode}) to ${shortSha(c.h)}`
    })
  confirm()
}

function pullDialog(ref) {
  confirmAction({
    title: `Pull ${ref.name} from ${ref.upstream}`,
    warn: dirtyNote(),
    fields: [
      {
        type: 'select',
        key: 'how',
        label: 'Strategy',
        value: 'ff',
        options: [
          { value: 'ff', label: 'Fast-forward only' },
          { value: 'merge', label: 'Merge' },
          { value: 'rebase', label: 'Rebase' }
        ]
      }
    ],
    confirmLabel: 'Pull',
    build: (v) => ({ action: 'pull', args: { ffOnly: v.how === 'ff', rebase: v.how === 'rebase' } }),
    success: 'Pulled'
  })
}

function pushDialog(name, ref) {
  const remotes = state.data.remotes
  const upstreamRemote = ref?.upstream ? ref.upstream.split('/')[0] : null
  const def = upstreamRemote && remotes.includes(upstreamRemote) ? upstreamRemote : remotes.includes('origin') ? 'origin' : remotes[0]
  confirmAction({
    title: `Push ${name}`,
    fields: [
      { type: 'select', key: 'remote', label: 'Remote', value: def, options: remotes.map((r) => ({ value: r, label: r })) },
      { type: 'check', key: 'setUpstream', label: 'Set as upstream (-u)', value: !ref?.upstream },
      { type: 'check', key: 'forceWithLease', label: 'Force with lease', hint: 'Overwrites the remote branch if nobody else pushed to it since your last fetch.', value: false }
    ],
    confirmLabel: 'Push',
    build: (v) => ({ action: 'pushBranch', args: { name, remote: v.remote, setUpstream: v.setUpstream, forceWithLease: v.forceWithLease } }),
    success: (v) => `Pushed ${name} to ${v.remote}`
  })
}

function renameDialog(name) {
  confirmAction({
    title: `Rename ${name}`,
    fields: [{ type: 'text', key: 'to', label: 'New name', value: name }],
    confirmLabel: 'Rename',
    build: (v) => {
      if (!v.to || v.to === name) throw new Error('Enter a new name')
      return { action: 'renameBranch', args: { from: name, to: v.to } }
    },
    success: (v) => `Renamed to ${v.to}`
  })
}

function deleteBranchDialog(name) {
  confirmAction({
    title: `Delete branch ${name}?`,
    fields: [{ type: 'check', key: 'force', label: 'Force delete even if not merged (-D)', value: false }],
    danger: true,
    confirmLabel: 'Delete',
    build: (v) => ({ action: 'deleteBranch', args: { name, force: v.force } }),
    success: `Deleted ${name}`
  })
}

function deleteRemoteBranchDialog(full) {
  const slash = full.indexOf('/')
  const remote = full.slice(0, slash)
  const name = full.slice(slash + 1)
  confirmAction({
    title: `Delete ${name} from ${remote}?`,
    warn: 'This removes the branch on the remote server for everyone.',
    danger: true,
    confirmLabel: 'Delete remote branch',
    build: () => ({ action: 'deleteRemoteBranch', args: { remote, name } }),
    success: `Deleted ${full}`
  })
}

function checkoutRemoteDialog(full) {
  confirmAction({
    title: `Checkout ${full} as a new branch`,
    fields: [{ type: 'text', key: 'local', label: 'Local branch name', value: full.slice(full.indexOf('/') + 1) }],
    confirmLabel: 'Checkout',
    build: (v) => {
      if (!v.local) throw new Error('Enter a branch name')
      return { action: 'checkoutRemote', args: { local: v.local, remoteBranch: full } }
    },
    success: (v) => `Switched to ${v.local}`
  })
}

function remoteField() {
  const remotes = state.data.remotes
  return { type: 'select', key: 'remote', label: 'Remote', value: remotes.includes('origin') ? 'origin' : remotes[0], options: remotes.map((r) => ({ value: r, label: r })) }
}

function pushTagDialog(name) {
  confirmAction({
    title: `Push tag ${name}`,
    fields: [remoteField()],
    confirmLabel: 'Push',
    build: (v) => ({ action: 'pushTag', args: { name, remote: v.remote } }),
    success: (v) => `Pushed ${name} to ${v.remote}`
  })
}

function deleteTagDialog(name) {
  confirmAction({
    title: `Delete tag ${name}?`,
    text: 'Deletes the local tag only.',
    danger: true,
    confirmLabel: 'Delete',
    build: () => ({ action: 'deleteTag', args: { name } }),
    success: `Deleted tag ${name}`
  })
}

function deleteRemoteTagDialog(name) {
  confirmAction({
    title: `Delete tag ${name} from remote?`,
    fields: [remoteField()],
    danger: true,
    confirmLabel: 'Delete remote tag',
    build: (v) => ({ action: 'deleteRemoteTag', args: { name, remote: v.remote } }),
    success: `Deleted remote tag ${name}`
  })
}

// ---------- diagnostics ----------
function panelSection() {
  return [
    '',
    '## Panel',
    `host API: ${orca.api ? `${orca.api.major}.${orca.api.minor}` : 'unknown'}`,
    `locale: ${orca.locale ?? navigator.language}`,
    `theme: ${document.documentElement.classList.contains('dark') ? 'dark' : 'light'}`,
    `size: ${window.innerWidth}x${window.innerHeight}`,
    `options: ${JSON.stringify(state.options)}`,
    `loaded: ${state.data ? `${state.data.commits.length} commits, ${state.data.refs.length} refs, hasMore=${state.data.hasMore}, lanes=${state.layout?.maxWidth}` : 'nothing'}`,
    '',
    '## Panel events (newest last)',
    panelLog.length ? panelLog.join('\n') : '(none)'
  ].join('\n')
}

function showReport(title, text) {
  els.modal.innerHTML = `<div class="modal wide"><h3>${esc(title)}</h3>
    <p>Copy this and paste it into your bug report or chat. It includes host names and paths, but no keys or passwords.</p>
    <pre class="output report">${esc(text)}</pre>
    <div class="actions"><button class="btn" id="save-report">Save…</button><button class="btn" id="copy-report">Copy</button><button class="btn primary" id="close-report">Close</button></div></div>`
  els.modal.classList.remove('hidden')
  $('close-report').addEventListener('click', closeModal)
  $('copy-report').addEventListener('click', () => copy(text))
  $('save-report').addEventListener('click', async () => {
    try {
      const r = await orca.files.saveAs({ suggestedName: 'remote-git-graph-diagnostics.txt', mimeType: 'text/plain', data: text })
      if (r.status === 'saved') toast('Saved')
    } catch (e) {
      toast(`Save failed: ${e.message}`, 'error')
    }
  })
  if (!orca.files) $('save-report').remove()
  $('copy-report').focus()
}

async function openDiagnostics() {
  closeMenu()
  els.modal.innerHTML = `<div class="modal"><h3>Running diagnostics…</h3><p>Checking settings, the workspace, SSH and git on the host. This can take up to a minute.</p></div>`
  els.modal.classList.remove('hidden')
  let text
  try {
    const res = await request('diag.run', {}, 110000)
    text = res.text
  } catch (e) {
    // The worker did not answer at all: report what the panel knows.
    text = `# Remote Git Graph diagnostics\nThe worker did not answer diag.run: [${e.code ?? '?'}] ${e.message}`
  }
  showReport('Diagnostics', `${text}\n${panelSection()}`)
}

async function openActivityLog() {
  let text
  try {
    text = (await request('diag.log', {}, 10000)).text
  } catch (e) {
    text = `The worker did not answer diag.log: [${e.code ?? '?'}] ${e.message}`
  }
  showReport('Recent activity', `## Worker\n${text}\n${panelSection()}`)
}

// ---------- toolbar ----------
els.refresh.addEventListener('click', () => load())
els.fetch.addEventListener('click', async () => {
  els.fetch.classList.add('busy')
  const res = await request('git.action', { action: 'fetch', args: {} }, 115000).catch((e) => ({ ok: false, error: { message: e.message } }))
  els.fetch.classList.remove('busy')
  setFetchStatus({ ok: res.ok, at: Date.now(), error: res.ok ? null : res.error?.message })
  if (res.ok) toast('Fetched')
  else showOutput('Fetch', res.error?.message || 'Failed')
  load()
})

function setFetchStatus(st) {
  state.fetchStatus = st
  updateFetchTitle()
}
function updateFetchTitle() {
  const st = state.fetchStatus
  const ago = st ? `${relTime(st.at / 1000)} ago`.replace('now ago', 'just now') : ''
  els.fetchDot.classList.toggle('hidden', !st || st.ok)
  els.fetch.title = !st
    ? 'Fetch all remotes (git fetch --all --prune)'
    : st.ok
      ? `Fetch all remotes · last fetched ${ago}`
      : `Fetch all remotes · last fetch failed ${ago}:\n${st.error}`
}

els.pull.addEventListener('click', async () => {
  const ref = state.currentBranch
  if (!ref?.upstream) return
  const ahead = Number(/ahead (\d+)/.exec(ref.track || '')?.[1] || 0)
  const behind = Number(/behind (\d+)/.exec(ref.track || '')?.[1] || 0)
  // Diverged: a fast-forward can't work, so ask how to combine them.
  if (ahead && behind) return pullDialog(ref)
  els.pull.classList.add('busy')
  const res = await request('git.action', { action: 'pull', args: { ffOnly: true } }, 115000).catch((e) => ({ ok: false, error: { message: e.message } }))
  els.pull.classList.remove('busy')
  if (res.ok) toast(`Pulled ${ref.upstream}`)
  else if (/not possible to fast-forward|diverg/i.test(res.error?.message || '')) pullDialog(ref)
  else showOutput('Pull', res.error?.message || 'Failed')
  load()
})

els.push.addEventListener('click', async () => {
  const ref = state.currentBranch
  if (!ref) return
  if (!ref.upstream || ref.track === 'gone') return pushDialog(ref.name, ref)
  const slash = ref.upstream.indexOf('/')
  const remote = ref.upstream.slice(0, slash)
  const branch = ref.upstream.slice(slash + 1)
  if (!state.data.remotes.includes(remote)) return pushDialog(ref.name, ref)
  els.push.classList.add('busy')
  const res = await request('git.action', { action: 'pushUpstream', args: { remote, branch } }, 115000).catch((e) => ({ ok: false, error: { message: e.message } }))
  els.push.classList.remove('busy')
  if (res.ok) toast(`Pushed to ${ref.upstream}`)
  else showOutput('Push', `${res.error?.message || 'Failed'}\n\nIf the remote has commits you don't have, pull first. To overwrite it, use Push… with "Force with lease" from the branch's menu.`)
  load()
})

els.options.addEventListener('click', (e) => {
  const o = state.options
  const check = (on) => (on ? '✓ ' : ' ')
  const r = els.options.getBoundingClientRect()
  const set = (patch, reload = true) => {
    Object.assign(state.options, patch)
    saveOptions()
    if (reload) load({ reset: true })
    else render()
  }
  openMenu(
    [
      { title: 'Show' },
      { label: `${check(o.scope === 'all')}All branches`, run: () => set({ scope: 'all' }) },
      { label: `${check(o.scope === 'current')}Current branch only`, run: () => set({ scope: 'current' }) },
      {
        label: `${check(o.scope === 'selected')}Selected branches…`,
        hint: selectionFor(state.lastRoot).length ? `${selectionFor(state.lastRoot).length}` : '',
        run: openBranchPicker
      },
      '-',
      { label: `${check(o.showRemotes)}Remote branches`, disabled: o.scope !== 'all', run: () => set({ showRemotes: !o.showRemotes }) },
      { label: `${check(o.showTags)}Tags`, disabled: o.scope !== 'all', run: () => set({ showTags: !o.showTags }) },
      '-',
      {
        label: `${check(o.dimRemoteOnly)}Gray out remote-only branches`,
        run: () => {
          set({ dimRemoteOnly: !o.dimRemoteOnly }, false)
          if (state.data) {
            layoutRows()
            render()
          }
        }
      },
      { label: `${check(o.showMeta)}Author, SHA and date`, run: () => set({ showMeta: !o.showMeta }, false) },
      { label: `${check(o.dateMode === 'relative')}Relative dates`, run: () => set({ dateMode: o.dateMode === 'relative' ? 'absolute' : 'relative' }, false) },
      '-',
      { title: `Text size · ${Math.round(o.scale * 100)}%` },
      { label: 'Larger', hint: 'Ctrl +', disabled: o.scale >= SCALES[SCALES.length - 1], run: () => stepScale(1) },
      { label: 'Smaller', hint: 'Ctrl −', disabled: o.scale <= SCALES[0], run: () => stepScale(-1) },
      { label: 'Reset', hint: 'Ctrl 0', disabled: o.scale === 1, run: () => stepScale(0) },
      '-',
      { label: 'Diagnostics…', run: openDiagnostics },
      { label: 'Recent activity log…', run: openActivityLog }
    ],
    r.right - 210,
    r.bottom + 2
  )
  e.stopPropagation()
})

// ---------- text size ----------
function stepScale(dir) {
  const i = SCALES.indexOf(state.options.scale)
  const next = dir === 0 ? 1 : SCALES[Math.min(SCALES.length - 1, Math.max(0, (i < 0 ? 2 : i) + dir))]
  if (next === state.options.scale) return
  // Keep the same commit at the top of the view.
  const firstRow = Math.floor(els.graph.scrollTop / ROW_H)
  state.options.scale = next
  saveOptions()
  applyScale()
  if (state.data) {
    layoutRows()
    els.graph.scrollTop = firstRow * ROW_H
    render()
  }
  toast(`Text size ${Math.round(next * 100)}%`)
}

document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return
  if (e.key === '=' || e.key === '+') stepScale(1)
  else if (e.key === '-' || e.key === '_') stepScale(-1)
  else if (e.key === '0') stepScale(0)
  else return
  e.preventDefault()
  e.stopPropagation()
})

// ---------- branch picker ----------
function openBranchPicker() {
  if (!state.data) return
  const root = state.data.root
  const chosen = new Set(selectionFor(root).map((r) => `${r.type}:${r.name}`))
  const heads = state.data.refs.filter((r) => r.type === 'head')
  const remotes = state.data.refs.filter((r) => r.type === 'remote')
  // Common long-lived branches first, then the rest alphabetically.
  const rank = (name) => {
    const base = name.slice(name.indexOf('/') + 1)
    const i = ['main', 'master', 'staging', 'develop', 'dev', 'release'].indexOf(base)
    return i < 0 ? 99 : i
  }
  const sort = (list) => [...list].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
  const item = (r) => {
    const key = `${r.type}:${r.name}`
    const current = r.type === 'head' && r.current
    return `<label class="pick" data-name="${esc(r.name.toLowerCase())}"><input type="checkbox" value="${esc(key)}" ${chosen.has(key) ? 'checked' : ''}/>
      <span class="ref${r.type === 'remote' ? ' remote' : ''}${current ? ' current' : ''}" style="--c:${branchColor(r.type, r.name)}">${r.type === 'remote' ? CLOUD_ICON : ''}<span>${esc(r.name)}</span></span>
      ${r.type === 'head' && r.track ? `<small>${esc(r.track)}</small>` : ''}</label>`
  }
  els.modal.innerHTML = `<form class="modal wide picker" novalidate>
    <h3>Show selected branches</h3>
    <p>Only commits on these branches are drawn. Pick two (e.g. <code>main</code> and <code>staging</code>) to see how many commits each has that the other doesn't.</p>
    <input type="text" class="pick-filter" placeholder="Filter branches…" spellcheck="false" autocomplete="off" />
    <div class="pick-list">
      <div class="pick-head">Local</div>${sort(heads).map(item).join('') || '<p class="none">No local branches</p>'}
      <div class="pick-head">Remote</div>${sort(remotes).map(item).join('') || '<p class="none">No remote branches</p>'}
    </div>
    <label class="check"><input type="checkbox" name="includeHead" ${state.options.includeHead ? 'checked' : ''}/><span>Also show the checked-out commit (HEAD)</span></label>
    <div class="actions">
      <button type="button" class="btn" data-clear>Show all branches</button>
      <span style="flex:1"></span>
      <button type="button" class="btn" data-cancel>Cancel</button>
      <button type="submit" class="btn primary">Show</button>
    </div>
  </form>`
  els.modal.classList.remove('hidden')
  const form = els.modal.querySelector('form')
  const filter = form.querySelector('.pick-filter')
  filter.addEventListener('input', () => {
    const q = filter.value.trim().toLowerCase()
    form.querySelectorAll('.pick').forEach((el) => el.classList.toggle('hidden', Boolean(q) && !el.dataset.name.includes(q)))
  })
  form.querySelector('[data-cancel]').addEventListener('click', closeModal)
  form.querySelector('[data-clear]').addEventListener('click', () => {
    state.options.scope = 'all'
    saveOptions()
    closeModal()
    load({ reset: true })
  })
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const picked = [...form.querySelectorAll('.pick-list input:checked')].map((el) => {
      const [type, ...rest] = el.value.split(':')
      return { type, name: rest.join(':') }
    })
    state.options.selectedByRepo = { ...(state.options.selectedByRepo || {}), [root]: picked }
    state.options.includeHead = form.elements.namedItem('includeHead').checked
    state.options.scope = picked.length ? 'selected' : 'all'
    saveOptions()
    closeModal()
    load({ reset: true })
  })
  filter.focus()
}

/** The bar under the search box while a branch filter is on: what is shown, and the comparison. */
function renderFilterBar() {
  const bar = els.filterbar
  const picked = selectionFor(state.data?.root)
  if (!state.data || state.options.scope !== 'selected' || !picked.length) {
    bar.classList.add('hidden')
    return
  }
  const badge = (r) =>
    `<span class="ref${r.type === 'remote' ? ' remote' : ''}" style="--c:${branchColor(r.type, r.name)}">${r.type === 'remote' ? CLOUD_ICON : ''}<span>${esc(r.name)}</span></span>`
  const missing = picked.filter((p) => !state.data.refs.some((r) => r.type === p.type && r.name === p.name))
  let compare = ''
  const c = state.data.compare
  if (picked.length === 2 && c) {
    const [a, b] = picked
    compare =
      c.left === 0 && c.right === 0
        ? `<span class="cmp">same commit</span>`
        : `<span class="cmp" title="Commits on ${esc(a.name)} that are not on ${esc(b.name)}">only in ${esc(a.name)} <b>${c.left}</b></span>
           <span class="cmp" title="Commits on ${esc(b.name)} that are not on ${esc(a.name)}">only in ${esc(b.name)} <b>${c.right}</b></span>`
  }
  bar.innerHTML = `<span class="refs">${picked.map(badge).join('')}${state.options.includeHead ? '<span class="plus">+ HEAD</span>' : ''}</span>
    ${compare}
    ${missing.length ? `<span class="cmp warn" title="Deleted or renamed">${missing.length} not found</span>` : ''}
    <span class="grow"></span>
    <button class="btn" data-edit>Edit</button>
    <button class="icon" data-clear title="Show all branches">✕</button>`
  bar.classList.remove('hidden')
  bar.querySelector('[data-edit]').addEventListener('click', openBranchPicker)
  bar.querySelector('[data-clear]').addEventListener('click', () => {
    state.options.scope = 'all'
    saveOptions()
    load({ reset: true })
  })
}

// ---------- search ----------
function applySearch(jump = true) {
  const q = state.search.toLowerCase()
  if (!q) {
    state.matches = []
    state.matchSet = null
    els.searchCount.textContent = ''
    return
  }
  const matches = []
  state.items.forEach((c, i) => {
    if (c.virtual) return
    const refs = state.refsBySha.get(c.h)
    const refNames = refs ? [...refs.heads, ...refs.remotes, ...refs.tags].map((r) => r.name).join(' ') : ''
    const hay = `${c.s}\n${c.an}\n${c.ae ?? ''}\n${refNames}\n${c.stash ?? ''}`.toLowerCase()
    if (hay.includes(q) || c.h.startsWith(q)) matches.push(i)
  })
  state.matches = matches
  state.matchSet = new Set(matches)
  if (jump) state.matchIndex = matches.length ? 0 : -1
  else state.matchIndex = Math.min(state.matchIndex, matches.length - 1)
  els.searchCount.textContent = matches.length ? `${state.matchIndex + 1}/${matches.length}` : '0'
  if (jump && matches.length) select(matches[0], { details: false })
}

els.search.addEventListener('input', () => {
  state.search = els.search.value.trim()
  applySearch(true)
  render()
})
els.search.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && state.matches.length) {
    e.preventDefault()
    const n = state.matches.length
    state.matchIndex = (state.matchIndex + (e.shiftKey ? n - 1 : 1)) % n
    els.searchCount.textContent = `${state.matchIndex + 1}/${n}`
    select(state.matches[state.matchIndex])
  } else if (e.key === 'Escape') {
    els.search.value = ''
    state.search = ''
    applySearch(false)
    render()
  }
})

// ---------- auto refresh ----------
// The worker watches the repository (and fetches) in the background and posts `graph.changed`;
// the panel only says it is alive, every minute, so that keeps working while it is hidden.
function heartbeat(settingsChanged = false) {
  request('panel.alive', { settingsChanged }, 15000)
    .then((res) => {
      if (res?.fetch) setFetchStatus(res.fetch)
    })
    .catch(() => {})
}

async function readSettings() {
  let pageSize = 300
  try {
    const s = await orca.settings.get()
    if (typeof s.pageSize === 'number') pageSize = s.pageSize
  } catch {}
  state.pageSize = Math.min(Math.max(pageSize, 50), 3000)
}

function onRepositoryChanged() {
  if (document.visibilityState === 'hidden' || !els.modal.classList.contains('hidden')) {
    state.stale = true
    return
  }
  load()
}

// ---------- start ----------
async function start() {
  applyScale()
  await readSettings()
  state.limit = state.pageSize
  heartbeat()
  setInterval(heartbeat, 60000)
  setInterval(updateFetchTitle, 30000)
  try {
    orca.plugin.on('graph.changed', onRepositoryChanged)
    orca.plugin.on('fetch.status', (st) => setFetchStatus(st))
  } catch {}
  try {
    orca.settings.onDidChange(() => readSettings().then(() => {
      heartbeat(true)
      load()
    }))
  } catch {}
  try {
    // Fires once right away with the current workspace, then on every focus change.
    orca.on('workspace.changed', () => {
      state.fingerprint = null
      load({ reset: true })
    })
  } catch {
    load({ reset: true })
  }
  // In case the subscription is refused or slow, load anyway.
  setTimeout(() => {
    if (!state.data && !state.loading && state.generation === 0) load({ reset: true })
  }, 1500)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      heartbeat()
      if (state.stale) {
        state.stale = false
        load()
      }
    }
  })
  els.graph.focus({ preventScroll: true })
}

start()
