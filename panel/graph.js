// Lane layout for a commit list in topological/date order (newest first).
//
// Lanes never shift sideways: a commit takes the lane that was waiting for it (or the first free
// one), its first parent continues straight down that lane, and other parents get their own lane
// (or join one already waiting for them). Every row therefore draws independently from its
// `incoming` (top edge → middle) and `outgoing` (middle → bottom edge) segments, which keeps the
// renderer simple and lets it draw only the rows on screen.

export const LANE_COLORS = 10

/**
 * @param {{h: string, p: string[]}[]} commits
 * @param {{ complete?: boolean, colorHint?: (c: object) => number | undefined }} options
 *   complete: the list reaches the root, so parents that are not in it (shallow or grafted
 *   history) end instead of running off the bottom. colorHint: a stable color for a lane that
 *   starts at this commit (e.g. from its branch name). pinned: commits (HEAD's first-parent
 *   chain) kept on lane 0, so the checked-out line is the straight leftmost one. isDim: commits
 *   drawn faint (e.g. on remote branches only); lines leaving them are marked `dim`.
 */
export function layoutGraph(commits, { complete = false, colorHint, pinned, isDim } = {}) {
  const byHash = new Map(commits.map((c) => [c.h, c]))
  const known = byHash
  /** @type {({sha: string, color: number} | null)[]} */
  const lanes = []
  let nextColor = 0
  let maxWidth = 1
  const rows = []

  const reserved = pinned && pinned.size ? 1 : 0
  const firstFree = (from = 0) => {
    for (let i = Math.max(from, reserved); i < lanes.length; i++) if (!lanes[i]) return i
    return Math.max(lanes.length, reserved)
  }
  let pinnedColor = null
  // Color 0 belongs to the pinned line; other lanes cycle through the rest.
  const next = () => {
    let n = nextColor++ % LANE_COLORS
    if (reserved && n === 0) n = nextColor++ % LANE_COLORS
    return n
  }

  for (const c of commits) {
    const dim = Boolean(isDim?.(c))
    const incoming = []
    let col = -1
    let color = 0
    if (reserved && pinned.has(c.h)) {
      col = 0
      if (lanes[0] && lanes[0].sha === c.h) color = lanes[0].color
      else {
        const waiting = lanes.find((lane) => lane && lane.sha === c.h)
        color = pinnedColor ?? colorHint?.(c) ?? waiting?.color ?? next()
      }
      pinnedColor = color
    }
    if (col < 0) lanes.forEach((lane, i) => {
      if (!lane) return
      if (lane.sha === c.h) {
        if (col < 0) {
          col = i
          color = lane.color
        }
      }
    })
    if (col < 0) {
      col = firstFree()
      // A branch tip keeps the same color across refreshes when the caller names one for it.
      const hint = colorHint?.(c)
      color = hint ?? next()
    }
    lanes.forEach((lane, i) => {
      if (!lane) return
      if (lane.sha === c.h) {
        incoming.push({ from: i, to: col, color: lane.color, dim: lane.dim })
        lanes[i] = null
      } else {
        incoming.push({ from: i, to: i, color: lane.color, dim: lane.dim })
      }
    })

    const started = new Map() // lane → color, for lanes this commit starts
    const parents = c.p.filter((p) => !complete || known.has(p))
    parents.forEach((p, k) => {
      if (k === 0) {
        while (lanes.length <= col) lanes.push(null)
        lanes[col] = { sha: p, color, dim }
        started.set(col, color)
        return
      }
      const waiting = lanes.findIndex((lane) => lane && lane.sha === p)
      if (waiting >= 0 && !started.has(waiting)) {
        started.set(waiting, lanes[waiting].color)
        return
      }
      const lane = firstFree(col + 1)
      const pc = byHash.get(p)
      const laneColor = (pc && colorHint?.(pc)) ?? next()
      while (lanes.length <= lane) lanes.push(null)
      lanes[lane] = { sha: p, color: laneColor, dim }
      started.set(lane, laneColor)
    })

    const outgoing = []
    lanes.forEach((lane, i) => {
      if (!lane) return
      // A line leaving this commit is as faint as the commit, even into a lane that isn't.
      if (started.has(i)) outgoing.push({ from: col, to: i, color: lane.color, fromNode: true, dim })
      else outgoing.push({ from: i, to: i, color: lane.color, dim: lane.dim })
    })
    while (lanes.length && !lanes[lanes.length - 1]) lanes.pop()

    const width = Math.max(col + 1, ...incoming.map((s) => s.from + 1), ...outgoing.map((s) => s.to + 1))
    maxWidth = Math.max(maxWidth, width)
    rows.push({ col, color, incoming, outgoing, width, merge: c.p.length > 1, dim })
  }
  return { rows, maxWidth }
}
