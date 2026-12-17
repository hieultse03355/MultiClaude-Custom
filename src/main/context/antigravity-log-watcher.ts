import fs from 'fs'
import path from 'path'
import os from 'os'
import { EventEmitter } from 'events'
import type { JsonlLineEvent } from './context-window-analyzer'

/** Poll interval for history.jsonl & watched transcripts (catches fs.watch misses on macOS). */
const POLL_INTERVAL_MS = 1500
/** Max bytes to read from tail of history.jsonl on startup to seed workspace mappings. */
const HISTORY_TAIL_BYTES = 256 * 1024
/** Stop polling an inactive transcript after 60 minutes (aligned with ContextWindowAnalyzer TTL). */
const TRANSCRIPT_IDLE_TTL_MS = 60 * 60 * 1000
/** Cap remembered byte offsets for evicted transcripts to prevent double-counting on re-discovery. */
const MAX_REMEMBERED_OFFSETS = 500
/** Known Antigravity effort suffixes encoded at the end of model identifiers. */
const EFFORT_SUFFIX_RE = /^(.*?)-(?:tiered-)?(none|low|medium|high|xhigh|max)$/i
/** Allowed characters for Antigravity conversation IDs (rejects path separators and traversal). */
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9._-]+$/

export interface AntigravitySessionDiscoveredEvent {
  sessionId: string
  cwd: string
  agentType: 'antigravity'
}

export interface AntigravityTranscriptLine {
  step_index?: number
  source?: string
  type?: string
  status?: string
  created_at?: string
  model?: string
  input_tokens?: number
  cache_read_tokens?: number
  output_tokens?: number
  thinking?: string
  content?: string
  tool_calls?: Array<{ name?: string; args?: unknown }>
  exit_code?: number
}

export function isSafeSessionId(sessionId: string): boolean {
  return (
    sessionId.length > 0 &&
    sessionId.length <= 128 &&
    SAFE_SESSION_ID_RE.test(sessionId) &&
    !sessionId.includes('..')
  )
}

/**
 * Splits an Antigravity model id like `gemini-4-neon-high` or
 * `gemini-4-hydrogen-tiered-high` into `{ model, effort }`.
 */
export function parseAntigravityModelAndEffort(rawModel?: string): {
  model?: string
  effort?: string
} {
  if (!rawModel) return {}
  const match = EFFORT_SUFFIX_RE.exec(rawModel)
  if (!match) return { model: rawModel }
  return {
    model: match[1],
    effort: match[2].toLowerCase()
  }
}

/**
 * Translates one Antigravity `transcript.jsonl` entry into the Claude-compatible
 * JSONL shape expected by `ContextWindowAnalyzer`, `usageFromLine`, and `categorizeLine`.
 * Optional `pendingToolUseIds` correlates `PLANNER_RESPONSE.tool_calls` with
 * subsequent `GENERIC` tool outputs in FIFO order.
 */
export function normalizeAntigravityTranscriptLine(
  raw: unknown,
  pendingToolUseIds?: string[]
): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null
  const entry = raw as AntigravityTranscriptLine
  const type = entry.type

  if (type === 'USER_INPUT') {
    const text = typeof entry.content === 'string' ? entry.content : ''
    if (!text) return null
    return {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text }]
      }
    }
  }

  if (type === 'PLANNER_RESPONSE') {
    const contentBlocks: Array<Record<string, unknown>> = []
    if (typeof entry.thinking === 'string' && entry.thinking.length > 0) {
      contentBlocks.push({ type: 'thinking', thinking: entry.thinking })
    }
    if (typeof entry.content === 'string' && entry.content.length > 0) {
      contentBlocks.push({ type: 'text', text: entry.content })
    }
    if (Array.isArray(entry.tool_calls)) {
      entry.tool_calls.forEach((tc, idx) => {
        if (!tc || typeof tc !== 'object') return
        const id = `agy-step-${entry.step_index ?? 0}-tool-${idx}`
        pendingToolUseIds?.push(id)
        contentBlocks.push({
          type: 'tool_use',
          id,
          name: tc.name ?? 'tool',
          input: tc.args ?? {}
        })
      })
    }

    const { model, effort } = parseAntigravityModelAndEffort(entry.model)
    const inputTokens = entry.input_tokens ?? 0
    const cacheReadTokens = entry.cache_read_tokens ?? 0
    const outputTokens = entry.output_tokens ?? 0
    const hasUsage = inputTokens + cacheReadTokens + outputTokens > 0

    return {
      type: 'assistant',
      ...(effort ? { effort } : {}),
      message: {
        role: 'assistant',
        ...(model ? { model } : {}),
        ...(hasUsage
          ? {
              usage: {
                input_tokens: inputTokens,
                cache_read_input_tokens: cacheReadTokens,
                output_tokens: outputTokens
              }
            }
          : {}),
        content: contentBlocks
      }
    }
  }

  if (type === 'GENERIC') {
    const text = typeof entry.content === 'string' ? entry.content : ''
    if (!text) return null
    const correlatedId = pendingToolUseIds?.shift() ?? `agy-step-${entry.step_index ?? 0}`
    return {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: correlatedId,
            content: text
          }
        ]
      }
    }
  }

  if (type === 'SYSTEM_MESSAGE') {
    const text = typeof entry.content === 'string' ? entry.content : ''
    if (!text) return null
    return {
      type: 'attachment',
      attachment: {
        type: 'system',
        hookName: 'system',
        content: text
      }
    }
  }

  return null
}

/**
 * Read only complete newline-terminated lines from `filePath` starting at `offset`.
 * Handles partial writes, short `readSync` returns, and multi-byte UTF-8 boundaries safely
 * because `0x0a` (`\n`) never appears inside a multi-byte UTF-8 sequence.
 */
function readCompleteNewLines(
  filePath: string,
  offset: number
): { lines: string[]; nextOffset: number } | null {
  if (!fs.existsSync(filePath)) return null
  const stat = fs.statSync(filePath)
  const startOffset = stat.size < offset ? 0 : offset
  if (stat.size === startOffset) return null

  const bytesToRead = stat.size - startOffset
  const buf = Buffer.alloc(bytesToRead)
  const fd = fs.openSync(filePath, 'r')
  let actual = 0
  try {
    actual = fs.readSync(fd, buf, 0, bytesToRead, startOffset)
  } finally {
    fs.closeSync(fd)
  }
  if (actual <= 0) return null

  const chunk = buf.subarray(0, actual)
  const lastNl = chunk.lastIndexOf(0x0a)
  if (lastNl === -1) {
    // Line is still being written — wait for terminating newline before advancing offset
    return null
  }

  const text = chunk.subarray(0, lastNl).toString('utf8')
  return {
    lines: text.split('\n'),
    nextOffset: startOffset + lastNl + 1
  }
}

interface WatchedTranscript {
  sessionId: string
  cwd?: string
  filePath: string
  bytesRead: number
  lastActivityAt: number
  pendingToolUseIds: string[]
}

/**
 * Watches Antigravity CLI (`agy`) local state under `~/.gemini/antigravity-cli/`:
 *  - `history.jsonl` to discover newly active `(conversationId, workspace)` pairs
 *  - `brain/<conversationId>/.system_generated/logs/transcript.jsonl` to stream
 *    per-step token usage, model, effort, and content breakdown into `ContextWindowAnalyzer`.
 *
 * Emits:
 *  - `'sessionDiscovered'`: `{ sessionId, cwd, agentType: 'antigravity' }`
 *  - `'jsonlLine'`: `JsonlLineEvent` (normalized for `ContextWindowAnalyzer`)
 */
export class AntigravityLogWatcher extends EventEmitter {
  private readonly baseDir: string
  private readonly historyPath: string
  private readonly brainDir: string
  private historyBytesRead = 0
  private historyWatcher: fs.FSWatcher | null = null
  private pollTimer: NodeJS.Timeout | null = null
  private watchedCwds: Set<string> = new Set()
  private conversationWorkspaces: Map<string, string> = new Map()
  private transcripts: Map<string, WatchedTranscript> = new Map()
  /** Remembers last committed byte offset even if a transcript ages out of active polling. */
  private rememberedOffsets: Map<string, number> = new Map()
  private started = false

  constructor(baseDir?: string) {
    super()
    this.baseDir = baseDir ?? path.join(os.homedir(), '.gemini', 'antigravity-cli')
    this.historyPath = path.join(this.baseDir, 'history.jsonl')
    this.brainDir = path.join(this.baseDir, 'brain')
  }

  /** Register a project CWD so Antigravity conversations in it are tracked. */
  register(cwd: string): void {
    if (!cwd) return
    this.watchedCwds.add(path.resolve(cwd))
    if (!this.started) {
      this.start()
    }
  }

  /**
   * Explicitly start watching a known conversation ID (e.g. `agy -r <id>`).
   * Seeds existing token usage from the transcript tail if the file already exists.
   */
  watchSession(sessionId: string, cwd?: string): void {
    if (!isSafeSessionId(sessionId)) return
    if (!this.started) this.start()
    const resolvedCwd = cwd ? path.resolve(cwd) : this.conversationWorkspaces.get(sessionId)
    if (resolvedCwd) {
      this.conversationWorkspaces.set(sessionId, resolvedCwd)
    }
    this.ensureTranscriptTracked(sessionId, resolvedCwd, /* seedIfExisting */ true)
  }

  destroy(): void {
    this.historyWatcher?.close()
    this.historyWatcher = null
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    this.transcripts.clear()
    this.watchedCwds.clear()
    this.conversationWorkspaces.clear()
    this.rememberedOffsets.clear()
    this.started = false
  }

  private start(): void {
    if (this.started) return
    this.started = true
    this.seedHistoryIndex()
    this.attachHistoryWatcher()
    this.pollTimer = setInterval(() => this.poll(), POLL_INTERVAL_MS)
    this.pollTimer.unref?.()
  }

  private seedHistoryIndex(): void {
    try {
      if (!fs.existsSync(this.historyPath)) {
        this.historyBytesRead = 0
        return
      }
      const stat = fs.statSync(this.historyPath)
      this.historyBytesRead = stat.size

      // Read tail only to know workspace mapping for existing conversations
      const start = Math.max(0, stat.size - HISTORY_TAIL_BYTES)
      const fd = fs.openSync(this.historyPath, 'r')
      try {
        const buf = Buffer.alloc(stat.size - start)
        const actual = fs.readSync(fd, buf, 0, buf.length, start)
        const lines = buf.subarray(0, actual).toString('utf8').split('\n')
        if (start > 0) lines.shift()
        for (const raw of lines) {
          this.indexHistoryLine(raw)
        }
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      // ~/.gemini/antigravity-cli/history.jsonl may not exist yet
    }
  }

  private indexHistoryLine(raw: string): { conversationId: string; workspace: string } | null {
    const trimmed = raw.trim()
    if (!trimmed) return null
    try {
      const parsed = JSON.parse(trimmed) as { conversationId?: string; workspace?: string }
      if (!parsed?.conversationId || !parsed?.workspace) return null
      if (!isSafeSessionId(parsed.conversationId)) return null
      const resolved = path.resolve(parsed.workspace)
      this.conversationWorkspaces.set(parsed.conversationId, resolved)
      return { conversationId: parsed.conversationId, workspace: resolved }
    } catch {
      return null
    }
  }

  private attachHistoryWatcher(): void {
    try {
      if (!fs.existsSync(this.baseDir)) return
      this.historyWatcher = fs.watch(this.baseDir, (_event, filename) => {
        if (filename === 'history.jsonl') {
          this.readNewHistoryLines()
        }
      })
      this.historyWatcher.on('error', () => {
        // Ignore transient watcher errors; pollTimer covers recovery
      })
    } catch {
      // Base dir may not exist yet — pollTimer will still pick up files once created
    }
  }

  private poll(): void {
    this.readNewHistoryLines()
    const now = Date.now()
    for (const [sessionId, tracked] of this.transcripts) {
      this.readNewTranscriptContent(tracked)
      if (now - tracked.lastActivityAt > TRANSCRIPT_IDLE_TTL_MS) {
        this.rememberOffset(sessionId, tracked.bytesRead)
        this.transcripts.delete(sessionId)
      }
    }
  }

  private rememberOffset(sessionId: string, bytesRead: number): void {
    this.rememberedOffsets.set(sessionId, bytesRead)
    if (this.rememberedOffsets.size > MAX_REMEMBERED_OFFSETS) {
      const oldestKey = this.rememberedOffsets.keys().next().value
      if (oldestKey !== undefined) this.rememberedOffsets.delete(oldestKey)
    }
  }

  private readNewHistoryLines(): void {
    try {
      const result = readCompleteNewLines(this.historyPath, this.historyBytesRead)
      if (!result) return
      this.historyBytesRead = result.nextOffset

      for (const raw of result.lines) {
        const entry = this.indexHistoryLine(raw)
        if (!entry) continue
        if (!this.isWorkspaceWatched(entry.workspace)) continue

        const discovered: AntigravitySessionDiscoveredEvent = {
          sessionId: entry.conversationId,
          cwd: entry.workspace,
          agentType: 'antigravity'
        }
        this.emit('sessionDiscovered', discovered)
        this.ensureTranscriptTracked(entry.conversationId, entry.workspace, /* seedIfExisting */ true)
      }
    } catch {
      // Ignore transient read errors
    }
  }

  private isWorkspaceWatched(workspace: string): boolean {
    if (this.watchedCwds.size === 0) return true
    const resolved = path.resolve(workspace)
    for (const cwd of this.watchedCwds) {
      if (resolved === cwd || resolved.startsWith(cwd + path.sep)) return true
    }
    return false
  }

  private transcriptPathFor(sessionId: string): string | null {
    if (!isSafeSessionId(sessionId)) return null
    const resolvedBrain = path.resolve(this.brainDir)
    const candidate = path.resolve(resolvedBrain, sessionId, '.system_generated', 'logs', 'transcript.jsonl')
    if (!candidate.startsWith(resolvedBrain + path.sep)) return null
    return candidate
  }

  private ensureTranscriptTracked(sessionId: string, cwd: string | undefined, seedIfExisting: boolean): void {
    const filePath = this.transcriptPathFor(sessionId)
    if (!filePath) return

    let tracked = this.transcripts.get(sessionId)
    if (!tracked) {
      const priorOffset = this.rememberedOffsets.get(sessionId)
      tracked = {
        sessionId,
        cwd,
        filePath,
        bytesRead: priorOffset ?? 0,
        lastActivityAt: Date.now(),
        pendingToolUseIds: []
      }
      this.transcripts.set(sessionId, tracked)

      // If we never tracked this session before and its transcript already has history
      // (e.g. resumed conversation), read small files in full or skip large ones to tail
      // and emit a synthetic seed line so `readLastUsage` immediately hydrates usage.
      if (priorOffset === undefined && seedIfExisting && fs.existsSync(filePath)) {
        try {
          const stat = fs.statSync(filePath)
          if (stat.size > 32 * 1024) {
            tracked.bytesRead = stat.size
            this.emitSeedLine(tracked)
          }
        } catch {
          // ignore
        }
      }
    } else if (cwd && !tracked.cwd) {
      tracked.cwd = cwd
    }

    this.readNewTranscriptContent(tracked)
  }

  private emitSeedLine(tracked: WatchedTranscript): void {
    // Emit a lightweight synthetic line so ContextWindowAnalyzer creates the session
    // and runs `readLastUsage(filePath)` against the transcript tail.
    const ev: JsonlLineEvent = {
      sessionId: tracked.sessionId,
      cwd: tracked.cwd,
      line: { type: 'seed' },
      filePath: tracked.filePath,
      agentType: 'antigravity'
    }
    this.emit('jsonlLine', ev)
  }

  private readNewTranscriptContent(tracked: WatchedTranscript): void {
    try {
      const result = readCompleteNewLines(tracked.filePath, tracked.bytesRead)
      if (!result) return
      tracked.bytesRead = result.nextOffset
      tracked.lastActivityAt = Date.now()
      this.rememberOffset(tracked.sessionId, tracked.bytesRead)

      for (const raw of result.lines) {
        const trimmed = raw.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed)
          const normalized = normalizeAntigravityTranscriptLine(parsed, tracked.pendingToolUseIds)
          if (!normalized) continue
          const ev: JsonlLineEvent = {
            sessionId: tracked.sessionId,
            cwd: tracked.cwd,
            line: normalized,
            filePath: tracked.filePath,
            agentType: 'antigravity'
          }
          this.emit('jsonlLine', ev)
        } catch {
          // skip malformed line
        }
      }
    } catch {
      // File may be temporarily unavailable
    }
  }
}
