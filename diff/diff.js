// Read-only diff viewer for `.gitgraphdiff` snapshots written by the worker.
const orca = window.orca
const $ = (id) => document.getElementById(id)
const els = { head: $('head'), main: $('main'), toast: $('toast'), clip: $('clip') }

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

/** Highlights what changed inside a replaced line: the part between the common prefix and suffix. */
function intraline(oldText, newText) {
  let p = 0
  const max = Math.min(oldText.length, newText.length)
  while (p < max && oldText[p] === newText[p]) p++
  let s = 0
  while (s < max - p && oldText[oldText.length - 1 - s] === newText[newText.length - 1 - s]) s++
  // Lines that share almost nothing read better without a highlight.
  if (p + s < Math.min(oldText.length, newText.length) * 0.3) return null
  const mark = (t) =>
    `${esc(t.slice(0, p))}<mark>${esc(t.slice(p, t.length - s))}</mark>${esc(t.slice(t.length - s))}`
  return [mark(oldText), mark(newText)]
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
      const pairs = bl.del.length === bl.add.length ? bl.del.map((d, k) => intraline(d.text, bl.add[k].text)) : []
      bl.del.forEach((l, k) => {
        rows.push(`<tr class="del">${td('ln', num(l.a))}${td('ln', '')}${td('sign', '−')}${td('code', pairs[k] ? pairs[k][0] : esc(l.text))}</tr>`)
      })
      bl.add.forEach((l, k) => {
        rows.push(`<tr class="add">${td('ln', '')}${td('ln', num(l.b))}${td('sign', '+')}${td('code', pairs[k] ? pairs[k][1] : esc(l.text))}</tr>`)
      })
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
      const n = Math.max(bl.del.length, bl.add.length)
      for (let k = 0; k < n; k++) {
        const d = bl.del[k]
        const ad = bl.add[k]
        const pair = d && ad ? intraline(d.text, ad.text) : null
        rows.push(
          `<tr>${side(d, 'del', d ? (pair ? pair[0] : esc(d.text)) : '')}${side(ad, 'add', ad ? (pair ? pair[1] : esc(ad.text)) : '')}</tr>`
        )
      }
    }
  }
  return `<table class="diff split${prefs.wrap ? ' wrap' : ''}"><colgroup><col class="c-ln"><col class="c-half"><col class="c-ln"><col class="c-half"></colgroup><tbody>${rows.join('')}</tbody></table>`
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
    <div class="sub">
      <a class="sha" data-copy="${esc(s.sha)}" title="Copy commit SHA">${esc(s.sha.slice(0, 8))}</a>
      <span class="subject" title="${esc(s.subject)}">${esc(s.subject)}</span>
      <span class="who">${esc(s.author)} · ${relTime(s.at)}${s.parent ? ` · vs ${esc(s.parent.slice(0, 7))}${s.merge ? ' (first parent)' : ''}` : ' · root commit'}</span>
    </div>
    <div class="bar">
      <div class="seg">
        <button data-layout="unified" class="${prefs.layout === 'unified' ? 'on' : ''}">Unified</button>
        <button data-layout="split" class="${prefs.layout === 'split' ? 'on' : ''}">Split</button>
      </div>
      <label class="chk${s.patchFull ? '' : ' disabled'}" title="${s.patchFull ? 'Show the whole file around the changes' : 'File too large for full view'}"><input type="checkbox" data-opt="full" ${useFull ? 'checked' : ''} ${s.patchFull ? '' : 'disabled'}/> Full file</label>
      <label class="chk"><input type="checkbox" data-opt="wrap" ${prefs.wrap ? 'checked' : ''}/> Wrap</label>
      <button class="link" data-copy="${esc(s.path)}">Copy path</button>
    </div>`

  if (!file) {
    els.main.innerHTML = `<p class="diff-empty">No changes to this file in this commit${s.merge ? ' against its first parent' : ''}.</p>`
    return
  }
  if (file.binary) {
    els.main.innerHTML = `<p class="diff-empty">Binary file — no text diff.</p>`
    return
  }
  if (!file.hunks.length) {
    els.main.innerHTML = `<p class="diff-empty">${esc(file.header.filter((h) => /^(rename|similarity|new file|deleted file|old mode|new mode)/.test(h)).join('\n') || 'No content changes.')}</p>`
    return
  }
  const body = prefs.layout === 'split' ? renderSplit(file.hunks) : renderUnified(file.hunks)
  els.main.innerHTML = `${s.truncated ? '<p class="diff-note">This diff is very large; only the first part is shown.</p>' : ''}${body}`
}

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
