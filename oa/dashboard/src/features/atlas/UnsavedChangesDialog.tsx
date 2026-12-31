import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { StableLabel } from '@/components/ui/stable-label'
import { extractErrorMessage } from '@/lib/apiErrors'
import {
  answerUnsavedPrompt,
  currentUnsavedPrompt,
  discardUnsavedWork,
  hasUnsavedWork,
  saveUnsavedWork,
  subscribeUnsavedPrompt,
} from '@/lib/unsavedWork'
import { useTranslation } from 'react-i18next'

/** Asks once, for every screen, before unsaved work is replaced. */
export default function UnsavedChangesDialog() {
  const { t } = useTranslation()
  const prompt = useSyncExternalStore(subscribeUnsavedPrompt, currentUnsavedPrompt)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const preferredRef = useRef<HTMLButtonElement>(null)

  useEffect(() => setError(''), [prompt])
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (hasUnsavedWork()) event.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])

  if (!prompt) return null
  const canSave = prompt.items.some(item => item.save)
  const saveLabel = prompt.items.find(item => item.saveLabel)?.saveLabel ?? t('저장')
  const notes = prompt.items.flatMap(item => (item.note ? [item.note] : []))

  async function save() {
    setSaving(true)
    setError('')
    try {
      await saveUnsavedWork(prompt!.keys)
      discardUnsavedWork(prompt!.keys)
      answerUnsavedPrompt(true)
    } catch (cause) {
      setError(extractErrorMessage(cause, t('저장하지 못했습니다.')))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !saving) answerUnsavedPrompt(false) }}>
      <DialogContent
        role="alertdialog"
        className="sm:max-w-md"
        showCloseButton={false}
        onOpenAutoFocus={event => { event.preventDefault(); preferredRef.current?.focus() }}
        onInteractOutside={event => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{t('저장하지 않은 변경이 있습니다')}</DialogTitle>
          <DialogDescription>
            {t('지금 이동하면 {{items}} 변경이 사라집니다.', { items: prompt.items.map(item => item.label).join(', ') })}
          </DialogDescription>
        </DialogHeader>
        {notes.map(note => <p key={note} className="text-sm">{note}</p>)}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            className="mr-auto"
            disabled={saving}
            onClick={() => { discardUnsavedWork(prompt.keys); answerUnsavedPrompt(true) }}
          >
            {t('저장 안 함')}
          </Button>
          <Button ref={canSave ? undefined : preferredRef} variant="outline" disabled={saving} onClick={() => answerUnsavedPrompt(false)}>{t('취소')}</Button>
          {canSave && (
            <Button ref={preferredRef} disabled={saving} onClick={() => void save()}>
              <StableLabel reserve={t('저장 중…')}>{saving ? t('저장 중…') : saveLabel}</StableLabel>
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
