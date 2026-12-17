import { memo } from 'react'
import { formatTokens } from '@shared/utils/format-tokens'
import { AGENT_BADGE_COLORS, AGENT_BADGE_TEXT, AGENT_DISPLAY_NAMES } from '@shared/constants/notification'
import type { AgentType } from '@shared/types'
import { useAppStore, useContextWindowStore, useSettingsStore } from '../../stores'
import { useContextSnapshot } from '../../hooks/use-context-snapshot'
import {
  CONTEXT_CAUTION_THRESHOLD,
  CONTEXT_LIMIT,
  CONTEXT_WARNING_THRESHOLD,
  formatModelName,
  getContextUsagePct,
  getContextUsedTokens
} from './context-category-meta'

interface Props {
  terminalId: string
  composerOpen?: boolean
  onToggleComposer?: () => void
}

/**
 * Always-visible per-pane context footer showing token usage for Claude Code
 * and Antigravity sessions (plus an idle state on freshly opened terminals),
 * alongside a quick toggle for the native Prompt Composer.
 */
function ContextUsageBarImpl({ terminalId, composerOpen = false, onToggleComposer }: Props) {
  const contextEnabled = useSettingsStore((s) => s.savedSettings.enableContextWindow !== false)
  const terminal = useAppStore((s) => s.terminals.find((t) => t.id === terminalId))
  const sessionId = terminal?.claudeSessionId ?? null
  const agentType: AgentType | undefined =
    terminal?.agentType ?? (terminal?.isClaudeMode ? 'claude' : undefined)

  const { snapshot } = useContextSnapshot(contextEnabled ? sessionId : null)

  if (!contextEnabled) return null

  const used = snapshot ? getContextUsedTokens(snapshot) : 0
  const pct = getContextUsagePct(used)
  const level =
    used > CONTEXT_WARNING_THRESHOLD
      ? 'warn'
      : used > CONTEXT_CAUTION_THRESHOLD
        ? 'caution'
        : 'normal'

  const modelLabel = snapshot && (snapshot.model || snapshot.effort)
    ? [snapshot.model && formatModelName(snapshot.model), snapshot.effort]
        .filter(Boolean)
        .join(' · ')
    : null

  const statusText = modelLabel
    ?? (sessionId
      ? 'Syncing…'
      : agentType
        ? `${AGENT_DISPLAY_NAMES[agentType]} · Ready`
        : 'Waiting for session')

  return (
    <div
      className={`context-usage-bar context-usage-bar--${level}${!snapshot ? ' context-usage-bar--idle' : ''}`}
      data-testid={`context-usage-bar-${terminalId}`}
    >
      <button
        type="button"
        className="context-usage-bar-main"
        title="Open context window breakdown"
        onClick={() => useContextWindowStore.getState().setOpen(true)}
      >
        {agentType ? (
          <span
            className="context-usage-bar-agent"
            style={{ backgroundColor: AGENT_BADGE_COLORS[agentType] }}
            title={AGENT_DISPLAY_NAMES[agentType]}
          >
            {AGENT_BADGE_TEXT[agentType]}
          </span>
        ) : (
          <span className="context-usage-bar-agent context-usage-bar-agent--idle">CTX</span>
        )}

        <span className="context-usage-bar-pct">{pct}%</span>

        <span
          className="context-usage-bar-meter"
          role="meter"
          aria-label="Context window usage"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span
            className="context-usage-bar-fill"
            style={{ width: `${Math.max(pct, used > 0 ? 2 : 0)}%` }}
          />
        </span>

        <span className="context-usage-bar-tokens">
          <strong>{formatTokens(used)}</strong>
          <span className="context-usage-bar-limit"> / {formatTokens(CONTEXT_LIMIT)}</span>
        </span>

        <span
          className={`context-usage-bar-model${!modelLabel ? ' context-usage-bar-status' : ''}`}
          title={snapshot?.model ?? statusText}
        >
          {statusText}
        </span>
      </button>

      {onToggleComposer && (
        <button
          type="button"
          className={`context-usage-bar-composer-btn${composerOpen ? ' is-active' : ''}`}
          title={composerOpen ? 'Hide Prompt Composer' : 'Open Prompt Composer (edit prompt with mouse)'}
          aria-pressed={composerOpen}
          onClick={(e) => {
            e.stopPropagation()
            onToggleComposer()
          }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 20h9M16.5 3.5a2.121 2.121 0 113 3L7 19l-4 1 1-4L16.5 3.5z" />
          </svg>
          <span>Prompt</span>
        </button>
      )}
    </div>
  )
}

export const ContextUsageBar = memo(ContextUsageBarImpl)
