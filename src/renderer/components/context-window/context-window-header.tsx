import { memo } from 'react'
import { formatTokens } from '@shared/utils/format-tokens'
import { CONTEXT_LIMIT, getContextUsagePct } from './context-category-meta'

interface Props {
  total: number
  sessionId: string | null
  limit?: number
}

function ContextWindowHeaderImpl({ total, sessionId, limit = CONTEXT_LIMIT }: Props) {
  const warning = total > limit * 0.8
  const sidShort = sessionId ? sessionId.slice(0, 8) : '—'
  const pct = getContextUsagePct(total, limit)
  return (
    <div className={`context-header${warning ? ' context-header-warn' : ''}`}>
      <div className="context-header-main">
        <div className="context-header-total">
          <span className="context-header-total-label">Total</span>
          <span className="context-header-total-value">{formatTokens(total)}</span>
          <span className="context-header-pct">
            {pct}% of {formatTokens(limit)}
          </span>
          {warning && (
            <span className="context-header-warn-badge" title="Approaching context limit">!</span>
          )}
        </div>
        <div className="context-header-session" title={sessionId ?? undefined}>
          session: {sidShort}
        </div>
      </div>
      <div className="context-header-meter" role="meter" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <div className="context-header-meter-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

export const ContextWindowHeader = memo(ContextWindowHeaderImpl)
