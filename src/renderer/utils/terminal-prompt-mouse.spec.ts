import { describe, it, expect } from 'vitest'
import {
  computePromptClickSequence,
  computePromptSelectionDeleteSequence,
  detectPromptRegion,
  getEditableLineBounds,
  isClickableLinkAtColumn,
  type PromptBufferLike,
  type PromptBufferLineLike
} from './terminal-prompt-mouse'

function makeLine(text: string, cols = 80, isWrapped = false): PromptBufferLineLike {
  const cells: Array<{ ch: string; width: number }> = []
  for (const ch of [...text]) {
    // Treat CJK / emoji as width 2 for wide-char coverage
    const cp = ch.codePointAt(0) ?? 0
    const isWide = (cp >= 0x4e00 && cp <= 0x9fff) || cp >= 0x1f300
    cells.push({ ch, width: isWide ? 2 : 1 })
    if (isWide) cells.push({ ch: '', width: 0 })
  }
  while (cells.length < cols) {
    cells.push({ ch: '', width: 1 })
  }
  return {
    isWrapped,
    length: cols,
    getCell: (x: number) => {
      const c = cells[x]
      if (!c) return undefined
      return {
        getChars: () => c.ch,
        getWidth: () => c.width
      }
    }
  }
}

function makeBuffer(
  lines: PromptBufferLineLike[],
  cursorRow: number,
  cursorCol: number,
  type: 'normal' | 'alternate' = 'normal'
): PromptBufferLike {
  return {
    type,
    baseY: 0,
    viewportY: 0,
    cursorY: cursorRow,
    cursorX: cursorCol,
    length: lines.length,
    getLine: (y: number) => lines[y]
  }
}

describe('terminal-prompt-mouse', () => {
  it('parses prompt prefix and box borders in editable line bounds', () => {
    const simple = getEditableLineBounds(makeLine('> hello world'), 80)
    expect(simple.hasPromptPrefix).toBe(true)
    expect(simple.startCol).toBe(2)
    expect(simple.endCol).toBe(13)

    const boxed = getEditableLineBounds(makeLine('│ ❯ xin chào'), 80)
    expect(boxed.hasBoxBorders).toBe(true)
    expect(boxed.hasPromptPrefix).toBe(true)
    expect(boxed.startCol).toBe(4)
    expect(boxed.endCol).toBe(12)

    const sep = getEditableLineBounds(makeLine('────────────────────────'), 80)
    expect(sep.isSeparatorLine).toBe(true)
  })

  it('moves cursor left and right on single prompt line via ArrowLeft / ArrowRight', () => {
    const buf = makeBuffer([makeLine('> hello world')], 0, 13)
    // Click on 'w' at col 8 -> move left 5 chars
    expect(computePromptClickSequence(buf, 80, 0, 8)).toBe('\x1b[D'.repeat(5))
    // Click past end of line -> already at end -> null
    expect(computePromptClickSequence(buf, 80, 0, 40)).toBeNull()

    // Cursor at col 4 ('l'), click at col 10 ('r') -> move right 6 chars
    const bufMid = makeBuffer([makeLine('> hello world')], 0, 4)
    expect(computePromptClickSequence(bufMid, 80, 0, 10)).toBe('\x1b[C'.repeat(6))

    // Clicking on '>' prompt glyph snaps to startCol (2), never before editable text
    expect(computePromptClickSequence(bufMid, 80, 0, 0)).toBe('\x1b[D'.repeat(2))
  })

  it('ignores clicks outside the active prompt region (e.g. scrollback output above separator)', () => {
    const buf = makeBuffer(
      [
        makeLine('Assistant output line 1'),
        makeLine('────────────────────────'),
        makeLine('> current prompt here'),
        makeLine('────────────────────────')
      ],
      2,
      21
    )
    expect(detectPromptRegion(buf, 80)).toEqual({
      topRow: 2,
      bottomRow: 2,
      cursorRow: 2,
      cursorCol: 21
    })
    expect(computePromptClickSequence(buf, 80, 0, 5)).toBeNull()
    expect(computePromptClickSequence(buf, 80, 1, 5)).toBeNull()
    expect(computePromptClickSequence(buf, 80, 2, 10)).toBe('\x1b[D'.repeat(11))
  })

  it('moves cursor across multi-line wrapped prompt inside a TUI prompt box', () => {
    const buf = makeBuffer(
      [
        makeLine('────────────────────────', 30),
        makeLine('> first line text', 30, false),
        makeLine('second line here', 30, true),
        makeLine('────────────────────────', 30)
      ],
      2,
      16 // end of 'second line here'
    )
    // Click on 't' of 'text' on row 1 (col 13). From row 2 col 16 to row 1 col 13:
    // row 1 has 4 chars left (cols 13..17) + row 2 has 16 chars (cols 0..16) = 20 left
    expect(computePromptClickSequence(buf, 30, 1, 13)).toBe('\x1b[D'.repeat(20))
  })

  it('deletes a dragged selection inside the active prompt', () => {
    // "> tôi muốn cải tiến app"
    // indices: 0='>',1=' ',2='t',3='ô',4='i',5=' ',6='m',7='u',8='ố',9='n',10=' ',11='c'...
    const buf = makeBuffer([makeLine('> tôi muốn cải tiến app')], 0, 23)
    // Select "muốn " (cols 6..11, 5 chars)
    const seq = computePromptSelectionDeleteSequence(buf, 80, {
      start: { x: 6, y: 0 },
      end: { x: 11, y: 0 }
    })
    // Cursor at 23 -> move left 12 to col 11 -> send 5 DELs
    expect(seq).toBe('\x1b[D'.repeat(12) + '\x7f'.repeat(5))
  })

  it('ignores selections in scrollback output or alternate screen', () => {
    const buf = makeBuffer(
      [
        makeLine('some log output'),
        makeLine('────────────────────────'),
        makeLine('> hello')
      ],
      2,
      7
    )
    expect(
      computePromptSelectionDeleteSequence(buf, 80, {
        start: { x: 0, y: 0 },
        end: { x: 4, y: 0 }
      })
    ).toBeNull()

    const altBuf = makeBuffer([makeLine('> hello')], 0, 7, 'alternate')
    expect(computePromptClickSequence(altBuf, 80, 0, 3)).toBeNull()
    expect(
      computePromptSelectionDeleteSequence(altBuf, 80, {
        start: { x: 2, y: 0 },
        end: { x: 5, y: 0 }
      })
    ).toBeNull()
  })

  it('detects clickable URLs and media tokens accurately even after wide characters', () => {
    const line = makeLine('> check https://example.com/docs please')
    expect(isClickableLinkAtColumn(line, 12)).toBe(true)
    expect(isClickableLinkAtColumn(line, 3)).toBe(false)

    // Wide CJK chars shift terminal column by +2 per char
    const wideLine = makeLine('> 中文 https://example.com/x')
    // '>'(0) ' '(1) '中'(2-3) '文'(4-5) ' '(6) 'h'(7)...
    expect(isClickableLinkAtColumn(wideLine, 8)).toBe(true)
    expect(isClickableLinkAtColumn(wideLine, 3)).toBe(false)

    const mediaLine = makeLine('> see [Image #1] here')
    expect(isClickableLinkAtColumn(mediaLine, 8)).toBe(true)
    expect(isClickableLinkAtColumn(mediaLine, 2)).toBe(false)
  })

  it('does not expand upward into scrollback output on standard shell prompts', () => {
    const buf = makeBuffer(
      [
        makeLine('> npm run test'),
        makeLine('────────────────────────'),
        makeLine('All tests passed'),
        makeLine('admin@MacBook % git status')
      ],
      3,
      26
    )
    expect(detectPromptRegion(buf, 80)).toEqual({
      topRow: 3,
      bottomRow: 3,
      cursorRow: 3,
      cursorCol: 26
    })
    expect(computePromptClickSequence(buf, 80, 2, 4)).toBeNull()
    expect(computePromptClickSequence(buf, 80, 0, 4)).toBeNull()
  })

  it('handles trailing wide characters and DECCKM application cursor mode', () => {
    const bounds = getEditableLineBounds(makeLine('> 中文'), 80)
    // '>'(0) ' '(1) '中'(2-3) '文'(4-5) -> endCol should be 6
    expect(bounds.endCol).toBe(6)

    const buf = makeBuffer([makeLine('> hello')], 0, 7)
    expect(computePromptClickSequence(buf, 80, 0, 4, true)).toBe('\x1bOD'.repeat(3))
  })
})
