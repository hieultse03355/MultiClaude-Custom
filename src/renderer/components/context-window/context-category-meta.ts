import type { AgentType, ContextCategory } from '@shared/types'

export interface CategoryMeta {
  label: string
  /** CSS variable or direct color — rendered as the bar fill. */
  color: string
  /** Sort order in the drawer (top = smallest). */
  order: number
}

export const CATEGORY_META: Record<ContextCategory, CategoryMeta> = {
  'claude-md': { label: 'CLAUDE.md', color: 'var(--accent-purple, #a78bfa)', order: 1 },
  'mentioned-file': { label: 'Mentioned files', color: 'var(--accent-blue, #60a5fa)', order: 2 },
  'tool-output': { label: 'Tool output', color: 'var(--accent-cyan, #22d3ee)', order: 3 },
  'thinking-text': { label: 'Thinking + text', color: 'var(--accent-green, #4ade80)', order: 4 },
  'task-coordination': { label: 'Task coordination', color: 'var(--accent-orange, #fb923c)', order: 5 },
  'user-messages': { label: 'User messages', color: 'var(--accent-pink, #f472b6)', order: 6 }
}

/** Default context window size (Claude Code 1M window). */
export const CONTEXT_LIMIT = 1_000_000

/** Antigravity CLI (`agy`) context window size (512k). */
export const ANTIGRAVITY_CONTEXT_LIMIT = 512_000

/** Warn when total tokens cross 80% of the context window. */
export const CONTEXT_WARNING_THRESHOLD = CONTEXT_LIMIT * 0.8

/** Caution color threshold at 60% of the context window. */
export const CONTEXT_CAUTION_THRESHOLD = CONTEXT_LIMIT * 0.6

/** Resolve the context window limit for a pane's agent/model. */
export function getContextLimit(agentType?: AgentType, model?: string): number {
  if (agentType === 'antigravity' || model?.toLowerCase().startsWith('gemini-')) {
    return ANTIGRAVITY_CONTEXT_LIMIT
  }
  return CONTEXT_LIMIT
}

/** Share of `limit` used, as a whole percentage capped at 100. */
export function getContextUsagePct(total: number, limit = CONTEXT_LIMIT): number {
  if (limit <= 0) return 0
  return Math.min(100, Math.round((total / limit) * 100))
}

/**
 * Tokens to measure against the window: the API-reported usage when known,
 * else the categorized estimate (which omits system prompt and tools).
 */
export function getContextUsedTokens(snapshot: { usedTokens?: number; total: number }): number {
  return snapshot.usedTokens ?? snapshot.total
}

/**
 * Short display name for a model id:
 *  - `claude-opus-5-5` → `Opus 5.5`
 *  - `gemini-4-neon` / `gemini-4-neon-high` → `Gemini 4 Neon`
 *  - `gemini-4-hydrogen-tiered-high` → `Gemini 4 Hydrogen`
 *  - `gemini-2.5-pro` → `Gemini 2.5 Pro`
 */
export function formatModelName(model: string): string {
  const claudeMatch = /^claude-([a-z]+)-(\d+(?:-\d+)*?)(?:-\d{8})?$/.exec(model)
  if (claudeMatch) {
    return `${claudeMatch[1][0].toUpperCase()}${claudeMatch[1].slice(1)} ${claudeMatch[2].replace(/-/g, '.')}`
  }

  const geminiMatch = /^gemini-([\d.]+)-([a-z0-9-]+)$/i.exec(model)
  if (geminiMatch) {
    const version = geminiMatch[1]
    const variantTokens = geminiMatch[2]
      .replace(/-(?:tiered-)?(?:none|low|medium|high|xhigh|max)$/i, '')
      .replace(/-tiered$/i, '')
      .split('-')
      .filter(Boolean)
      .map((part) => part[0].toUpperCase() + part.slice(1))
    return `Gemini ${version}${variantTokens.length ? ` ${variantTokens.join(' ')}` : ''}`
  }

  return model
}
