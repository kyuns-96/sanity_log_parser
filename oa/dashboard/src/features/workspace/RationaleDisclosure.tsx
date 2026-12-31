import { useEffect, useId, useState } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import './workspace-addons.css'
import { Trans, useTranslation } from 'react-i18next'
import { dataText } from '@/lib/dataText'

export default function RationaleDisclosure({ label, reason, summary }: { label: string; reason: string; summary?: string }) {
  const { t } = useTranslation()
  const id = useId()
  const [expanded, setExpanded] = useState(false)
  useEffect(() => setExpanded(false), [label, reason, summary])
  const normalized = reason.replace(/\s+/gu, ' ').trim()
  const firstSentence = normalized.match(/^.*?[.!?](?=\s|$)/u)?.[0] || normalized
  const excerpt = Array.from(firstSentence)
  const shortSummary = summary?.trim() || `${excerpt.slice(0, 120).join('')}${excerpt.length > 120 ? '…' : ''}`
  return <div className="ws-rationale-readout">
    <div className="ws-rationale-summary" aria-label={t('{{label}} 요약', { label })}><span>{summary?.trim() ? t('핵심 요약') : t('기존 근거 발췌')}</span><p>{shortSummary || t('아직 작성된 근거가 없습니다.')}</p></div>
    <Button className="ws-rationale-toggle" type="button" size="sm" variant="outline" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(value => !value)}><Trans t={t} i18nKey="상세 {{label}} {{expanded}}<detail />" values={{ label, expanded: expanded ? t('접기') : t('보기') }} components={{ detail: <>{expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}</> }} /></Button>
    <div className="ws-rationale-full" id={id} hidden={!expanded}><p className="ws-rationale-text">{dataText(reason)}</p></div>
  </div>
}
