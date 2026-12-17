import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { useImageStore } from '../../stores'

const BRACKETED_PASTE_START = '\x1b[200~'
const BRACKETED_PASTE_END = '\x1b[201~'
const SUBMIT_DELAY_MS = 25
const MAX_HISTORY = 50

interface PromptComposerProps {
  terminalId: string
  isOpen: boolean
  isBracketedPaste: () => boolean
  onActivate: () => void
  onReturnFocus: () => void
  onClose: () => void
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result as string
      resolve(result.split(',')[1])
    }
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
}

/**
 * Native OS textarea prompt composer docked above the context bar.
 * Provides full mouse cursor placement, drag selection, Backspace/Delete,
 * Vietnamese IME, multiline editing (Shift+Enter), clipboard image paste,
 * and prompt history (Up/Down when at start/end) for any CLI agent (`agy`, `claude`, etc.).
 */
function PromptComposerImpl({
  terminalId,
  isOpen,
  isBracketedPaste,
  onActivate,
  onReturnFocus,
  onClose
}: PromptComposerProps) {
  const [value, setValue] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const mountedRef = useRef(true)
  const historyRef = useRef<string[]>([])
  const historyIdxRef = useRef<number>(-1)
  const draftBeforeHistoryRef = useRef<string>('')

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Auto-focus when opened
  useEffect(() => {
    if (isOpen) {
      requestAnimationFrame(() => {
        textareaRef.current?.focus({ preventScroll: true })
      })
    }
  }, [isOpen])

  // Auto-resize textarea height to fit content (up to 120px)
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(120, Math.max(30, el.scrollHeight))}px`
  }, [value, isOpen])

  const submitPrompt = useCallback(() => {
    const trimmed = value.trim()
    if (!trimmed) return

    const normalized = value.replace(/\r\n?/g, '\n').trimEnd().normalize('NFC')
    const bracketed = isBracketedPaste()
    // When bracketed paste is off (e.g. basic shell), flatten newlines to spaces
    // so intermediate lines are not executed prematurely before final CR.
    const safeBody = bracketed
      ? normalized.replace(/\x1b\[20[01]~/g, '')
      : normalized.replace(/\n+/g, ' ')
    const payload = bracketed
      ? `${BRACKETED_PASTE_START}${safeBody}${BRACKETED_PASTE_END}`
      : safeBody

    // Record in per-pane composer history
    const history = historyRef.current
    if (history[history.length - 1] !== normalized) {
      history.push(normalized)
      if (history.length > MAX_HISTORY) history.shift()
    }
    historyIdxRef.current = -1
    draftBeforeHistoryRef.current = ''

    setValue('')
    window.electron.terminal.write(terminalId, payload)
    // Delay CR slightly after bracketed paste end so TUI frameworks (BubbleTea/Ink)
    // finish ingesting the pasted text before handling submit.
    setTimeout(() => {
      window.electron.terminal.write(terminalId, '\r')
      if (useImageStore.getState().getImages(terminalId).length > 0) {
        useImageStore.getState().clearImages(terminalId)
      }
    }, SUBMIT_DELAY_MS)
  }, [value, isBracketedPaste, terminalId])

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Never intercept while IME composition (Vietnamese/CJK) is active
    if (e.nativeEvent.isComposing || e.keyCode === 229) return

    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault()
      submitPrompt()
      return
    }

    if (e.key === 'Escape') {
      e.preventDefault()
      onReturnFocus()
      return
    }

    // Prompt history navigation when caret is at start (ArrowUp) or end (ArrowDown)
    const el = e.currentTarget
    if (e.key === 'ArrowUp' && el.selectionStart === 0 && el.selectionEnd === 0) {
      const history = historyRef.current
      if (history.length === 0) return
      e.preventDefault()
      if (historyIdxRef.current === -1) {
        draftBeforeHistoryRef.current = value
        historyIdxRef.current = history.length - 1
      } else if (historyIdxRef.current > 0) {
        historyIdxRef.current -= 1
      }
      setValue(history[historyIdxRef.current])
      return
    }

    if (
      e.key === 'ArrowDown' &&
      historyIdxRef.current !== -1 &&
      el.selectionStart === value.length &&
      el.selectionEnd === value.length
    ) {
      const history = historyRef.current
      e.preventDefault()
      if (historyIdxRef.current < history.length - 1) {
        historyIdxRef.current += 1
        setValue(history[historyIdxRef.current])
      } else {
        historyIdxRef.current = -1
        setValue(draftBeforeHistoryRef.current)
      }
    }
  }, [submitPrompt, onReturnFocus, value])

  const handlePaste = useCallback(async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? [])
    const imageItem = items.find((item) => item.type.startsWith('image/'))
    if (!imageItem) return

    const file = imageItem.getAsFile()
    if (!file) return
    e.preventDefault()

    try {
      const base64 = await blobToBase64(file)
      const filePath = await window.electron.clipboard.saveImage(base64)
      if (!filePath || !mountedRef.current) return

      useImageStore.getState().addImage(terminalId, filePath)
      const quoted = filePath.includes(' ') ? `"${filePath}"` : filePath
      const el = textareaRef.current

      setValue((prev) => {
        const rawStart = el?.selectionStart ?? prev.length
        const rawEnd = el?.selectionEnd ?? prev.length
        const start = Math.max(0, Math.min(prev.length, rawStart))
        const end = Math.max(start, Math.min(prev.length, rawEnd))
        const prefix = start > 0 && !/\s$/.test(prev.slice(0, start)) ? ' ' : ''
        const suffix = end < prev.length ? (/^\s/.test(prev.slice(end)) ? '' : ' ') : ' '
        const insertion = `${prefix}${quoted}${suffix}`
        const caret = start + insertion.length
        if (el) {
          requestAnimationFrame(() => {
            if (mountedRef.current && textareaRef.current === el) {
              el.setSelectionRange(caret, caret)
            }
          })
        }
        return prev.slice(0, start) + insertion + prev.slice(end)
      })
    } catch {
      // Fall back silently if clipboard image save fails
    }
  }, [terminalId])

  if (!isOpen) return null

  return (
    <div
      className="prompt-composer"
      onClick={(e) => {
        e.stopPropagation()
        onActivate()
      }}
      data-testid={`prompt-composer-${terminalId}`}
    >
      <textarea
        ref={textareaRef}
        className="prompt-composer-input"
        value={value}
        onFocus={onActivate}
        onChange={(e) => {
          historyIdxRef.current = -1
          setValue(e.target.value)
        }}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        rows={1}
        placeholder="Type prompt here (mouse edit, Shift+Enter newline, Enter send, Esc terminal)…"
        aria-label="Prompt composer"
      />
      <div className="prompt-composer-actions">
        <button
          type="button"
          className="prompt-composer-send"
          onClick={submitPrompt}
          disabled={!value.trim()}
          title="Send prompt to terminal (Enter)"
          aria-label="Send prompt"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4">
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M13 5l7 7-7 7" />
          </svg>
        </button>
        <button
          type="button"
          className="prompt-composer-close"
          onClick={onClose}
          title="Close Prompt Composer"
          aria-label="Close Prompt Composer"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
    </div>
  )
}

export const PromptComposer = memo(PromptComposerImpl)
