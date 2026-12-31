import { useState } from 'react'
import { Activity } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import AIJobsDashboard from './AIJobsDashboard'
import { useTranslation } from 'react-i18next'

/** On-demand list of my recent AI jobs; polls only while the dialog is open. */
export default function AIJobsButton() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return <>
    <Button variant="outline" size="sm" onClick={() => setOpen(true)}><Activity size={14} />{t('내 AI 작업')}</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="ai-jobs-dialog sm:max-w-[min(1180px,calc(100%-4rem))]">
        <DialogHeader className="sr-only"><DialogTitle>{t('내 AI 작업')}</DialogTitle><DialogDescription>{t('내가 요청한 분류·판정 작업의 진행, 취소·재개·삭제와 VWP 작업자 연결 상태')}</DialogDescription></DialogHeader>
        {open && <AIJobsDashboard />}
      </DialogContent>
    </Dialog>
  </>
}
