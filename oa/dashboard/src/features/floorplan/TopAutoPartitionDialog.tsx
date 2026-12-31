import { useState } from 'react'
import { CheckCircle2, Layers, Play, RefreshCw, Sparkles, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Badge } from '@/components/ui/badge'
import {
  runTopAutoPartition,
  type AutoPlacementCandidate,
  type AutoPlacementJobResult,
} from './autoPlacementApi'
import type { TopBusLink, TopSubblockEntry } from './topFloorplan'
import { useTranslation } from 'react-i18next'
import { dataText } from '@/lib/dataText'

interface TopAutoPartitionDialogProps {
  open: boolean
  onClose: () => void
  projectId: string
  dieWidthUm: number
  dieHeightUm: number
  subblocks: readonly TopSubblockEntry[]
  busLinks: readonly TopBusLink[]
  baseFpVersionId?: string | null
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>
  lastResult: AutoPlacementJobResult | null
  onResultChange: (res: AutoPlacementJobResult | null) => void
  onApplyCandidate: (cand: AutoPlacementCandidate) => void
}

export function TopAutoPartitionDialog({
  open,
  onClose,
  projectId,
  dieWidthUm,
  dieHeightUm,
  subblocks,
  busLinks,
  baseFpVersionId,
  authRequest,
  lastResult,
  onResultChange,
  onApplyCandidate,
}: TopAutoPartitionDialogProps) {
  const { t } = useTranslation()
  const [targetCount, setTargetCount] = useState(() => Math.max(2, Math.min(8, subblocks.length || 4)))
  const [targetUtil, setTargetUtil] = useState(0.68)
  const [channelUm, setChannelUm] = useState(20)
  const [wispBeta, setWispBeta] = useState(0.95)
  const [running, setRunning] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const candidates = lastResult?.candidates ?? []

  async function handleRun() {
    setErr(null)
    setRunning(true)
    try {
      const res = await runTopAutoPartition(authRequest, projectId, {
        base_fp_version_id: baseFpVersionId || null,
        die_width_um: dieWidthUm,
        die_height_um: dieHeightUm,
        subblocks: subblocks.map(sb => ({
          name: sb.inst_name || sb.bound_block_name || sb.master,
          width_um: sb.width,
          height_um: sb.height,
          area_um2: sb.width * sb.height,
        })),
        bus_links: busLinks.map(bl => ({
          src_block: bl.src_inst,
          dst_block: bl.dst_inst,
          bit_width: bl.bit_width || 32,
        })),
        target_subblock_count: targetCount,
        target_util: targetUtil,
        channel_um: channelUm,
        wisp_alpha: Math.max(0, Math.round((1 - wispBeta) * 100) / 100),
        wisp_beta: wispBeta,
        candidate_count: 3,
      })
      onResultChange(res)
      if (res.candidates?.length) setSelectedId(res.candidates[0].candidate_id)
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('TOP 자동 파티셔닝 실행 실패'))
    } finally {
      setRunning(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose() }}>
      <DialogContent className="fp-ap-modal" showCloseButton={false} aria-describedby={undefined}>
        <header className="fp-ap-header">
          <div className="fp-ap-title">
            <Layers size={15} />
            <DialogTitle asChild><span>TOP Sub-block Partitioning & L-Shape Shaping (TritonPart · RPolyPlan · WISP)</span></DialogTitle>
          </div>
          <button type="button" className="fp-ap-icon-btn" aria-label={t('닫기')} onClick={onClose}><X size={15} /></button>
        </header>

        <div className="fp-ap-modal-body">
          {err && <div className="fp-ap-alert is-error">{err}</div>}
          <div className="fp-ap-form-grid">
            <label>
              <span>{t('목표 Sub-block 수')}</span>
              <input type="number" min={2} max={16} value={targetCount} onChange={e => setTargetCount(Number(e.target.value) || 4)} />
            </label>
            <label>
              <span>{t('목표 Util')}</span>
              <input type="number" step={0.05} min={0.3} max={0.95} value={targetUtil} onChange={e => setTargetUtil(Number(e.target.value) || 0.68)} />
            </label>
            <label>
              <span>{t('Top 채널 폭 (µm)')}</span>
              <input type="number" step={2} min={4} max={100} value={channelUm} onChange={e => setChannelUm(Number(e.target.value) || 20)} />
            </label>
            <label>
              <span>{t('WISP 여백 가중치 (β)')}</span>
              <input type="number" step={0.05} min={0.1} max={1.0} value={wispBeta} onChange={e => setWispBeta(Number(e.target.value) || 0.95)} />
            </label>
          </div>

          <div className="fp-ap-run-row">
            <Button size="sm" disabled={running} onClick={handleRun}>
              {running ? <RefreshCw size={13} className="animate-spin" /> : <Play size={13} />}
              {t('Rust 자동 분할 · Shaping 실행')}
            </Button>
            <span className="fp-ap-progress">
              {t('Die {{dieWidthUm}}×{{dieHeightUm}}µm · 현재 블록 {{subblockCount}}개 · 버스 {{busLinkCount}}개', { dieWidthUm: Math.round(dieWidthUm), dieHeightUm: Math.round(dieHeightUm), subblockCount: subblocks.length, busLinkCount: busLinks.length })}
            </span>
          </div>

          {candidates.length > 0 && (
            <div className="fp-ap-top-cand-grid">
              {candidates.map(cand => {
                const isSel = cand.candidate_id === (selectedId || candidates[0]?.candidate_id)
                const lCnt = cand.sub_block_polygons.filter(s => s.is_rectilinear_l).length
                return (
                  <div
                    key={cand.candidate_id}
                    className={`fp-ap-cand-card${isSel ? ' is-selected' : ''}`}
                    onClick={() => setSelectedId(cand.candidate_id)}
                  >
                    <div className="fp-ap-cand-head">
                      <b><Sparkles size={12} /> {dataText(cand.label)}</b>
                      <Badge variant="secondary">{t('{{subBlockPolygonCount}}블록 · L자 {{count}}개', { subBlockPolygonCount: cand.sub_block_polygons.length, count: lCnt })}</Badge>
                    </div>
                    <div className="fp-ap-proxy-row">
                      <span><CheckCircle2 size={11} /> {t('여백 재활용')} <b>{cand.proxy_metrics.recycled_area_pct.toFixed(1)}%</b></span>
                      <span>Bus WL <b>{Math.round(cand.proxy_metrics.manhattan_bus_wl_um).toLocaleString()}µm</b></span>
                    </div>
                    <p className="fp-ap-rationale">{dataText(cand.rationale_summary)}</p>
                    <div className="fp-ap-cand-actions">
                      <Button
                        size="sm"
                        onClick={e => {
                          e.stopPropagation()
                          onApplyCandidate(cand)
                          onClose()
                        }}
                      >
                        {t('TOP 캔버스에 적용')}
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
