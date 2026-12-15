/**
 * Deterministic line-based 3-way merge for Lean 4 source files.
 *
 * Non-overlapping edits (e.g. an agent updating one theorem/import while the user edits another)
 * merge cleanly without conflict markers or data loss. Only when both sides modify the exact same
 * hunk differently are both versions preserved in deterministic order (outside then mine).
 */

interface DiffHunk {
  baseStart: number
  baseEnd: number
  lines: string[]
}

const MAX_EDIT_DISTANCE = 2000

function computeLineHunks(base: readonly string[], target: readonly string[]): DiffHunk[] {
  let prefix = 0
  const minLen = Math.min(base.length, target.length)
  while (prefix < minLen && base[prefix] === target[prefix]) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < minLen - prefix &&
    base[base.length - 1 - suffix] === target[target.length - 1 - suffix]
  ) {
    suffix++
  }

  const a = base.slice(prefix, base.length - suffix)
  const b = target.slice(prefix, target.length - suffix)
  const n = a.length
  const m = b.length

  if (n === 0 && m === 0) {
    return []
  }
  if (n === 0) {
    return [{ baseStart: prefix, baseEnd: prefix, lines: b }]
  }
  if (m === 0) {
    return [{ baseStart: prefix, baseEnd: prefix + n, lines: [] }]
  }

  const limit = Math.min(n + m, MAX_EDIT_DISTANCE)
  const offset = limit
  const v = new Int32Array(2 * limit + 1)
  const trace: Int32Array[] = []
  let foundD = -1

  outer: for (let d = 0; d <= limit; d++) {
    trace.push(v.slice(offset - d, offset + d + 1))
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset]
      } else {
        x = v[k - 1 + offset] + 1
      }
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[k + offset] = x
      if (x >= n && y >= m) {
        foundD = d
        break outer
      }
    }
  }

  if (foundD < 0) {
    return [{ baseStart: prefix, baseEnd: prefix + n, lines: b }]
  }

  type Op = { kind: 'equal'; baseIdx: number } | { kind: 'delete'; baseIdx: number } | { kind: 'insert'; line: string }
  const opsReversed: Op[] = []
  let x = n
  let y = m

  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d]
    const k = x - y
    const prevK =
      k === -d || (k !== d && prevV[k - 1 + d] < prevV[k + 1 + d]) ? k + 1 : k - 1
    const prevX = prevV[prevK + d]
    const prevY = prevX - prevK

    while (x > prevX && y > prevY) {
      x--
      y--
      opsReversed.push({ kind: 'equal', baseIdx: x })
    }

    if (x === prevX) {
      y--
      opsReversed.push({ kind: 'insert', line: b[y] })
    } else {
      x--
      opsReversed.push({ kind: 'delete', baseIdx: x })
    }
  }

  while (x > 0 && y > 0) {
    x--
    y--
    opsReversed.push({ kind: 'equal', baseIdx: x })
  }

  const hunks: DiffHunk[] = []
  let current: DiffHunk | null = null
  let baseCursor = prefix

  for (let i = opsReversed.length - 1; i >= 0; i--) {
    const op = opsReversed[i]
    if (op.kind === 'equal') {
      if (current) {
        hunks.push(current)
        current = null
      }
      baseCursor = prefix + op.baseIdx + 1
    } else if (op.kind === 'delete') {
      if (!current) {
        current = { baseStart: prefix + op.baseIdx, baseEnd: prefix + op.baseIdx + 1, lines: [] }
      } else {
        current.baseEnd = prefix + op.baseIdx + 1
      }
      baseCursor = prefix + op.baseIdx + 1
    } else {
      if (!current) {
        current = { baseStart: baseCursor, baseEnd: baseCursor, lines: [op.line] }
      } else {
        current.lines.push(op.line)
      }
    }
  }

  if (current) {
    hunks.push(current)
  }

  return hunks
}

function hunksOverlap(rStart: number, rEnd: number, h: DiffHunk): boolean {
  const rEmpty = rStart === rEnd
  const hEmpty = h.baseStart === h.baseEnd

  if (rEmpty && hEmpty) {
    return rStart === h.baseStart
  }
  if (rEmpty) {
    return rStart > h.baseStart && rStart < h.baseEnd
  }
  if (hEmpty) {
    return h.baseStart > rStart && h.baseStart < rEnd
  }
  return h.baseStart < rEnd && rStart < h.baseEnd
}

function compareHunkStart(a: DiffHunk, b: DiffHunk): number {
  if (a.baseStart !== b.baseStart) {
    return a.baseStart - b.baseStart
  }
  const aEmpty = a.baseStart === a.baseEnd ? 0 : 1
  const bEmpty = b.baseStart === b.baseEnd ? 0 : 1
  return aEmpty - bEmpty
}

function applyHunksToRegion(
  baseLines: readonly string[],
  regionStart: number,
  regionEnd: number,
  hunks: readonly DiffHunk[]
): string[] {
  const out: string[] = []
  let pos = regionStart
  for (const h of hunks) {
    if (h.baseStart > pos) {
      out.push(...baseLines.slice(pos, h.baseStart))
    }
    out.push(...h.lines)
    pos = h.baseEnd
  }
  if (pos < regionEnd) {
    out.push(...baseLines.slice(pos, regionEnd))
  }
  return out
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function detectEol(base: string, outside: string, mine: string): '\r\n' | '\n' {
  const isPureCrlf = (s: string) => s.includes('\r\n') && !s.replace(/\r\n/g, '').includes('\n')
  const hasNewline = (s: string) => s.includes('\n') || s.includes('\r')
  for (const sample of [base, outside, mine]) {
    if (hasNewline(sample)) {
      return isPureCrlf(sample) ? '\r\n' : '\n'
    }
  }
  return '\n'
}

function normalizeLf(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

export function mergeText(base: string, outside: string, mine: string): string {
  if (mine === base) {
    return outside
  }
  if (outside === base) {
    return mine
  }
  if (outside === mine) {
    return mine
  }

  const normBase = normalizeLf(base)
  const normOutside = normalizeLf(outside)
  const normMine = normalizeLf(mine)

  if (normMine === normBase) {
    return outside
  }
  if (normOutside === normBase) {
    return mine
  }
  if (normOutside === normMine) {
    return outside
  }

  const eol = detectEol(base, outside, mine)
  const baseLines = normBase.split('\n')
  const outsideLines = normOutside.split('\n')
  const mineLines = normMine.split('\n')

  const outsideHunks = computeLineHunks(baseLines, outsideLines)
  const mineHunks = computeLineHunks(baseLines, mineLines)

  const result: string[] = []
  let basePos = 0
  let oi = 0
  let mi = 0

  while (oi < outsideHunks.length || mi < mineHunks.length) {
    const oNext = oi < outsideHunks.length ? outsideHunks[oi] : null
    const mNext = mi < mineHunks.length ? mineHunks[mi] : null

    if (oNext && (!mNext || (compareHunkStart(oNext, mNext) < 0 && !hunksOverlap(oNext.baseStart, oNext.baseEnd, mNext)))) {
      if (oNext.baseStart > basePos) {
        result.push(...baseLines.slice(basePos, oNext.baseStart))
      }
      result.push(...oNext.lines)
      basePos = oNext.baseEnd
      oi++
      continue
    }

    if (mNext && (!oNext || (compareHunkStart(mNext, oNext) < 0 && !hunksOverlap(mNext.baseStart, mNext.baseEnd, oNext)))) {
      if (mNext.baseStart > basePos) {
        result.push(...baseLines.slice(basePos, mNext.baseStart))
      }
      result.push(...mNext.lines)
      basePos = mNext.baseEnd
      mi++
      continue
    }

    // Both sides have overlapping hunks: expand the conflict region to include any chained overlaps.
    const first = oNext && mNext ? (compareHunkStart(oNext, mNext) <= 0 ? oNext : mNext) : (oNext ?? mNext)!
    let regionStart = first.baseStart
    let regionEnd = first.baseEnd
    const clusterOutside: DiffHunk[] = []
    const clusterMine: DiffHunk[] = []

    let expanded = true
    while (expanded) {
      expanded = false
      while (oi < outsideHunks.length && hunksOverlap(regionStart, regionEnd, outsideHunks[oi])) {
        const h = outsideHunks[oi++]
        clusterOutside.push(h)
        regionStart = Math.min(regionStart, h.baseStart)
        regionEnd = Math.max(regionEnd, h.baseEnd)
        expanded = true
      }
      while (mi < mineHunks.length && hunksOverlap(regionStart, regionEnd, mineHunks[mi])) {
        const h = mineHunks[mi++]
        clusterMine.push(h)
        regionStart = Math.min(regionStart, h.baseStart)
        regionEnd = Math.max(regionEnd, h.baseEnd)
        expanded = true
      }
    }

    if (regionStart > basePos) {
      result.push(...baseLines.slice(basePos, regionStart))
    }

    const baseSlice = baseLines.slice(regionStart, regionEnd)
    const outsideSlice = applyHunksToRegion(baseLines, regionStart, regionEnd, clusterOutside)
    const mineSlice = applyHunksToRegion(baseLines, regionStart, regionEnd, clusterMine)

    if (arraysEqual(outsideSlice, mineSlice)) {
      result.push(...outsideSlice)
    } else if (outsideSlice.length === baseSlice.length && mineSlice.length === baseSlice.length) {
      for (let i = 0; i < baseSlice.length; i++) {
        if (outsideSlice[i] === mineSlice[i]) {
          result.push(outsideSlice[i])
        } else if (outsideSlice[i] === baseSlice[i]) {
          result.push(mineSlice[i])
        } else if (mineSlice[i] === baseSlice[i]) {
          result.push(outsideSlice[i])
        } else {
          result.push(outsideSlice[i], mineSlice[i])
        }
      }
    } else {
      let cp = 0
      const minLen = Math.min(outsideSlice.length, mineSlice.length)
      while (cp < minLen && outsideSlice[cp] === mineSlice[cp]) {
        cp++
      }
      let cs = 0
      while (
        cs < minLen - cp &&
        outsideSlice[outsideSlice.length - 1 - cs] === mineSlice[mineSlice.length - 1 - cs]
      ) {
        cs++
      }
      result.push(...outsideSlice.slice(0, cp))
      result.push(...outsideSlice.slice(cp, outsideSlice.length - cs))
      result.push(...mineSlice.slice(cp, mineSlice.length - cs))
      if (cs > 0) {
        result.push(...outsideSlice.slice(outsideSlice.length - cs))
      }
    }

    basePos = regionEnd
  }

  if (basePos < baseLines.length) {
    result.push(...baseLines.slice(basePos))
  }

  return result.join(eol)
}

/** Connects the editor to Orca's document sync session with 3-way merge. */
export function start() {
  const document = orca.document
  if (!document) {
    throw new Error('this file runs as a custom editor')
  }
  return document.session<string>({ merge: mergeText })
}
