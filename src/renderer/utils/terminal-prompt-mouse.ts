/**
 * Pure buffer-analysis helpers enabling native-feeling mouse cursor placement
 * and drag-selection deletion directly inside terminal CLI prompts
 * (Antigravity `agy`, Claude Code `claude`, zsh/bash/fish) in xterm.js.
 *
 * Design invariants:
 *  - Only uses ArrowLeft / ArrowRight (CSI or DECCKM SS3) and DEL (`\x7f`).
 *    Never emits ArrowUp/ArrowDown so clicking can never accidentally trigger
 *    shell/prompt history recall.
 *  - Inactive in alternate-screen buffers (vim, less, htop) and whenever the
 *    CLI enables terminal mouse tracking (`mouseTrackingMode !== 'none'`).
 *  - Restricts movement & deletion strictly to the active prompt region around
 *    the cursor, leaving normal text selection & copy in scrollback output intact.
 */

const CSI_ARROW_LEFT = '\x1b[D'
const CSI_ARROW_RIGHT = '\x1b[C'
const SS3_ARROW_LEFT = '\x1bOD'
const SS3_ARROW_RIGHT = '\x1bOC'
const DEL = '\x7f'
const MAX_PROMPT_SPAN_ROWS = 10
const MAX_STEPS = 4000

const BOX_VERTICAL_CHARS = new Set(['│', '┃', '▎', '▏', '║', '▕'])
const PROMPT_GLYPHS = new Set(['>', '❯', '›', '»', '$', '%', '#'])
const SEPARATOR_CHARS = new Set([
  '─', '━', '═', '┄', '┈', '┅', '┉',
  '╭', '╮', '╰', '╯', '┌', '┐', '└', '┘',
  '├', '┤', '┬', '┴', '┼', '╠', '╣', '╔', '╗', '╚', '╝',
  '-', '='
])

export interface PromptBufferCellLike {
  getChars(): string
  getWidth(): number
}

export interface PromptBufferLineLike {
  readonly isWrapped?: boolean
  readonly length: number
  getCell(x: number): PromptBufferCellLike | undefined
}

export interface PromptBufferLike {
  readonly type?: 'normal' | 'alternate'
  readonly baseY: number
  readonly viewportY: number
  readonly cursorY: number
  readonly cursorX: number
  readonly length: number
  getLine(y: number): PromptBufferLineLike | undefined
}

export interface EditableLineBounds {
  /** First column of editable text (after optional box border & prompt glyph). */
  startCol: number
  /** Column immediately after the last non-space editable character (wide-char aware). */
  endCol: number
  /** Inner left column after optional left box border. */
  innerStart: number
  /** Inner right column before optional right box border. */
  innerEnd: number
  hasPromptPrefix: boolean
  hasBoxBorders: boolean
  isSeparatorLine: boolean
  isEmpty: boolean
}

export interface PromptRegion {
  topRow: number
  bottomRow: number
  cursorRow: number
  cursorCol: number
}

export interface CellPos {
  row: number
  col: number
}

export interface SelectionRange {
  start: { x: number; y: number }
  end: { x: number; y: number }
}

function getLineChars(line: PromptBufferLineLike, cols: number): { chars: string[]; widths: number[] } {
  const len = Math.min(cols, line.length)
  const chars = new Array<string>(len)
  const widths = new Array<number>(len)
  for (let c = 0; c < len; c++) {
    const cell = line.getCell(c)
    chars[c] = cell?.getChars() ?? ''
    widths[c] = cell?.getWidth() ?? 1
  }
  return { chars, widths }
}

function isBlankCell(ch: string): boolean {
  return ch === '' || ch === ' ' || ch === '\u00a0'
}

/**
 * Inspect a single buffer line to find its editable text range, box borders,
 * prompt prefix (`> `, `❯ `, `$ `, etc.), and whether it is a horizontal divider.
 */
export function getEditableLineBounds(line: PromptBufferLineLike, cols: number): EditableLineBounds {
  const { chars, widths } = getLineChars(line, cols)
  const len = chars.length

  // Find first and last non-blank cells
  let firstNonBlank = -1
  let lastNonBlank = -1
  let nonBlankCount = 0
  let separatorCount = 0
  for (let c = 0; c < len; c++) {
    const ch = chars[c]
    if (!isBlankCell(ch)) {
      if (firstNonBlank === -1) firstNonBlank = c
      lastNonBlank = c
      nonBlankCount++
      if (SEPARATOR_CHARS.has(ch)) separatorCount++
    }
  }

  if (firstNonBlank === -1) {
    return {
      startCol: 0,
      endCol: 0,
      innerStart: 0,
      innerEnd: len,
      hasPromptPrefix: false,
      hasBoxBorders: false,
      isSeparatorLine: false,
      isEmpty: true
    }
  }

  const isSeparatorLine = nonBlankCount >= 4 && separatorCount / nonBlankCount >= 0.75
  if (isSeparatorLine) {
    return {
      startCol: 0,
      endCol: 0,
      innerStart: 0,
      innerEnd: len,
      hasPromptPrefix: false,
      hasBoxBorders: false,
      isSeparatorLine: true,
      isEmpty: false
    }
  }

  let innerStart = 0
  let innerEnd = len
  let hasLeftBorder = false
  let hasRightBorder = false

  if (firstNonBlank <= 2 && BOX_VERTICAL_CHARS.has(chars[firstNonBlank])) {
    hasLeftBorder = true
    innerStart = firstNonBlank + 1
  }
  if (lastNonBlank >= len - 3 && lastNonBlank > firstNonBlank && BOX_VERTICAL_CHARS.has(chars[lastNonBlank])) {
    hasRightBorder = true
    innerEnd = lastNonBlank
  }

  // Find first & last non-blank inside [innerStart, innerEnd)
  let contentFirst = -1
  let contentLast = -1
  for (let c = innerStart; c < innerEnd; c++) {
    if (!isBlankCell(chars[c])) {
      if (contentFirst === -1) contentFirst = c
      contentLast = c
    }
  }

  if (contentFirst === -1) {
    return {
      startCol: innerStart,
      endCol: innerStart,
      innerStart,
      innerEnd,
      hasPromptPrefix: false,
      hasBoxBorders: hasLeftBorder || hasRightBorder,
      isSeparatorLine: false,
      isEmpty: true
    }
  }

  let startCol = innerStart
  let hasPromptPrefix = false

  // Detect leading prompt glyph (e.g. `> `, `❯ `, `$ `, `% `, `# `) near innerStart
  if (contentFirst - innerStart <= 2 && PROMPT_GLYPHS.has(chars[contentFirst])) {
    const afterGlyph = contentFirst + 1
    if (afterGlyph >= innerEnd || isBlankCell(chars[afterGlyph])) {
      hasPromptPrefix = true
      // Skip the glyph and at most one separating space
      startCol = Math.min(innerEnd, afterGlyph + (afterGlyph < innerEnd && isBlankCell(chars[afterGlyph]) ? 1 : 0))
    }
  } else if (hasLeftBorder) {
    // Indented continuation inside a bordered box: skip single padding space after border
    startCol = innerStart < innerEnd && isBlankCell(chars[innerStart]) ? innerStart + 1 : innerStart
  }

  // Account for wide trailing character (width 2 occupies contentLast and contentLast + 1)
  const trailingWidth = Math.max(1, widths[contentLast] ?? 1)
  const endCol = Math.min(innerEnd, Math.max(startCol, contentLast + trailingWidth))

  return {
    startCol,
    endCol,
    innerStart,
    innerEnd,
    hasPromptPrefix,
    hasBoxBorders: hasLeftBorder || hasRightBorder,
    isSeparatorLine: false,
    isEmpty: contentFirst === -1 || (hasPromptPrefix && contentLast <= contentFirst)
  }
}

function isSeparatorAt(buffer: PromptBufferLike, row: number, cols: number): boolean {
  if (row < 0 || row >= buffer.length) return false
  const line = buffer.getLine(row)
  return !!line && getEditableLineBounds(line, cols).isSeparatorLine
}

/**
 * Locate the contiguous row range `[topRow, bottomRow]` belonging to the active
 * prompt around the cursor.
 *
 * Strictly prevents wandering into scrollback output above normal shell prompts:
 * upward expansion over non-wrapped lines only happens when lines share box borders
 * OR are explicitly enclosed by a TUI prompt box (separator directly above a prompt
 * prefix line and separator below).
 */
export function detectPromptRegion(
  buffer: PromptBufferLike,
  cols: number,
  maxSpan = MAX_PROMPT_SPAN_ROWS
): PromptRegion | null {
  if (buffer.type === 'alternate') return null

  const cursorRow = buffer.baseY + buffer.cursorY
  const cursorCol = buffer.cursorX
  if (cursorRow < 0 || cursorRow >= buffer.length) return null

  const cursorLine = buffer.getLine(cursorRow)
  if (!cursorLine) return null
  const cursorBounds = getEditableLineBounds(cursorLine, cols)
  if (cursorBounds.isSeparatorLine) return null

  // Walk upward to find the start of the active prompt
  let topRow = cursorRow
  let inEnclosedPromptBox = cursorBounds.hasBoxBorders || (
    cursorBounds.hasPromptPrefix && isSeparatorAt(buffer, cursorRow - 1, cols)
  )

  if (!cursorBounds.hasPromptPrefix) {
    const minRow = Math.max(0, cursorRow - maxSpan)
    // Pass 1: follow definite wrapped or box-bordered continuations
    let r = cursorRow
    let prevLine = cursorLine
    let prevBounds = cursorBounds
    while (r > minRow) {
      const aboveLine = buffer.getLine(r - 1)
      if (!aboveLine) break
      const aboveBounds = getEditableLineBounds(aboveLine, cols)
      if (aboveBounds.isSeparatorLine) break

      if (prevLine.isWrapped) {
        r -= 1
        topRow = r
        prevLine = aboveLine
        prevBounds = aboveBounds
        if (aboveBounds.hasPromptPrefix) {
          if (isSeparatorAt(buffer, r - 1, cols)) inEnclosedPromptBox = true
          break
        }
        continue
      }

      if (aboveBounds.hasBoxBorders && prevBounds.hasBoxBorders && !aboveBounds.isEmpty) {
        r -= 1
        topRow = r
        prevLine = aboveLine
        prevBounds = aboveBounds
        inEnclosedPromptBox = true
        if (aboveBounds.hasPromptPrefix) break
        continue
      }

      break
    }

    // Pass 2: if still at cursorRow and not wrapped/bordered, check for an unbordered
    // horizontal-divider TUI prompt box (e.g. `────` / `> line1` / `line2` / `────`).
    // Requires BOTH a top separator right above a prompt-prefix line AND a bottom separator
    // within a few lines below the cursor — so standard shell scrollback can never match.
    if (topRow === cursorRow && !cursorBounds.isEmpty) {
      let hasBottomSep = false
      for (let below = cursorRow + 1; below <= Math.min(buffer.length - 1, cursorRow + 4); below++) {
        if (isSeparatorAt(buffer, below, cols)) {
          hasBottomSep = true
          break
        }
      }
      if (hasBottomSep) {
        for (let up = cursorRow - 1; up >= minRow; up--) {
          const line = buffer.getLine(up)
          if (!line) break
          const bounds = getEditableLineBounds(line, cols)
          if (bounds.isSeparatorLine || bounds.isEmpty) break
          if (bounds.hasPromptPrefix && isSeparatorAt(buffer, up - 1, cols)) {
            topRow = up
            inEnclosedPromptBox = true
            break
          }
        }
      }
    }
  }

  // Walk downward to include wrapped / continuation lines below cursor
  let bottomRow = cursorRow
  const maxRow = Math.min(buffer.length - 1, cursorRow + maxSpan)
  for (let r = cursorRow + 1; r <= maxRow; r++) {
    const line = buffer.getLine(r)
    if (!line) break
    const bounds = getEditableLineBounds(line, cols)
    if (bounds.isSeparatorLine || bounds.hasPromptPrefix) break
    if (line.isWrapped) {
      bottomRow = r
      continue
    }
    if (bounds.isEmpty) break
    if (inEnclosedPromptBox) {
      if (bounds.hasBoxBorders) {
        bottomRow = r
        continue
      }
      let hasSeparatorBelow = false
      for (let look = r + 1; look <= Math.min(buffer.length - 1, r + 4); look++) {
        if (isSeparatorAt(buffer, look, cols)) {
          hasSeparatorBelow = true
          break
        }
      }
      if (hasSeparatorBelow) {
        bottomRow = r
        continue
      }
    }
    break
  }

  return { topRow, bottomRow, cursorRow, cursorCol }
}

/**
 * Count logical character cells (width > 0) in `[startCol, endCol)` on a single line.
 */
function countLogicalCharsOnLine(line: PromptBufferLineLike, startCol: number, endCol: number): number {
  const from = Math.max(0, startCol)
  const to = Math.min(line.length, endCol)
  let count = 0
  for (let c = from; c < to; c++) {
    const cell = line.getCell(c)
    const width = cell?.getWidth() ?? 1
    if (width > 0) count++
  }
  return count
}

function comparePos(a: CellPos, b: CellPos): number {
  if (a.row !== b.row) return a.row - b.row
  return a.col - b.col
}

/**
 * Compute signed logical character step delta from `from` to `to` across one or
 * more lines in the active prompt region. Positive = move right, negative = move left.
 */
export function computeCharDelta(
  buffer: PromptBufferLike,
  cols: number,
  from: CellPos,
  to: CellPos,
  firstRowMinCol?: number
): number {
  const cmp = comparePos(from, to)
  if (cmp === 0) return 0

  const sign = cmp < 0 ? 1 : -1
  const start = cmp < 0 ? from : to
  const end = cmp < 0 ? to : from

  if (start.row === end.row) {
    const line = buffer.getLine(start.row)
    if (!line) return 0
    return sign * countLogicalCharsOnLine(line, start.col, end.col)
  }

  let steps = 0
  for (let r = start.row; r <= end.row; r++) {
    const line = buffer.getLine(r)
    if (!line) continue
    const bounds = getEditableLineBounds(line, cols)
    const nextLine = r < end.row ? buffer.getLine(r + 1) : undefined
    const rowMinCol = r === start.row && firstRowMinCol !== undefined
      ? Math.min(bounds.startCol, firstRowMinCol)
      : bounds.startCol
    const rowStart = r === start.row ? start.col : rowMinCol
    // On an xterm soft-wrapped row, trailing spaces before the wrap margin are real characters
    // in the prompt buffer (getChars() === ' '), whereas unwritten cells have getChars() === ''.
    let wrappedRowEnd = bounds.endCol
    if (r < end.row && nextLine?.isWrapped) {
      for (let c = bounds.innerEnd - 1; c >= bounds.endCol; c--) {
        const ch = line.getCell(c)?.getChars() ?? ''
        if (ch !== '') {
          wrappedRowEnd = c + 1
          break
        }
      }
    }
    const rowEnd = r === end.row
      ? end.col
      : nextLine?.isWrapped
        ? wrappedRowEnd
        : bounds.endCol

    if (rowEnd > rowStart) {
      steps += countLogicalCharsOnLine(line, rowStart, rowEnd)
    }

    // Crossing from row r to row r + 1:
    //  - If xterm soft-wrapped (`nextLine.isWrapped`), 0 extra steps (already counted to innerEnd).
    //  - If TUI broke the line before innerEnd (`bounds.endCol < bounds.innerEnd`), count 1 step
    //    for the word-wrap space or explicit newline separating the two lines.
    if (r < end.row && nextLine && !nextLine.isWrapped && bounds.endCol < bounds.innerEnd) {
      steps += 1
    }
  }

  return sign * steps
}

export function arrowSequenceForDelta(delta: number, applicationCursorKeys = false): string {
  const clamped = Math.max(-MAX_STEPS, Math.min(MAX_STEPS, delta))
  const left = applicationCursorKeys ? SS3_ARROW_LEFT : CSI_ARROW_LEFT
  const right = applicationCursorKeys ? SS3_ARROW_RIGHT : CSI_ARROW_RIGHT
  if (clamped > 0) return right.repeat(clamped)
  if (clamped < 0) return left.repeat(-clamped)
  return ''
}

/**
 * Clamp a column position onto a line's editable region.
 * On the cursor's own row, never push left of `cursorCol` if the cursor
 * is sitting before our heuristic `startCol` (e.g. custom shell prompt).
 */
function clampColToLine(
  bounds: EditableLineBounds,
  col: number,
  cursorColOnRow?: number
): number {
  const minCol = cursorColOnRow !== undefined
    ? Math.min(bounds.startCol, cursorColOnRow)
    : bounds.startCol
  const maxCol = cursorColOnRow !== undefined
    ? Math.max(bounds.endCol, cursorColOnRow)
    : bounds.endCol
  return Math.max(minCol, Math.min(maxCol, col))
}

/**
 * Compute the ArrowLeft/ArrowRight escape sequence to move the prompt cursor to
 * the clicked absolute cell `(clickRow, clickCol)`. Returns null when the click
 * is outside the active prompt region or requires no movement.
 */
export function computePromptClickSequence(
  buffer: PromptBufferLike,
  cols: number,
  clickRow: number,
  clickCol: number,
  applicationCursorKeys = false
): string | null {
  const region = detectPromptRegion(buffer, cols)
  if (!region) return null
  if (clickRow < region.topRow || clickRow > region.bottomRow) return null

  const clickLine = buffer.getLine(clickRow)
  if (!clickLine) return null
  const clickBounds = getEditableLineBounds(clickLine, cols)
  if (clickBounds.isSeparatorLine) return null

  const cursorColOnClickRow = clickRow === region.cursorRow ? region.cursorCol : undefined
  const targetCol = clampColToLine(clickBounds, clickCol, cursorColOnClickRow)

  const delta = computeCharDelta(
    buffer,
    cols,
    { row: region.cursorRow, col: region.cursorCol },
    { row: clickRow, col: targetCol }
  )

  const seq = arrowSequenceForDelta(delta, applicationCursorKeys)
  return seq || null
}

/**
 * Compute the escape sequence to delete a terminal text selection that lies
 * within the active prompt region: moves cursor to the end of the selection,
 * then sends exact DEL (`\x7f`) count.
 *
 * Returns null if the selection is outside the prompt region or empty.
 */
export function computePromptSelectionDeleteSequence(
  buffer: PromptBufferLike,
  cols: number,
  selection: SelectionRange,
  applicationCursorKeys = false
): string | null {
  const region = detectPromptRegion(buffer, cols)
  if (!region) return null

  const startRow = selection.start.y
  const endRow = selection.end.y
  if (startRow < region.topRow || endRow > region.bottomRow || startRow > endRow) {
    return null
  }

  const startLine = buffer.getLine(startRow)
  const endLine = buffer.getLine(endRow)
  if (!startLine || !endLine) return null

  const startBounds = getEditableLineBounds(startLine, cols)
  const endBounds = getEditableLineBounds(endLine, cols)

  const clampedStartCol = clampColToLine(
    startBounds,
    selection.start.x,
    startRow === region.cursorRow ? region.cursorCol : undefined
  )
  const clampedEndCol = clampColToLine(
    endBounds,
    selection.end.x,
    endRow === region.cursorRow ? region.cursorCol : undefined
  )

  const startPos: CellPos = { row: startRow, col: clampedStartCol }
  const endPos: CellPos = { row: endRow, col: clampedEndCol }

  const deleteCount = computeCharDelta(buffer, cols, startPos, endPos)
  if (deleteCount <= 0 || deleteCount > MAX_STEPS) return null

  const moveToEndDelta = computeCharDelta(
    buffer,
    cols,
    { row: region.cursorRow, col: region.cursorCol },
    endPos
  )

  return arrowSequenceForDelta(moveToEndDelta, applicationCursorKeys) + DEL.repeat(deleteCount)
}

/**
 * Returns true if the cell at terminal column `col` on `line` lies inside a URL
 * or clickable media token/path so clicks open the link/media rather than moving
 * the prompt cursor. Uses an explicit JS-index → terminal-column map so blank
 * cells and wide CJK/emoji characters never skew column comparisons.
 */
export function isClickableLinkAtColumn(line: PromptBufferLineLike, col: number): boolean {
  let text = ''
  const startCols: number[] = []
  const endCols: number[] = []

  for (let c = 0; c < line.length; c++) {
    const cell = line.getCell(c)
    const width = cell?.getWidth() ?? 1
    if (width === 0) continue
    const ch = cell?.getChars() || ' '
    for (let k = 0; k < ch.length; k++) {
      startCols.push(c)
      endCols.push(c + width)
    }
    text += ch
  }

  const patterns = [
    /https?:\/\/[^\s"'<>()]+/gi,
    /\[(?:Image(?:\s#|\s)|Video\s)\d+\]/g,
    /[/~][^\s"]*\.(?:png|jpg|jpeg|gif|webp|bmp|svg|mp4|mov|avi|mkv|webm|m4v|wmv)/gi
  ]

  for (const re of patterns) {
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const matchStartCol = startCols[m.index]
      const matchEndCol = endCols[m.index + m[0].length - 1]
      if (matchStartCol !== undefined && matchEndCol !== undefined && col >= matchStartCol && col < matchEndCol) {
        return true
      }
    }
  }
  return false
}
