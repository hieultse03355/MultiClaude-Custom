import { describe, it, expect } from 'vitest'
import {
  ANTIGRAVITY_CONTEXT_LIMIT,
  CONTEXT_LIMIT,
  formatModelName,
  getContextLimit,
  getContextUsagePct
} from '../context-category-meta'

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

describe('getContextLimit & getContextUsagePct', () => {
  it('uses 512k limit for Antigravity / Gemini models and 1M for Claude', () => {
    expect(getContextLimit('antigravity')).toBe(ANTIGRAVITY_CONTEXT_LIMIT)
    expect(getContextLimit(undefined, 'gemini-4-neon')).toBe(ANTIGRAVITY_CONTEXT_LIMIT)
    expect(getContextLimit('claude', 'claude-opus-5-5')).toBe(CONTEXT_LIMIT)
    expect(getContextUsagePct(256_000, ANTIGRAVITY_CONTEXT_LIMIT)).toBe(50)
    expect(getContextUsagePct(256_000, CONTEXT_LIMIT)).toBe(26)
  })
})
