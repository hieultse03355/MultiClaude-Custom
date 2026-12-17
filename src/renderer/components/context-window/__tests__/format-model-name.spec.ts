import { describe, it, expect } from 'vitest'
import { formatModelName } from '../context-category-meta'

describe('formatModelName', () => {
  it('shortens Claude model ids', () => {
    expect(formatModelName('claude-opus-5-5')).toBe('Opus 5.5')
    expect(formatModelName('claude-haiku-4-5-20251001')).toBe('Haiku 4.5')
    expect(formatModelName('claude-fable-5-1')).toBe('Fable 5.1')
  })

  it('formats Gemini and Antigravity model ids cleanly', () => {
    expect(formatModelName('gemini-4-neon')).toBe('Gemini 4 Neon')
    expect(formatModelName('gemini-4-neon-high')).toBe('Gemini 4 Neon')
    expect(formatModelName('gemini-4-hydrogen-tiered-high')).toBe('Gemini 4 Hydrogen')
    expect(formatModelName('gemini-2.5-pro')).toBe('Gemini 2.5 Pro')
  })

  it('returns unrecognised ids unchanged', () => {
    expect(formatModelName('<synthetic>')).toBe('<synthetic>')
  })
})
