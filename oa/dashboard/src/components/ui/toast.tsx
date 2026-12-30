import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { CircleAlert, CircleCheck, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

type Tone = 'status' | 'error'
type Entry = { id: number; tone: Tone; message: string; dismiss: () => void }

let entries: Entry[] = []
let nextId = 1
const listeners = new Set<() => void>()
const publish = (next: Entry[]) => { entries = next; for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/**
 * Shows an action result above the page instead of inside it, so the controls under the pointer never move.
 * Status messages clear themselves through `onDismiss`; errors stay until dismissed or replaced.
 * Rendered from an effect: a page kept hidden by <Activity> takes its message down with it.
 */
export function Toast({ message, tone = 'status', onDismiss }: { message: string | null | undefined; tone?: Tone; onDismiss: () => void }) {
  const dismiss = useRef(onDismiss)
  useEffect(() => { dismiss.current = onDismiss })
  useEffect(() => {
    if (!message) return
    const id = nextId++
    publish([...entries, { id, tone, message, dismiss: () => dismiss.current() }])
    return () => publish(entries.filter(entry => entry.id !== id))
  }, [message, tone])
  return null
}

function ToastItem({ tone, message, dismiss }: Entry) {
  const { t } = useTranslation()
  const [paused, setPaused] = useState(false)
  useEffect(() => {
    if (tone === 'error' || paused) return
    const timer = setTimeout(dismiss, Math.min(9000, 3500 + message.length * 50))
    return () => clearTimeout(timer)
  }, [tone, message, paused, dismiss])
  return <div className={`app-toast is-${tone}`} role={tone === 'error' ? 'alert' : 'status'} onPointerEnter={() => setPaused(true)} onPointerLeave={() => setPaused(false)}>
    {tone === 'error' ? <CircleAlert size={16} aria-hidden="true" /> : <CircleCheck size={16} aria-hidden="true" />}
    <p>{message}</p>
    <button type="button" aria-label={t('알림 닫기')} onMouseDown={event => event.preventDefault()} onClick={dismiss}><X size={14} aria-hidden="true" /></button>
  </div>
}

/** Mounted once at the application root. */
export function ToastHost() {
  const items = useSyncExternalStore(subscribe, () => entries)
  // Stop here: an open dialog treats a press or focus outside itself as a request to close.
  return <div className="app-toasts" aria-live="polite" onPointerDown={event => event.stopPropagation()}>{items.map(entry => <ToastItem key={entry.id} {...entry} />)}</div>
}
