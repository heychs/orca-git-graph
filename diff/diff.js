// Read-only diff viewer for `.gitgraphdiff` snapshots written by the worker.
import { alignBlock, highlightPair } from './intraline.js'
const orca = window.orca
const $ = (id) => document.getElementById(id)
const els = {
  head: $('head'),
  main: $('main'),
  toast: $('toast'),
  clip: $('clip'),
  ruler: $('ruler'),
  marks: $('ruler-marks'),
  thumb: $('ruler-thumb')
}

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const prefs = (() => {
  try {
    return { layout: 'unified', full: false, wrap: false, ...JSON.parse(localStorage.getItem('gg.diff') || '{}') }
  } catch {
    return { layout: 'unified', full: false, wrap: false }
  }
})()
const savePrefs = () => {
  try {
    localStorage.setItem('gg.diff', JSON.stringify(prefs))
  } catch {}
}

let snapshot = null

function toast(message) {
  els.toast.textContent = message
  els.toast.className = 'toast'
  clearTimeout(toast.t)
  toast.t = setTimeout(() => els.toast.classList.add('hidden'), 1800)
}
function copy(text) {
  els.clip.value = text
  els.clip.select()
  toast(document.execCommand('copy') ? 'Copied' : 'Copy failed')
}

// ---------- parsing ----------

/** Unified diff → files → hunks → lines ({t: ' '|'+'|'-'|'\\', a, b, text}). */
export function parsePatch(text) {
  const files = []
  let file = null
  let hunk = null
  let a = 0
  let b = 0
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = { header: [], hunks: [], binary: false }
      files.push(file)
      hunk = null
      continue
    }
    if (!file) continue
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line)
    if (m) {
      a = Number(m[1])
      b = Number(m[2])
      hunk = { a, b, context: m[3].trim(), lines: [] }
      file.hunks.push(hunk)
      continue
    }
    if (!hunk) {
      if (/^Binary files .* differ$/.test(line) || line.startsWith('GIT binary patch')) file.binary = true
      if (line) file.header.push(line)
      continue
    }
    const t = line[0]
    if (t === ' ') hunk.lines.push({ t, a: a++, b: b++, text: line.slice(1) })
    else if (t === '-') hunk.lines.push({ t, a: a++, b: null, text: line.slice(1) })
    else if (t === '+') hunk.lines.push({ t, a: null, b: b++, text: line.slice(1) })
    else if (t === '\\') hunk.lines.push({ t, a: null, b: null, text: line.slice(2) })
  }
  return files
}

/** Groups a hunk into context lines and change blocks (removed lines followed by added ones). */
function blocks(lines) {
  const out = []
  let i = 0
  while (i < lines.length) {
    const l = lines[i]
    if (l.t === '-' || l.t === '+') {
      const del = []
      const add = []
      while (i < lines.length && lines[i].t === '-') del.push(lines[i++])
      while (i < lines.length && lines[i].t === '+') add.push(lines[i++])
      // "\ No newline at end of file" belongs to the change above it.
      while (i < lines.length && lines[i].t === '\\') i++
      out.push({ kind: 'change', del, add })
    } else {
      if (l.t === ' ') out.push({ kind: 'ctx', line: l })
      i++
    }
  }
  return out
}

// ---------- rendering ----------

const td = (cls, html) => `<td class="${cls}">${html}</td>`
const num = (n) => (n == null ? '' : String(n))

function renderUnified(hunks) {
  const rows = []
  for (const h of hunks) {
    rows.push(`<tr class="hunk"><td class="ln" colspan="2"></td><td class="code" colspan="2">@@ -${h.a} +${h.b} @@ ${esc(h.context)}</td></tr>`)
    for (const bl of blocks(h.lines)) {
      if (bl.kind === 'ctx') {
        const l = bl.line
        rows.push(`<tr class="ctx">${td('ln', num(l.a))}${td('ln', num(l.b))}${td('sign', '')}${td('code', esc(l.text))}</tr>`)
        continue
      }
      // Removed lines first, then added ones (as git prints them), each with the characters that
      // changed against the line it was paired with.
      const marked = new Map()
      for (const r of alignBlock(bl.del, bl.add)) {
        if (!r.paired) continue
        const h = highlightPair(r.del.text, r.add.text, esc)
        if (h) {
          marked.set(r.del, h[0])
          marked.set(r.add, h[1])
        }
      }
      for (const l of bl.del) {
        rows.push(`<tr class="del">${td('ln', num(l.a))}${td('ln', '')}${td('sign', '−')}${td('code', marked.get(l) ?? esc(l.text))}</tr>`)
      }
      for (const l of bl.add) {
        rows.push(`<tr class="add">${td('ln', '')}${td('ln', num(l.b))}${td('sign', '+')}${td('code', marked.get(l) ?? esc(l.text))}</tr>`)
      }
    }
  }
  return `<table class="diff unified${prefs.wrap ? ' wrap' : ''}"><colgroup><col class="c-ln"><col class="c-ln"><col class="c-sign"><col></colgroup><tbody>${rows.join('')}</tbody></table>`
}

function renderSplit(hunks) {
  const rows = []
  const side = (l, cls, html) =>
    l ? `${td(`ln ${cls}`, num(cls === 'add' ? l.b : l.a))}${td(`code ${cls}`, html)}` : `${td('ln blank', '')}${td('code blank', '')}`
  for (const h of hunks) {
    rows.push(`<tr class="hunk"><td class="ln"></td><td class="code" colspan="3">@@ -${h.a} +${h.b} @@ ${esc(h.context)}</td></tr>`)
    for (const bl of blocks(h.lines)) {
      if (bl.kind === 'ctx') {
        const l = bl.line
        rows.push(`<tr class="ctx">${td('ln', num(l.a))}${td('code', esc(l.text))}${td('ln', num(l.b))}${td('code', esc(l.text))}</tr>`)
        continue
      }
      // Each removed line sits beside the added line it most resembles.
      for (const r of alignBlock(bl.del, bl.add)) {
        const pair = r.paired ? highlightPair(r.del.text, r.add.text, esc) : null
        rows.push(
          `<tr>${side(r.del, 'del', r.del ? (pair ? pair[0] : esc(r.del.text)) : '')}${side(r.add, 'add', r.add ? (pair ? pair[1] : esc(r.add.text)) : '')}</tr>`
        )
      }
    }
  }
  // Two fixed half-width columns can't scroll sideways one at a time, so split view always wraps.
  return `<table class="diff split wrap"><colgroup><col class="c-ln"><col class="c-half"><col class="c-ln"><col class="c-half"></colgroup><tbody>${rows.join('')}</tbody></table>`
}

function relTime(sec) {
  const t = new Date(sec * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`
}

function render() {
  const s = snapshot
  if (!s) return
  const useFull = prefs.full && s.patchFull
  const files = parsePatch(useFull ? s.patchFull : s.patch)
  const file = files[0]
  let add = 0
  let del = 0
  for (const h of file?.hunks ?? []) for (const l of h.lines) l.t === '+' ? add++ : l.t === '-' ? del++ : 0

  const renamed = s.from ? `<span class="from">${esc(s.from)}</span> → ` : ''
  els.head.innerHTML = `
    <div class="title">
      <span class="path" title="${esc(s.path)}">${renamed}<b>${esc(s.path)}</b></span>
      <span class="stat"><span class="add">+${add}</span> <span class="del">−${del}</span></span>
    </div>
    <div class="sub">${
      s.worktree
        ? `<span class="subject">${s.untracked ? 'Untracked file (all lines new)' : 'Uncommitted changes, working tree against HEAD'}</span>
           <span class="who">snapshot ${relTime(s.at)}${s.sha ? ` · HEAD ${esc(s.sha.slice(0, 7))}` : ''}</span>`
        : `<a class="sha" data-copy="${esc(s.sha)}" title="Copy commit SHA">${esc(s.sha.slice(0, 8))}</a>
           <span class="subject" title="${esc(s.subject)}">${esc(s.subject)}</span>
           <span class="who">${esc(s.author)} · ${relTime(s.at)}${s.parent ? ` · vs ${esc(s.parent.slice(0, 7))}${s.merge ? ' (first parent)' : ''}` : ' · root commit'}</span>`
    }
    </div>
    <div class="bar">
      <div class="seg">
        <button data-layout="unified" class="${prefs.layout === 'unified' ? 'on' : ''}">Unified</button>
        <button data-layout="split" class="${prefs.layout === 'split' ? 'on' : ''}">Split</button>
      </div>
      <label class="chk${s.patchFull ? '' : ' disabled'}" title="${s.patchFull ? 'Show the whole file around the changes' : 'File too large for full view'}"><input type="checkbox" data-opt="full" ${useFull ? 'checked' : ''} ${s.patchFull ? '' : 'disabled'}/> Full file</label>
      <label class="chk${prefs.layout === 'split' ? ' disabled' : ''}" title="${prefs.layout === 'split' ? 'Split view always wraps long lines' : 'Wrap long lines'}"><input type="checkbox" data-opt="wrap" ${prefs.wrap || prefs.layout === 'split' ? 'checked' : ''} ${prefs.layout === 'split' ? 'disabled' : ''}/> Wrap</label>
      <button class="link" data-copy="${esc(s.path)}">Copy path</button>
    </div>`

  if (!file) {
    els.ruler.classList.add('hidden')
    els.main.innerHTML = `<p class="diff-empty">No changes to this file in this commit${s.merge ? ' against its first parent' : ''}.</p>`
    return
  }
  if (file.binary) {
    els.ruler.classList.add('hidden')
    els.main.innerHTML = `<p class="diff-empty">Binary file — no text diff.</p>`
    return
  }
  if (!file.hunks.length) {
    els.ruler.classList.add('hidden')
    els.main.innerHTML = `<p class="diff-empty">${esc(file.header.filter((h) => /^(rename|similarity|new file|deleted file|old mode|new mode)/.test(h)).join('\n') || 'No content changes.')}</p>`
    return
  }
  const body = prefs.layout === 'split' ? renderSplit(file.hunks) : renderUnified(file.hunks)
  els.main.innerHTML = `${s.truncated ? '<p class="diff-note">This diff is very large; only the first part is shown.</p>' : ''}${body}`
  drawRuler()
}

// ---------- overview ruler ----------
// A strip beside the scrollbar with a mark for every removed (left lane) and added (right lane)
// stretch of lines, and a box for what is on screen; click or drag it to jump.

function drawRuler() {
  const table = els.main.querySelector('table.diff')
  els.marks.innerHTML = ''
  els.ruler.classList.toggle('hidden', !table)
  if (!table) return
  const total = els.main.scrollHeight || 1
  const H = els.ruler.clientHeight
  const segments = []
  const add = (kind, top, height) => {
    const last = segments[segments.length - 1]
    // Merge touching rows of the same kind into one mark.
    if (last && last.kind === kind && top <= last.top + last.height + 1) last.height = top + height - last.top
    else segments.push({ kind, top, height })
  }
  const base = table.offsetTop
  for (const tr of table.rows) {
    const top = base + tr.offsetTop
    const h = tr.offsetHeight
    if (tr.classList.contains('del') || tr.querySelector('td.code.del')) add('del', top, h)
    if (tr.classList.contains('add') || tr.querySelector('td.code.add')) add('add', top, h)
  }
  els.marks.innerHTML = segments
    .map((sg) => {
      const top = (sg.top / total) * H
      const height = Math.max(4, (sg.height / total) * H)
      return `<div class="mark ${sg.kind}" style="top:${top.toFixed(1)}px;height:${height.toFixed(1)}px"></div>`
    })
    .join('')
  drawThumb()
}

function drawThumb() {
  const total = els.main.scrollHeight || 1
  const H = els.ruler.clientHeight
  const visible = els.main.clientHeight
  if (visible >= total) {
    els.thumb.style.display = 'none'
    return
  }
  els.thumb.style.display = ''
  els.thumb.style.top = `${(els.main.scrollTop / total) * H}px`
  els.thumb.style.height = `${Math.max(12, (visible / total) * H)}px`
}

function jumpTo(clientY) {
  const r = els.ruler.getBoundingClientRect()
  const ratio = Math.min(1, Math.max(0, (clientY - r.top) / r.height))
  els.main.scrollTop = ratio * els.main.scrollHeight - els.main.clientHeight / 2
}

els.main.addEventListener('scroll', drawThumb, { passive: true })
els.ruler.addEventListener('pointerdown', (e) => {
  els.ruler.setPointerCapture(e.pointerId)
  jumpTo(e.clientY)
  const move = (ev) => jumpTo(ev.clientY)
  const up = () => {
    els.ruler.removeEventListener('pointermove', move)
    els.ruler.removeEventListener('pointerup', up)
  }
  els.ruler.addEventListener('pointermove', move)
  els.ruler.addEventListener('pointerup', up)
})
let rulerFrame = 0
new ResizeObserver(() => {
  cancelAnimationFrame(rulerFrame)
  rulerFrame = requestAnimationFrame(drawRuler)
}).observe(els.main)

els.head.addEventListener('click', (e) => {
  const b = e.target.closest('[data-layout],[data-copy]')
  if (!b) return
  if (b.dataset.layout) {
    prefs.layout = b.dataset.layout
    savePrefs()
    render()
  } else if (b.dataset.copy) copy(b.dataset.copy)
})
els.head.addEventListener('change', (e) => {
  const opt = e.target.dataset.opt
  if (!opt) return
  prefs[opt] = e.target.checked
  savePrefs()
  render()
})

function load(doc) {
  try {
    const text = doc?.content?.kind === 'text' ? doc.content.text : ''
    snapshot = JSON.parse(text)
    if (!snapshot || snapshot.v !== 1) throw new Error('Unknown snapshot format')
    document.title = snapshot.path
    render()
  } catch (e) {
    els.main.innerHTML = `<p class="diff-empty">Could not read this diff snapshot: ${esc(e.message)}</p>`
  }
}

async function applyTypography() {
  try {
    const t = await orca.host.call('editor.readTypography', {})
    const root = document.documentElement.style
    if (t.cssFontFamily) root.setProperty('--diff-font', t.cssFontFamily)
    if (t.fontSize) root.setProperty('--diff-size', `${t.fontSize}px`)
    if (t.lineHeight) root.setProperty('--diff-line', t.lineHeight > 4 ? `${t.lineHeight}px` : String(t.lineHeight))
  } catch {}
}

async function start() {
  applyTypography()
  try {
    orca.on('editor.typography.changed', applyTypography)
  } catch {}
  const doc = await orca.document.get()
  load(doc)
  orca.document.onDidChange((d) => load(d))
}

if (orca?.document) start()
