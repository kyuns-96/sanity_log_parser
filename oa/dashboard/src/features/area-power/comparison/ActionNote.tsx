import type { ReactNode } from 'react'

/** A one-line remark inside the action bar. The full sentence shows on pointing, and the bar keeps its height. */
export function ActionNote({ tone = 'info', title, children }: { tone?: 'info' | 'warn'; title?: string; children: ReactNode }) {
  return <span className={`action-note is-${tone}`} role="status" title={title}>{children}{title && <span className="sr-only"> · {title}</span>}</span>
}
