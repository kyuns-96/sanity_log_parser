import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, Check, ClipboardCopy, Copy, Tag } from 'lucide-react'

export interface InstanceCopyMenuTarget {
  /** Full hierarchical instance path (e.g. `u_top/u_sub/u_alu/u_reg_0`). */
  fullPath: string
  /** Optional explicit leaf instance name; derived from `fullPath` if omitted. */
  leafName?: string
  /** Hierarchy separator used when deriving leaf name (defaults to `'/'`). */
  separator?: string
  /** Optional short badge shown in the menu header (e.g. `MOD`, `FF`, `SRAM`). */
  badge?: string
}

export interface InstanceCopyMenuState extends InstanceCopyMenuTarget {
  clientX: number
  clientY: number
}

interface CopyToastState {
  id: number
  ownerId: string
  ok: boolean
  kindLabel: string
  copiedText: string
}

const TOAST_DURATION_MS = 2200
let nextToastSeq = 1
let activeToast: CopyToastState | null = null
let activeToastTimer: number | null = null
const toastListeners = new Set<() => void>()

function emitToastChange() {
  for (const listener of toastListeners) listener()
}

function subscribeToast(listener: () => void) {
  toastListeners.add(listener)
  return () => {
    toastListeners.delete(listener)
  }
}

function getToastSnapshot() {
  return activeToast
}

function showCopyToast(ownerId: string, ok: boolean, kindLabel: string, copiedText: string) {
  if (activeToastTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(activeToastTimer)
    activeToastTimer = null
  }
  const id = nextToastSeq++
  activeToast = { id, ownerId, ok, kindLabel, copiedText }
  emitToastChange()
  if (typeof window !== 'undefined') {
    activeToastTimer = window.setTimeout(() => {
      if (activeToast?.id === id) {
        activeToast = null
        activeToastTimer = null
        emitToastChange()
      }
    }, TOAST_DURATION_MS)
  }
}

function dismissCopyToast(id?: number) {
  if (!activeToast) return
  if (id !== undefined && activeToast.id !== id) return
  if (activeToastTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(activeToastTimer)
    activeToastTimer = null
  }
  activeToast = null
  emitToastChange()
}

/**
 * Extract the trailing (leaf) instance name from a hierarchical path.
 * Preserves an explicit `leafName` when supplied.
 */
export function extractLastInstanceName(
  fullPath: string,
  explicitLeafName?: string,
  separator = '/',
): string {
  const explicit = explicitLeafName?.trim()
  if (explicit) return explicit
  const trimmed = fullPath.trim()
  if (!trimmed) return ''
  const sep = separator || '/'
  const normalized =
    trimmed.length > sep.length && trimmed.endsWith(sep)
      ? trimmed.slice(0, -sep.length)
      : trimmed
  const idx = normalized.lastIndexOf(sep)
  return idx >= 0 ? normalized.slice(idx + sep.length) : normalized
}

/**
 * Copy plain text to the system clipboard with an automatic DOM `execCommand('copy')`
 * fallback for internal HTTP (non-secure context) deployments where `navigator.clipboard`
 * is unavailable or restricted.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback below.
    }
  }
  if (typeof document === 'undefined' || !document.body) return false
  const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.setAttribute('aria-hidden', 'true')
  ta.style.position = 'fixed'
  ta.style.top = '0'
  ta.style.left = '-9999px'
  ta.style.opacity = '0'
  ta.style.pointerEvents = 'none'
  document.body.appendChild(ta)
  let ok = false
  try {
    ta.focus({ preventScroll: true })
    ta.select()
    ta.setSelectionRange(0, text.length)
    ok = document.execCommand('copy')
  } catch {
    ok = false
  } finally {
    document.body.removeChild(ta)
    if (prevActive && prevActive.isConnected) {
      try {
        prevActive.focus({ preventScroll: true })
      } catch {
        // Ignore focus restoration failure.
      }
    }
  }
  return ok
}

interface InstanceCopyContextMenuProps {
  menu: InstanceCopyMenuState | null
  toast: CopyToastState | null
  onClose: () => void
  onCopy: (text: string, kindLabel: string) => void
  onDismissToast: (id: number) => void
}

function InstanceCopyContextMenu({
  menu,
  toast,
  onClose,
  onCopy,
  onDismissToast,
}: InstanceCopyContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>(() => ({
    left: menu?.clientX ?? 0,
    top: menu?.clientY ?? 0,
  }))

  useLayoutEffect(() => {
    if (!menu) return
    const pad = 10
    const el = menuRef.current
    const mw = el?.offsetWidth || 284
    const mh = el?.offsetHeight || 168
    const maxL = Math.max(pad, window.innerWidth - mw - pad)
    const maxT = Math.max(pad, window.innerHeight - mh - pad)
    setPos({
      left: Math.max(pad, Math.min(maxL, menu.clientX + 2)),
      top: Math.max(pad, Math.min(maxT, menu.clientY + 2)),
    })
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current?.contains(e.target as Node | null)) return
      onClose()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    const onScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node | null)) return
      onClose()
    }
    const onResize = () => onClose()
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [menu, onClose])

  const leafName = menu ? extractLastInstanceName(menu.fullPath, menu.leafName, menu.separator) : ''
  const isTopLevel = Boolean(menu && leafName === menu.fullPath)

  const menuNode = menu ? (
    <div
      ref={menuRef}
      className="fp-ctx-menu fp-inst-copy-menu"
      role="menu"
      aria-label={`${leafName} 이름 복사 메뉴`}
      data-testid="instance-copy-context-menu"
      data-fp-instance-ctx-menu="true"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onContextMenu={e => e.preventDefault()}
    >
      <div className="fp-ctx-menu-head">
        <div className="fp-ctx-macro-title-row">
          <strong title={leafName}>{leafName}</strong>
          {menu.badge && <span className="fp-ctx-macro-badge">{menu.badge}</span>}
        </div>
        <span className="fp-inst-copy-head-path" title={menu.fullPath}>
          {isTopLevel ? '최상위 인스턴스' : menu.fullPath}
        </span>
      </div>

      <button
        type="button"
        role="menuitem"
        className="fp-ctx-item fp-ctx-copy-item"
        data-testid="instance-copy-full-hierarchy"
        title={`전체 계층 경로 복사:\n${menu.fullPath}`}
        onClick={() => onCopy(menu.fullPath, 'Full Hierarchy')}
      >
        <Copy size={14} aria-hidden="true" />
        <span className="fp-ctx-copy-item-body">
          <span className="fp-ctx-copy-item-title">Full Hierarchy 복사</span>
          <code className="fp-ctx-copy-item-preview">{menu.fullPath}</code>
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        className="fp-ctx-item fp-ctx-copy-item"
        data-testid="instance-copy-leaf-name"
        title={`마지막 Instance Name 복사:\n${leafName}`}
        onClick={() => onCopy(leafName, '마지막 Instance Name')}
      >
        {isTopLevel ? <Tag size={14} aria-hidden="true" /> : <ClipboardCopy size={14} aria-hidden="true" />}
        <span className="fp-ctx-copy-item-body">
          <span className="fp-ctx-copy-item-title">마지막 Instance Name 복사</span>
          <code className="fp-ctx-copy-item-preview">{leafName}</code>
        </span>
      </button>
    </div>
  ) : null

  const toastNode = toast ? (
    <div
      className={`fp-inst-copy-toast${toast.ok ? '' : ' is-error'}`}
      role="status"
      aria-live="polite"
      data-testid="instance-copy-toast"
      onClick={() => onDismissToast(toast.id)}
      title={toast.ok ? `${toast.kindLabel} 복사됨: ${toast.copiedText}` : '클립보드 복사 실패'}
    >
      {toast.ok ? (
        <Check size={13} strokeWidth={2.5} aria-hidden="true" />
      ) : (
        <AlertCircle size={13} aria-hidden="true" />
      )}
      <span className="fp-inst-copy-toast-label">
        {toast.ok ? `${toast.kindLabel} 복사됨` : '클립보드 복사 실패'}
      </span>
      {toast.ok && <code className="fp-inst-copy-toast-val">{toast.copiedText}</code>}
    </div>
  ) : null

  if (!menuNode && !toastNode) return null
  const content = (
    <>
      {menuNode}
      {toastNode}
    </>
  )
  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}

/**
 * Reusable hook that wires a right-click context menu for copying an instance's
 * full hierarchical path or trailing leaf instance name, plus a single global toast.
 */
export function useInstanceCopyMenu() {
  const ownerId = useId()
  const [menu, setMenu] = useState<InstanceCopyMenuState | null>(null)
  const globalToast = useSyncExternalStore(subscribeToast, getToastSnapshot, () => null)
  const ownedToast = globalToast && globalToast.ownerId === ownerId ? globalToast : null

  const closeMenu = useCallback(() => {
    setMenu(null)
  }, [])

  const openMenu = useCallback((e: ReactMouseEvent, target: InstanceCopyMenuTarget) => {
    const cleanPath = target.fullPath.trim()
    if (!cleanPath) return
    e.preventDefault()
    e.stopPropagation()
    setMenu({
      ...target,
      fullPath: cleanPath,
      clientX: e.clientX,
      clientY: e.clientY,
    })
  }, [])

  const handleCopy = useCallback(
    (text: string, kindLabel: string) => {
      setMenu(null)
      void copyTextToClipboard(text).then(ok => {
        showCopyToast(ownerId, ok, kindLabel, text)
      })
    },
    [ownerId],
  )

  const portalNode = useMemo(
    () => (
      <InstanceCopyContextMenu
        menu={menu}
        toast={ownedToast}
        onClose={closeMenu}
        onCopy={handleCopy}
        onDismissToast={dismissCopyToast}
      />
    ),
    [menu, ownedToast, closeMenu, handleCopy],
  )

  return {
    isOpen: menu !== null,
    openMenu,
    closeMenu,
    portalNode,
  }
}
