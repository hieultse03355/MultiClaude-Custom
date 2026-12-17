import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { EventEmitter } from 'events'
import {
  AntigravityLogWatcher,
  isSafeSessionId,
  normalizeAntigravityTranscriptLine,
  parseAntigravityModelAndEffort
} from '../antigravity-log-watcher'
import { usageFromLine, readLastUsage } from '../context-usage'
import { ContextWindowAnalyzer } from '../context-window-analyzer'

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-watcher-test-'))
}

describe('parseAntigravityModelAndEffort', () => {
  it('splits effort suffixes from Antigravity model ids', () => {
    expect(parseAntigravityModelAndEffort('gemini-4-neon-high')).toEqual({
      model: 'gemini-4-neon',
      effort: 'high'
    })
    expect(parseAntigravityModelAndEffort('gemini-4-neon-medium')).toEqual({
      model: 'gemini-4-neon',
      effort: 'medium'
    })
    expect(parseAntigravityModelAndEffort('gemini-4-hydrogen-tiered-high')).toEqual({
      model: 'gemini-4-hydrogen',
      effort: 'high'
    })
  })

  it('keeps model unchanged when no effort suffix is present', () => {
    expect(parseAntigravityModelAndEffort('gemini-2.5-pro')).toEqual({
      model: 'gemini-2.5-pro'
    })
  })
})

describe('normalizeAntigravityTranscriptLine & usageFromLine', () => {
  it('normalizes PLANNER_RESPONSE with exact token counts, model, effort, thinking and tool_calls', () => {
    const raw = {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-neon-high',
      input_tokens: 4140,
      cache_read_tokens: 9673,
      output_tokens: 161,
      thinking: 'Inspecting workspace',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }]
    }

    const normalized = normalizeAntigravityTranscriptLine(raw)
    expect(normalized).not.toBeNull()
    expect(usageFromLine(normalized)).toEqual({
      tokens: 4140 + 9673 + 161,
      model: 'gemini-4-neon',
      effort: 'high'
    })
    // Also works directly on raw PLANNER_RESPONSE (used by readLastUsage)
    expect(usageFromLine(raw)).toEqual({
      tokens: 4140 + 9673 + 161,
      model: 'gemini-4-neon',
      effort: 'high'
    })
  })

  it('normalizes USER_INPUT, GENERIC, and SYSTEM_MESSAGE lines', () => {
    expect(normalizeAntigravityTranscriptLine({
      type: 'USER_INPUT',
      content: 'hello antigravity'
    })).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'hello antigravity' }] }
    })

    expect(normalizeAntigravityTranscriptLine({
      type: 'GENERIC',
      step_index: 2,
      content: 'command output'
    })).toEqual({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'agy-step-2', content: 'command output' }]
      }
    })

    expect(normalizeAntigravityTranscriptLine({
      type: 'SYSTEM_MESSAGE',
      content: 'system prompt'
    })).toEqual({
      type: 'attachment',
      attachment: { type: 'system', hookName: 'system', content: 'system prompt' }
    })
  })

  it('readLastUsage seeds usage from Antigravity transcript.jsonl tail', () => {
    const dir = mkTmpDir()
    try {
      const file = path.join(dir, 'transcript.jsonl')
      fs.writeFileSync(
        file,
        [
          JSON.stringify({ type: 'USER_INPUT', content: 'hi' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            model: 'gemini-4-neon-medium',
            input_tokens: 1000,
            cache_read_tokens: 5000,
            output_tokens: 200
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            model: 'gemini-4-neon-high',
            input_tokens: 3000,
            cache_read_tokens: 12000,
            output_tokens: 450
          })
        ].join('\n') + '\n'
      )

      expect(readLastUsage(file)).toEqual({
        tokens: 15450,
        model: 'gemini-4-neon',
        effort: 'high'
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('AntigravityLogWatcher + ContextWindowAnalyzer integration', () => {
  const dirs: string[] = []
  const watchers: AntigravityLogWatcher[] = []
  const analyzers: ContextWindowAnalyzer[] = []

  afterEach(() => {
    for (const a of analyzers) a.destroy()
    for (const w of watchers) w.destroy()
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
    analyzers.length = 0
    watchers.length = 0
    dirs.length = 0
  })

  it('streams transcript.jsonl updates into ContextWindowAnalyzer via watchSession', async () => {
    const baseDir = mkTmpDir()
    dirs.push(baseDir)

    const convId = 'conv-agy-123'
    const logsDir = path.join(baseDir, 'brain', convId, '.system_generated', 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    const transcriptFile = path.join(logsDir, 'transcript.jsonl')
    fs.writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'improve context bar' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 9672,
          cache_read_tokens: 20000,
          output_tokens: 444,
          thinking: 'planning changes'
        })
      ].join('\n') + '\n'
    )

    const watcher = new AntigravityLogWatcher(baseDir)
    watchers.push(watcher)

    const dummyClaudeSource = new EventEmitter()
    const analyzer = new ContextWindowAnalyzer(dummyClaudeSource)
    analyzer.addSource(watcher)
    analyzers.push(analyzer)

    watcher.watchSession(convId, '/workspace/my-app')

    const snap = analyzer.getSnapshot(convId)
    expect(snap).not.toBeNull()
    expect(snap?.usedTokens).toBe(9672 + 20000 + 444)
    expect(snap?.model).toBe('gemini-4-neon')
    expect(snap?.effort).toBe('high')
    expect(snap?.buckets['user-messages'].tokens).toBeGreaterThan(0)
    expect(snap?.buckets['thinking-text'].tokens).toBeGreaterThan(0)
  })

  it('rejects path-traversal and flag-like session IDs', () => {
    expect(isSafeSessionId('53b38f98-1e7a-4baa-b16b-123a8ff7e5bd')).toBe(true)
    expect(isSafeSessionId('../etc/passwd')).toBe(false)
    expect(isSafeSessionId('a/b')).toBe(false)
    expect(isSafeSessionId('')).toBe(false)
  })

  it('buffers incomplete JSONL lines until newline arrives without losing data', () => {
    const baseDir = mkTmpDir()
    dirs.push(baseDir)

    const convId = 'conv-partial-1'
    const logsDir = path.join(baseDir, 'brain', convId, '.system_generated', 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    const transcriptFile = path.join(logsDir, 'transcript.jsonl')

    const fullLine = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 5000,
      cache_read_tokens: 10000,
      output_tokens: 250
    }) + '\n'
    const splitAt = Math.floor(fullLine.length / 2)

    // Write only first half (no trailing newline yet)
    fs.writeFileSync(transcriptFile, fullLine.slice(0, splitAt))

    const watcher = new AntigravityLogWatcher(baseDir)
    watchers.push(watcher)
    const dummyClaudeSource = new EventEmitter()
    const analyzer = new ContextWindowAnalyzer(dummyClaudeSource)
    analyzer.addSource(watcher)
    analyzers.push(analyzer)

    watcher.watchSession(convId, '/workspace/my-app')
    expect(analyzer.getSnapshot(convId)).toBeNull()

    // Finish writing second half including newline, then trigger read via watchSession
    fs.appendFileSync(transcriptFile, fullLine.slice(splitAt))
    watcher.watchSession(convId, '/workspace/my-app')

    const snap = analyzer.getSnapshot(convId)
    expect(snap?.usedTokens).toBe(15250)
  })

  it('correlates PLANNER_RESPONSE tool_calls with subsequent GENERIC outputs in FIFO order', () => {
    const pendingIds: string[] = []
    const planner = normalizeAntigravityTranscriptLine(
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 100,
        tool_calls: [{ name: 'read_file', args: { Path: '/a.ts' } }]
      },
      pendingIds
    )
    expect(planner).not.toBeNull()
    expect(pendingIds).toEqual(['agy-step-1-tool-0'])

    const result = normalizeAntigravityTranscriptLine(
      { step_index: 2, type: 'GENERIC', content: 'file content' },
      pendingIds
    ) as { message?: { content?: Array<{ tool_use_id?: string }> } } | null
    expect(result?.message?.content?.[0]?.tool_use_id).toBe('agy-step-1-tool-0')
    expect(pendingIds).toEqual([])
  })
})
