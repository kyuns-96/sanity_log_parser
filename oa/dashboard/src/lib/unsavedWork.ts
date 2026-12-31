/** Work that exists only on screen. Anything that would replace it asks first. */
import i18n from '@/lib/i18n'

export interface UnsavedWork {
  /** What would be lost, as the user knows it. */
  label: string
  /** The project and block it belongs to; opening another one in the Floorplan page replaces it. */
  scope: { projectId: string; blockId: string }
  /** Omitted when it cannot be saved from here, such as without write permission. */
  save?: () => Promise<void>
  saveLabel?: string
  /** What `save` leaves out. */
  note?: string
  discard: () => void
}

export interface UnsavedPrompt {
  keys: string[]
  items: UnsavedWork[]
}

/** Shown where a command asked for a switch that is waiting on the dialog. */
export const unsavedSwitchNotice = () => i18n.t('저장하지 않은 변경이 있어 확인 창을 열었습니다. 답한 뒤 전환됩니다.')

const works = new Map<string, UnsavedWork>()
const listeners = new Set<() => void>()
let prompt: UnsavedPrompt | null = null
let settle: ((proceed: boolean) => void) | null = null

function setPrompt(next: UnsavedPrompt | null) {
  prompt = next
  listeners.forEach(listener => listener())
}

export function setUnsavedWork(key: string, work: UnsavedWork | null) {
  if (work) works.set(key, work)
  else works.delete(key)
}

export function clearUnsavedWork() {
  works.clear()
  answerUnsavedPrompt(false)
}

export const hasUnsavedWork = () => works.size > 0

/** Work replaced by opening this project and block in the Floorplan page. */
export function unsavedWorkOutside(projectId: string, blockId: string): string[] {
  return [...works].filter(([, { scope }]) => scope.projectId !== projectId || scope.blockId !== blockId).map(([key]) => key)
}

export function confirmUnsavedWork(keys: string[] = [...works.keys()]): Promise<boolean> {
  const affected = keys.filter(key => works.has(key))
  if (!affected.length) return Promise.resolve(true)
  settle?.(false)
  return new Promise(resolve => {
    settle = resolve
    setPrompt({ keys: affected, items: affected.map(key => works.get(key)!) })
  })
}

/** Runs now and returns true when nothing would be lost; otherwise asks first and returns false. */
export function runAfterUnsavedCheck(run: () => void, keys?: string[]): boolean {
  if (!(keys ?? [...works.keys()]).some(key => works.has(key))) {
    run()
    return true
  }
  void confirmUnsavedWork(keys).then(proceed => { if (proceed) run() })
  return false
}

export function answerUnsavedPrompt(proceed: boolean) {
  const resolve = settle
  settle = null
  if (prompt) setPrompt(null)
  resolve?.(proceed)
}

export async function saveUnsavedWork(keys: string[]) {
  for (const key of keys) await works.get(key)?.save?.()
}

export function discardUnsavedWork(keys: string[]) {
  for (const key of keys) {
    works.get(key)?.discard()
    works.delete(key)
  }
}

export function subscribeUnsavedPrompt(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export const currentUnsavedPrompt = () => prompt
