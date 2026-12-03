// Character-level highlights inside changed lines, and pairing of removed/added lines, so a diff
// shows exactly which characters changed (like Orca's own diff), not just which lines.

const MAX_LINE = 3000 // longer lines: no character diff (too slow, too noisy)
const MAX_D = 400 // Myers edit-distance budget per line pair

/**
 * Myers O(ND) diff of two strings. Returns [op, text] runs with op in '=', '-', '+', or null when
 * the lines differ too much to be worth it.
 */
export function diffChars(a, b) {
  if (a === b) return [['=', a]]
  if (a.length > MAX_LINE || b.length > MAX_LINE) return null
  // Common prefix and suffix first: cheap, and keeps the Myers part small.
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const A = a.slice(pre, a.length - suf)
  const B = b.slice(pre, b.length - suf)
  const mid = myers(A, B)
  if (!mid) return null
  const out = []
  const push = (op, text) => {
    if (!text) return
    const last = out[out.length - 1]
    if (last && last[0] === op) last[1] += text
    else out.push([op, text])
  }
  push('=', a.slice(0, pre))
  for (const [op, t] of mid) push(op, t)
  push('=', a.slice(a.length - suf))
  return out
}

function myers(a, b) {
  const n = a.length
  const m = b.length
  if (!n) return m ? [['+', b]] : []
  if (!m) return [['-', a]]
  const max = Math.min(n + m, MAX_D)
  const off = max + 1
  let v = new Int32Array(2 * max + 3).fill(-1)
  v[off + 1] = 0
  const trace = []
  let found = false
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) {
        found = true
        break
      }
    }
  }
  if (!found) return null
  trace.push(v.slice())
  // Walk back through the saved frontiers.
  const ops = []
  let x = n
  let y = m
  for (let d = trace.length - 2; d >= 0; d--) {
    const vd = trace[d]
    const k = x - y
    const prevK = k === -d || (k !== d && vd[off + k - 1] < vd[off + k + 1]) ? k + 1 : k - 1
    const prevX = vd[off + prevK]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      ops.push(['=', a[--x]])
      y--
    }
    if (d === 0) break
    if (x === prevX) ops.push(['+', b[--y]])
    else ops.push(['-', a[--x]])
  }
  while (x > 0 && y > 0) {
    ops.push(['=', a[--x]])
    y--
  }
  ops.reverse()
  const merged = []
  for (const [op, ch] of ops) {
    const last = merged[merged.length - 1]
    if (last && last[0] === op) last[1] += ch
    else merged.push([op, ch])
  }
  return merged
}

/**
 * Tidies a character diff for reading: an unchanged run caught between two changes that is a
 * single character or only spaces joins the change, so highlights don't flicker letter by letter.
 */
export function cleanup(runs) {
  const out = runs.map((r) => [...r])
  let changed = true
  while (changed) {
    changed = false
    for (let i = 1; i < out.length - 1; i++) {
      const [op, text] = out[i]
      if (op !== '=') continue
      const before = out.slice(0, i).some((r) => r[0] !== '=')
      const after = out.slice(i + 1).some((r) => r[0] !== '=')
      const prevChange = out[i - 1][0] !== '='
      const nextChange = out[i + 1][0] !== '='
      if (before && after && prevChange && nextChange && (text.length <= 1 || /^\s+$/.test(text))) {
        // Becomes a removal of `text` and an insertion of `text`.
        out.splice(i, 1, ['-', text], ['+', text])
        changed = true
        break
      }
    }
    // Merge neighbours of the same kind (keeping removals before insertions within a change).
    const merged = []
    let del = ''
    let ins = ''
    const flush = () => {
      if (del) merged.push(['-', del])
      if (ins) merged.push(['+', ins])
      del = ''
      ins = ''
    }
    for (const [op, text] of out) {
      if (op === '-') del += text
      else if (op === '+') ins += text
      else {
        flush()
        const last = merged[merged.length - 1]
        if (last && last[0] === '=') last[1] += text
        else merged.push(['=', text])
      }
    }
    flush()
    out.length = 0
    out.push(...merged)
  }
  return out
}

/** HTML for both sides of a changed line pair, with changed characters in <mark>. */
export function highlightPair(oldText, newText, esc) {
  const raw = diffChars(oldText, newText)
  if (!raw) return null
  const runs = cleanup(raw)
  const same = runs.filter((r) => r[0] === '=').reduce((n, r) => n + r[1].length, 0)
  // Lines that share almost nothing read better as plain removed/added lines.
  if (same < Math.max(oldText.length, newText.length) * 0.25) return null
  let left = ''
  let right = ''
  for (const [op, text] of runs) {
    if (op === '=') {
      left += esc(text)
      right += esc(text)
    } else if (op === '-') left += `<mark>${esc(text)}</mark>`
    else right += `<mark>${esc(text)}</mark>`
  }
  return [left, right]
}

/** How alike two lines are, 0..1 (Dice coefficient on character bigrams; cheap). */
export function similarity(a, b) {
  const x = a.trim()
  const y = b.trim()
  if (x === y) return 1
  if (x.length < 2 || y.length < 2) return 0
  const grams = new Map()
  for (let i = 0; i < x.length - 1; i++) {
    const g = x.slice(i, i + 2)
    grams.set(g, (grams.get(g) || 0) + 1)
  }
  let hits = 0
  for (let i = 0; i < y.length - 1; i++) {
    const g = y.slice(i, i + 2)
    const c = grams.get(g)
    if (c) {
      hits++
      grams.set(g, c - 1)
    }
  }
  return (2 * hits) / (x.length - 1 + y.length - 1)
}

/**
 * Lines a change block removed and added, aligned in order: each removed line is paired with the
 * added line it most resembles (or none), without crossing pairs. Returns [{del, add}] rows where
 * either side can be null.
 */
export function alignBlock(del, add, threshold = 0.45) {
  const n = del.length
  const m = add.length
  if (!n || !m || n * m > 4000) {
    // Too big to align: pair in order, which is what most changes are anyway.
    const rows = []
    for (let i = 0; i < Math.max(n, m); i++) rows.push({ del: del[i] ?? null, add: add[i] ?? null })
    return rows
  }
  const sim = del.map((d) => add.map((a) => similarity(d.text, a.text)))
  // dp[i][j]: best total similarity aligning del[i..] with add[j..].
  const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const pair = sim[i][j] >= threshold ? sim[i][j] + dp[i + 1][j + 1] : -1
      dp[i][j] = Math.max(pair, dp[i + 1][j], dp[i][j + 1])
    }
  }
  const rows = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && sim[i][j] >= threshold && dp[i][j] === sim[i][j] + dp[i + 1][j + 1]) {
      rows.push({ del: del[i++], add: add[j++] })
    } else if (i < n && (j >= m || dp[i][j] === dp[i + 1][j])) {
      rows.push({ del: del[i++], add: null })
    } else {
      rows.push({ del: null, add: add[j++] })
    }
  }
  // In split view, unpaired removals and additions that sit next to each other share rows.
  const packed = []
  for (const r of rows) {
    const last = packed[packed.length - 1]
    if (last && !last.paired && r.add && !r.del && last.del && !last.add) {
      last.add = r.add
      last.loose = true
      continue
    }
    packed.push({ ...r, paired: Boolean(r.del && r.add) })
  }
  return packed
}
