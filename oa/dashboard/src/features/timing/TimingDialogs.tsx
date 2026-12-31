import { useEffect, useState } from 'react'
import { Copy, Check } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { copyTextToClipboard } from '@/lib/clipboard'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { nsToPs, psToNs } from './timingUnits'
import type { TimingSpec } from './types'
import { useTranslation } from 'react-i18next'

export function TimingSpecDialog({
  open,
  onOpenChange,
  blockName,
  initialSpec,
  onSave,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  blockName: string
  initialSpec: TimingSpec | null
  onSave: (spec: TimingSpec) => Promise<void>
}) {
  const { t } = useTranslation()
  const [targetFreq, setTargetFreq] = useState(String(initialSpec?.target_freq_mhz ?? 1000))
  const [setupWns, setSetupWns] = useState(String(psToNs(initialSpec?.setup_wns_limit_ps ?? 0)))
  const [setupTns, setSetupTns] = useState(String(psToNs(initialSpec?.setup_tns_limit_ps ?? 0)))
  const [setupNvp, setSetupNvp] = useState(String(initialSpec?.setup_nvp_limit ?? 0))
  const [holdWns, setHoldWns] = useState(String(psToNs(initialSpec?.hold_wns_limit_ps ?? 0)))
  const [holdNvp, setHoldNvp] = useState(String(initialSpec?.hold_nvp_limit ?? 0))
  const [tranCnt, setTranCnt] = useState(String(initialSpec?.max_tran_limit_count ?? 0))
  const [capCnt, setCapCnt] = useState(String(initialSpec?.max_cap_limit_count ?? 0))
  const [notes, setNotes] = useState(initialSpec?.notes ?? '')
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    if (!open) return
    setTargetFreq(String(initialSpec?.target_freq_mhz ?? 1000))
    setSetupWns(String(psToNs(initialSpec?.setup_wns_limit_ps ?? 0)))
    setSetupTns(String(psToNs(initialSpec?.setup_tns_limit_ps ?? 0)))
    setSetupNvp(String(initialSpec?.setup_nvp_limit ?? 0))
    setHoldWns(String(psToNs(initialSpec?.hold_wns_limit_ps ?? 0)))
    setHoldNvp(String(initialSpec?.hold_nvp_limit ?? 0))
    setTranCnt(String(initialSpec?.max_tran_limit_count ?? 0))
    setCapCnt(String(initialSpec?.max_cap_limit_count ?? 0))
    setNotes(initialSpec?.notes ?? '')
    setErr('')
  }, [open, initialSpec])

  async function submit() {
    setSaving(true)
    setErr('')
    try {
      const freq = targetFreq.trim() ? Number(targetFreq) : null
      await onSave({
        target_freq_mhz: freq && freq > 0 ? freq : null,
        target_period_ps: freq && freq > 0 ? Math.round((1_000_000 / freq) * 100) / 100 : null,
        setup_wns_limit_ps: nsToPs(Number(setupWns) || 0),
        setup_tns_limit_ps: nsToPs(Number(setupTns) || 0),
        setup_nvp_limit: Math.max(0, Math.round(Number(setupNvp) || 0)),
        hold_wns_limit_ps: nsToPs(Number(holdWns) || 0),
        hold_tns_limit_ps: 0,
        hold_nvp_limit: Math.max(0, Math.round(Number(holdNvp) || 0)),
        max_tran_limit_count: Math.max(0, Math.round(Number(tranCnt) || 0)),
        max_cap_limit_count: Math.max(0, Math.round(Number(capCnt) || 0)),
        max_fanout_limit_count: 0,
        mpw_limit_count: 0,
        notes: notes.trim(),
      })
      onOpenChange(false)
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('Spec 저장에 실패했습니다.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('Timing 목표 Spec 설정 · {{blockName}}', { blockName })}</DialogTitle>
          <DialogDescription>{t('블록별 목표 주파수와 Setup/Hold/DRV 허용 한계를 저장합니다.')}</DialogDescription>
        </DialogHeader>
        <div className="tm-form-grid">
          <label><span>{t('목표 주파수 (MHz)')}</span><Input type="number" value={targetFreq} onChange={e => setTargetFreq(e.target.value)} /></label>
          <label><span>{t('Setup WNS 한계 (ns)')}</span><Input type="number" step="0.001" value={setupWns} onChange={e => setSetupWns(e.target.value)} /></label>
          <label><span>{t('Setup TNS 한계 (ns)')}</span><Input type="number" step="0.001" value={setupTns} onChange={e => setSetupTns(e.target.value)} /></label>
          <label><span>{t('Setup NVP 상한')}</span><Input type="number" value={setupNvp} onChange={e => setSetupNvp(e.target.value)} /></label>
          <label><span>{t('Hold WNS 한계 (ns)')}</span><Input type="number" step="0.001" value={holdWns} onChange={e => setHoldWns(e.target.value)} /></label>
          <label><span>{t('Hold NVP 상한')}</span><Input type="number" value={holdNvp} onChange={e => setHoldNvp(e.target.value)} /></label>
          <label><span>{t('Max Tran 위반 상한')}</span><Input type="number" value={tranCnt} onChange={e => setTranCnt(e.target.value)} /></label>
          <label><span>{t('Max Cap 위반 상한')}</span><Input type="number" value={capCnt} onChange={e => setCapCnt(e.target.value)} /></label>
        </div>
        <label className="tm-form-full">
          <span>{t('메모')}</span>
          <Textarea rows={2} value={notes} onChange={e => setNotes(e.target.value)} placeholder={t('예: ECO02 Signoff 기준')} />
        </label>
        {err && <p className="tm-val-crit tm-xs">{err}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t('취소')}</Button>
          <Button onClick={submit} disabled={saving}><StableLabel reserve={t('Spec 저장')}>{saving ? t('저장 중…') : t('Spec 저장')}</StableLabel></Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function TimingUploadDialog({
  open,
  onOpenChange,
  projectName,
  blockName,
  canWebUpload,
  onWebUpload,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectName: string
  blockName: string
  canWebUpload: boolean
  onWebUpload: (payload: {
    net_ver: string
    revision: string
    layout: 'PRE' | 'POST'
    eco_num: string
    tool_name: string
    time_unit: 'ps' | 'ns'
    scenario: string
    summary_csv?: string
    qor_csv?: string
    timing_report_text?: string
  }) => Promise<void>
}) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const [netVer, setNetVer] = useState('N01')
  const [rev, setRev] = useState('R1')
  const [layout, setLayout] = useState<'PRE' | 'POST'>('POST')
  const [ecoNum, setEcoNum] = useState('route')
  const [tool, setTool] = useState('primetime')
  const [unit, setUnit] = useState<'ps' | 'ns'>('ps')
  const [scenario, setScenario] = useState('func_ssg_0p675v_125c_cworst')
  const [summaryCsv, setSummaryCsv] = useState('')
  const [qorCsv, setQorCsv] = useState('')
  const [timingText, setTimingText] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const cliCmd = t('# 1) PrimeTime 세션 추출 (vwp/timing/export_atlas_sta.tcl)\n#    ATLAS_SESSION_LIST=./sessions.tsv ATLAS_OUT_DIR=./atlas_sta_out pt_shell -f vwp/timing/export_atlas_sta.tcl\n# 2) Rust 병렬 파싱 + 10개 대분류 Signoff 요약 + DATIM2 CAS 업로드\nbin/timing --project "{{projectName}}" --block "{{blockName}}" --net-ver {{netVer}} --revision {{rev}} --layout {{layout}} --eco-num {{ecoNum}} --register-version --tool {{tool}} --time-unit {{unit}} --sta-dir ./atlas_sta_out\n# (또는 사내 Signoff 요약 CSV/TSV 직접 업로드: --summary-csv ./signoff_summary.tsv)', { projectName, blockName, netVer, rev, layout, ecoNum, tool, unit })

  function copyCli() {
    void copyTextToClipboard(cliCmd).then(ok => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    })
  }

  async function submitWeb() {
    setBusy(true)
    setErr('')
    try {
      await onWebUpload({
        net_ver: netVer.trim(),
        revision: rev.trim(),
        layout,
        eco_num: ecoNum.trim(),
        tool_name: tool,
        time_unit: unit,
        scenario: scenario.trim() || 'default',
        summary_csv: summaryCsv.trim() || undefined,
        qor_csv: qorCsv.trim() || undefined,
        timing_report_text: timingText.trim() || undefined,
      })
      onOpenChange(false)
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('업로드에 실패했습니다.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="tm-upload-dialog">
        <DialogHeader>
          <DialogTitle>{t('Timing / STA 데이터 업로드')}</DialogTitle>
          <DialogDescription>{t('대용량 STA 리포트는 VWP CLI(`bin/timing`)로 `DATIM1` 압축 업로드를 권장합니다. 빠른 테스트는 아래 웹 붙여넣기도 가능합니다.')}</DialogDescription>
        </DialogHeader>

        <div className="tm-cli-box">
          <div className="tm-cli-head">
            <span>{t('VWP CLI 업로드 명령 (원본 리포트 현장 파싱 → DATIM1 압축)')}</span>
            <Button variant="outline" size="sm" onClick={copyCli}>
              {copied ? <><Check size={14} /> {t('복사됨')}</> : <><Copy size={14} /> {t('복사')}</>}
            </Button>
          </div>
          <pre className="tm-cli-pre">{cliCmd}</pre>
        </div>

        <div className="tm-form-grid">
          <label><span>NET_VER</span><Input value={netVer} onChange={e => setNetVer(e.target.value)} /></label>
          <label><span>Revision</span><Input value={rev} onChange={e => setRev(e.target.value)} /></label>
          <label>
            <span>Layout</span>
            <select className="tm-select" value={layout} onChange={e => setLayout(e.target.value as 'PRE' | 'POST')}>
              <option value="POST">POST</option>
              <option value="PRE">PRE</option>
            </select>
          </label>
          <label><span>Stage / ECO</span><Input value={ecoNum} onChange={e => setEcoNum(e.target.value)} /></label>
          <label>
            <span>STA Tool</span>
            <select className="tm-select" value={tool} onChange={e => setTool(e.target.value)}>
              <option value="primetime">PrimeTime</option>
              <option value="tempus">Tempus</option>
              <option value="innovus">Innovus</option>
              <option value="icc2">ICC2</option>
            </select>
          </label>
          <label>
            <span>{t('입력 리포트 단위')}</span>
            <select className="tm-select" value={unit} onChange={e => setUnit(e.target.value as 'ps' | 'ns')}>
              <option value="ps">{t('ps (리포트 기본 → ns 변환)')}</option>
              <option value="ns">ns</option>
            </select>
          </label>
        </div>

        <label className="tm-form-full">
          <span>{t('Signoff 요약표 CSV/TSV 붙여넣기 (선택: Mode, Corner × 10개 대분류 WNS/TNS/NVP + Total / Total(uniq))')}</span>
          <Textarea
            rows={4}
            value={summaryCsv}
            onChange={e => setSummaryCsv(e.target.value)}
            placeholder={'Mode,Corner,setup(io)_wns,setup(io)_tns,setup(io)_nvp,setup(r2r)_wns,setup(r2r)_tns,setup(r2r)_nvp,hold(io)_wns,hold(io)_tns,hold(io)_nvp,hold(r2r)_wns,hold(r2r)_tns,hold(r2r)_nvp,clk_mttv_wns,clk_mttv_tns,clk_mttv_nvp,data_mttv_wns,data_mttv_tns,data_mttv_nvp,max_cap_wns,max_cap_tns,max_cap_nvp,cpc_wns,cpc_tns,cpc_nvp,gnoise_wns,gnoise_tns,gnoise_nvp,min_pulse_wns,min_pulse_tns,min_pulse_nvp\nfunc,ss_0p67v_m40c_rcw,-0.012,-0.045,4,-0.038,-0.620,28,0,0,0,-0.005,-0.015,3,0,0,0,-0.014,-0.090,7,-0.004,-0.012,3,0,0,0,-0.010,-0.025,2,-0.006,-0.012,2\nTotal(uniq),,-0.012,-0.045,4,-0.038,-0.510,21,0,0,0,-0.005,-0.011,2,0,0,0,-0.014,-0.065,5,-0.004,-0.010,2,0,0,0,-0.010,-0.020,2,-0.006,-0.010,1'}
          />
        </label>
        <label className="tm-form-full">
          <span>{t('시나리오 이름')}</span>
          <Input value={scenario} onChange={e => setScenario(e.target.value)} />
        </label>
        <label className="tm-form-full">
          <span>{t('표준 QoR CSV 붙여넣기 (선택: scenario,check_type,path_group,wns_ns,tns_ns,nvp)')}</span>
          <Textarea rows={2} value={qorCsv} onChange={e => setQorCsv(e.target.value)} placeholder="scenario,check_type,path_group,wns_ns,tns_ns,nvp&#10;func_ssg,setup,reg2reg,-0.0425,-0.890,34" />
        </label>
        <label className="tm-form-full">
          <span>{t('PrimeTime / Tempus `report_timing` 텍스트 붙여넣기 (선택)')}</span>
          <Textarea rows={3} value={timingText} onChange={e => setTimingText(e.target.value)} placeholder="Startpoint: u_core/...&#10;Endpoint: u_core/...&#10;..." />
        </label>
        {err && <p className="tm-val-crit tm-xs">{err}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t('닫기')}</Button>
          <Button onClick={submitWeb} disabled={busy || !canWebUpload || (!summaryCsv.trim() && !qorCsv.trim() && !timingText.trim())}>
            <StableLabel reserve={t('웹 빠른 업로드')}>{busy ? t('업로드 중…') : t('웹 빠른 업로드')}</StableLabel>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
