import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Clock, Cpu, RefreshCw, SlidersHorizontal, Upload } from 'lucide-react'
import { useAtlas } from '@/features/atlas/atlasContext'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { decodeDatimPack } from './timingBinaryPack'
import { buildDemoSdcSnippets, buildDemoTimingWorkspace } from './timingDemo'
import { TimingQorMatrix } from './TimingQorMatrix'
import { TimingEndpointsAndTrace } from './TimingEndpointsAndTrace'
import { TimingTrendCompare } from './TimingTrendCompare'
import { TimingSpecDialog, TimingUploadDialog } from './TimingDialogs'
import type {
  DecodedTimingEndpoint,
  DecodedTimingPack,
  TimingCheckType,
  TimingSdcSnippet,
  TimingSpec,
  TimingVersionDetail,
  TimingWorkspaceResponse,
} from './types'
import './timing.css'

type TimingTab = 'qor' | 'endpoints' | 'trend'

export default function TimingPage() {
  const atlas = useAtlas()!
  const auth = useDashboardAuth(true)
  const projects = atlas.catalog?.projects || []

  const [projectId, setProjectId] = useState(() => atlas.scope.projectId || projects[0]?.id || '')
  useEffect(() => {
    if (atlas.scope.projectId) setProjectId(atlas.scope.projectId)
  }, [atlas.scope.projectId])
  useEffect(() => {
    if (!projectId && projects[0]) setProjectId(projects[0].id)
  }, [projects, projectId])

  const project = projects.find(p => p.id === projectId)
  const areaProjectId = project?.area_id || ''

  const [workspace, setWorkspace] = useState<TimingWorkspaceResponse | null>(null)
  const [selectedBlockId, setSelectedBlockId] = useState('')
  const [selectedVersionId, setSelectedVersionId] = useState('')
  const [baselineVersionId, setBaselineVersionId] = useState('')
  const [detail, setDetail] = useState<TimingVersionDetail | null>(null)
  const [activeTab, setActiveTab] = useState<TimingTab>('qor')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const [epJumpFilter, setEpJumpFilter] = useState<{ scenario?: string; checkType?: TimingCheckType | 'all'; pathGroup?: string }>({})
  const [specDialogOpen, setSpecDialogOpen] = useState(false)
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false)

  // Client-side decoded DATIM1 cache keyed by artifact_id (zero OA server re-fetch!)
  const packCacheRef = useRef<Map<string, DecodedTimingPack>>(new Map())
  const [currentPack, setCurrentPack] = useState<DecodedTimingPack | null>(null)
  const [baselinePack, setBaselinePack] = useState<DecodedTimingPack | null>(null)
  const [packLoading, setPackLoading] = useState(false)
  const [packError, setPackError] = useState('')

  const demoBundle = useMemo(() => (atlas.demo ? buildDemoTimingWorkspace() : null), [atlas.demo])

  const loadWorkspace = useCallback(async () => {
    if (atlas.demo && demoBundle) {
      setWorkspace(demoBundle.workspace)
      setError('')
      return
    }
    if (!areaProjectId) {
      setWorkspace(null)
      setDetail(null)
      return
    }
    setLoading(true)
    setError('')
    try {
      const data = await auth.request<TimingWorkspaceResponse>(
        `/api/timing/workspace?project_id=${encodeURIComponent(areaProjectId)}`,
      )
      setWorkspace(data)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Timing 워크스페이스를 불러오지 못했습니다.')
    } finally {
      setLoading(false)
    }
  }, [atlas.demo, demoBundle, areaProjectId, auth.request])

  useEffect(() => {
    void loadWorkspace()
  }, [loadWorkspace])

  const blockVersions = useMemo(() => {
    if (!workspace) return []
    if (!selectedBlockId) return workspace.versions
    return workspace.versions.filter(v => v.block_id === selectedBlockId)
  }, [workspace, selectedBlockId])

  useEffect(() => {
    if (!workspace) return
    if (!selectedBlockId || !workspace.blocks.some(b => b.id === selectedBlockId)) {
      setSelectedBlockId(workspace.blocks[0]?.id || '')
    }
  }, [workspace, selectedBlockId])

  useEffect(() => {
    if (!blockVersions.length) {
      setSelectedVersionId('')
      setBaselineVersionId('')
      setDetail(null)
      return
    }
    if (!blockVersions.some(v => v.id === selectedVersionId)) {
      const latest = blockVersions[blockVersions.length - 1]
      setSelectedVersionId(latest.id)
      const prev = blockVersions.length >= 2 ? blockVersions[blockVersions.length - 2] : null
      setBaselineVersionId(prev?.id || '')
    }
  }, [blockVersions, selectedVersionId])

  useEffect(() => {
    if (!selectedVersionId) {
      setDetail(null)
      return
    }
    if (atlas.demo && demoBundle) {
      setDetail(demoBundle.detailsById[selectedVersionId] || null)
      return
    }
    let cancelled = false
    setLoading(true)
    void auth.request<TimingVersionDetail>(`/api/timing/versions/${encodeURIComponent(selectedVersionId)}`)
      .then(res => { if (!cancelled) setDetail(res) })
      .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : '버전 상세 조회 실패') })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [selectedVersionId, atlas.demo, demoBundle, auth.request])

  const loadPackByArtifactId = useCallback(async (artifactId: string): Promise<DecodedTimingPack> => {
    const cached = packCacheRef.current.get(artifactId)
    if (cached) return cached
    if (atlas.demo && demoBundle && demoBundle.packsByArtifactId[artifactId]) {
      const p = demoBundle.packsByArtifactId[artifactId]
      packCacheRef.current.set(artifactId, p)
      return p
    }
    const blob = await auth.request<Blob>(`/api/timing/artifacts/${encodeURIComponent(artifactId)}/content`, undefined, 'blob')
    const buf = await blob.arrayBuffer()
    const decoded = await decodeDatimPack(buf)
    packCacheRef.current.set(artifactId, decoded)
    return decoded
  }, [atlas.demo, demoBundle, auth.request])

  // Load current version's DATIM1 pack when endpoints or trend tab is active
  useEffect(() => {
    const artId = detail?.timing_pack?.artifact_id
    if (!artId) {
      setCurrentPack(null)
      setPackError('')
      return
    }
    if (activeTab === 'qor') return
    let cancelled = false
    setPackLoading(true)
    setPackError('')
    void loadPackByArtifactId(artId)
      .then(p => { if (!cancelled) setCurrentPack(p) })
      .catch(e => { if (!cancelled) setPackError(e instanceof Error ? e.message : 'DATIM1 해제 실패') })
      .finally(() => { if (!cancelled) setPackLoading(false) })
    return () => { cancelled = true }
  }, [detail?.timing_pack?.artifact_id, activeTab, loadPackByArtifactId])

  // Load baseline version's DATIM1 pack on trend tab for client-side ECO diff
  useEffect(() => {
    if (activeTab !== 'trend' || !baselineVersionId) {
      setBaselinePack(null)
      return
    }
    const baseVer = blockVersions.find(v => v.id === baselineVersionId)
    const baseArtId = baseVer?.timing_pack?.artifact_id
    if (!baseArtId) {
      setBaselinePack(null)
      return
    }
    let cancelled = false
    void loadPackByArtifactId(baseArtId)
      .then(p => { if (!cancelled) setBaselinePack(p) })
      .catch(() => { if (!cancelled) setBaselinePack(null) })
    return () => { cancelled = true }
  }, [activeTab, baselineVersionId, blockVersions, loadPackByArtifactId])

  const selectedBlock = workspace?.blocks.find(b => b.id === selectedBlockId)
  const blockSpec = selectedBlockId ? workspace?.specs[selectedBlockId]?.spec ?? null : null

  async function handleSaveSpec(spec: TimingSpec) {
    if (atlas.demo) {
      if (workspace && selectedBlockId) {
        setWorkspace({
          ...workspace,
          specs: {
            ...workspace.specs,
            [selectedBlockId]: { id: 'demo-spec', block_id: selectedBlockId, revision: 2, spec },
          },
        })
      }
      return
    }
    if (!areaProjectId || !selectedBlockId) return
    await auth.request(`/api/timing/projects/${encodeURIComponent(areaProjectId)}/blocks/${encodeURIComponent(selectedBlockId)}/spec`, {
      method: 'POST',
      body: JSON.stringify(spec),
    })
    await loadWorkspace()
  }

  async function handleWebUpload(payload: {
    net_ver: string
    revision: string
    layout: 'PRE' | 'POST'
    eco_num: string
    tool_name: string
    time_unit: 'ps' | 'ns'
    scenario: string
    qor_csv?: string
    timing_report_text?: string
  }) {
    if (atlas.demo) {
      throw new Error('합성 데모 모드에서는 DB 업로드를 지원하지 않습니다. 실제 환경에서 사용하세요.')
    }
    if (!areaProjectId || !project || !selectedBlock) return
    await auth.request(`/api/timing/projects/${encodeURIComponent(areaProjectId)}/web-upload`, {
      method: 'POST',
      body: JSON.stringify({
        project: project.name,
        block: selectedBlock.name,
        register_version: true,
        ...payload,
      }),
    })
    await loadWorkspace()
  }

  async function handleLookupSdc(ep: DecodedTimingEndpoint): Promise<{ available: boolean; snippets: TimingSdcSnippet[]; reason?: string }> {
    if (atlas.demo) {
      return { available: true, snippets: buildDemoSdcSnippets(ep) }
    }
    if (!detail) return { available: false, snippets: [] }
    return auth.request(`/api/timing/versions/${encodeURIComponent(detail.id)}/sdc-snippets`, {
      method: 'POST',
      body: JSON.stringify({
        startpoint: ep.startpoint,
        endpoint: ep.endpoint,
        launch_clock: ep.launch_clock,
        capture_clock: ep.capture_clock,
        path_group: ep.path_group,
      }),
    })
  }

  const kpi = detail?.kpi

  return (
    <main className="tm-page" id="atlas-content">
      <header className="tm-topbar">
        <div className="tm-title-group">
          <div className="tm-title-row">
            <h1><Clock size={20} /> Timing · STA 분석</h1>
            {atlas.demo && <Badge variant="secondary">합성 데모 · 5단계 MCMM</Badge>}
            {detail?.timing_pack && (
              <Badge variant="outline" title="DATIM1 압축 바이너리 팩 · 브라우저 로컬 해제">
                DATIM1 {(detail.timing_pack.compressed_bytes / 1024).toFixed(1)} KB ({detail.timing_pack.endpoint_count.toLocaleString()} EP / {detail.timing_pack.trace_count} Trace)
              </Badge>
            )}
          </div>
          <p className="tm-muted">
            MCMM QoR · 위반 엔드포인트 · Stage Delay Breakdown · ECO Diff · SDC 연계를 OA 부하 없이 브라우저에서 분석합니다.
          </p>
        </div>

        <div className="tm-toolbar">
          {!atlas.demo && projects.length > 0 && (
            <select
              className="tm-select"
              aria-label="프로젝트 선택"
              value={projectId}
              onChange={e => setProjectId(e.target.value)}
            >
              {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
          {workspace && workspace.blocks.length > 0 && (
            <select
              className="tm-select"
              aria-label="블록 선택"
              value={selectedBlockId}
              onChange={e => setSelectedBlockId(e.target.value)}
            >
              {workspace.blocks.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          )}
          {blockVersions.length > 0 && (
            <select
              className="tm-select"
              aria-label="버전 · Stage 선택"
              value={selectedVersionId}
              onChange={e => setSelectedVersionId(e.target.value)}
            >
              {blockVersions.map(v => <option key={v.id} value={v.id}>{v.version_label}</option>)}
            </select>
          )}
          <Button variant="outline" size="sm" onClick={() => setSpecDialogOpen(true)} disabled={!selectedBlockId}>
            <SlidersHorizontal size={14} /> Spec 설정
          </Button>
          <Button variant="outline" size="sm" onClick={() => setUploadDialogOpen(true)}>
            <Upload size={14} /> 업로드 / CLI
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void loadWorkspace()} disabled={loading} aria-label="새로고침">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </Button>
        </div>
      </header>

      {error && <div className="tm-error-banner" role="alert">{error}</div>}

      {kpi && detail ? (
        <>
          <section className="tm-kpi-ribbon" aria-label="핵심 Timing KPI">
            <div className="tm-kpi-card">
              <span className="tm-kpi-lbl">Setup WNS / TNS</span>
              <strong className={(kpi.setup_wns_ps ?? 0) < -50 ? 'tm-val-crit' : (kpi.setup_wns_ps ?? 0) < 0 ? 'tm-val-warn' : 'tm-val-ok'}>
                {kpi.setup_wns_ps !== null ? `${kpi.setup_wns_ps.toFixed(1)} ps` : '—'}
              </strong>
              <small className="tm-muted">
                TNS {kpi.setup_tns_ps !== null ? `${kpi.setup_tns_ps.toFixed(0)} ps` : '—'} · NVP {kpi.setup_nvp.toLocaleString()}
              </small>
            </div>
            <div className="tm-kpi-card">
              <span className="tm-kpi-lbl">Hold WNS / NVP</span>
              <strong className={(kpi.hold_wns_ps ?? 0) < 0 ? 'tm-val-crit' : 'tm-val-ok'}>
                {kpi.hold_wns_ps !== null ? `${kpi.hold_wns_ps.toFixed(1)} ps` : '—'}
              </strong>
              <small className="tm-muted">
                TNS {kpi.hold_tns_ps !== null ? `${kpi.hold_tns_ps.toFixed(0)} ps` : '—'} · NVP {kpi.hold_nvp.toLocaleString()}
              </small>
            </div>
            <div className="tm-kpi-card">
              <span className="tm-kpi-lbl">유효 주파수 (Eff / Target)</span>
              <strong>
                {kpi.effective_freq_mhz ? `${kpi.effective_freq_mhz} MHz` : '—'}
              </strong>
              <small className="tm-muted">
                목표 {kpi.target_freq_mhz ? `${kpi.target_freq_mhz} MHz` : '미지정'} · {kpi.scenario_count} 시나리오
              </small>
            </div>
            <div className="tm-kpi-card">
              <span className="tm-kpi-lbl">DRV (Tran / Cap / FO / MPW)</span>
              <strong className={kpi.drv_total_count > 0 ? 'tm-val-warn' : 'tm-val-ok'}>
                {kpi.drv_total_count.toLocaleString()}건
              </strong>
              <small className="tm-muted">
                Tran {kpi.drv_tran_count} · Cap {kpi.drv_cap_count} · FO {kpi.drv_fanout_count} · MPW {kpi.mpw_count}
              </small>
            </div>
            <div className="tm-kpi-card">
              <span className="tm-kpi-lbl">목표 Spec 판정</span>
              <strong className={detail.spec_eval.status === 'PASS' ? 'tm-val-ok' : 'tm-val-crit'}>
                {detail.spec_eval.status === 'PASS' ? (
                  <span className="tm-inline-icon"><CheckCircle2 size={18} /> PASS</span>
                ) : (
                  <span className="tm-inline-icon"><AlertTriangle size={18} /> FAIL</span>
                )}
              </strong>
              <small className="tm-muted">
                {detail.tool_name} {detail.tool_version || ''} · 위반 항목 {detail.spec_eval.violations.length}건
              </small>
            </div>
          </section>

          <nav className="tm-tabs" aria-label="Timing 분석 탭">
            <button type="button" className={`tm-tab${activeTab === 'qor' ? ' is-active' : ''}`} onClick={() => setActiveTab('qor')}>
              QoR · 시나리오 매트릭스
            </button>
            <button type="button" className={`tm-tab${activeTab === 'endpoints' ? ' is-active' : ''}`} onClick={() => setActiveTab('endpoints')}>
              위반 엔드포인트 · Path Trace ({detail.timing_pack?.endpoint_count ?? 0})
            </button>
            <button type="button" className={`tm-tab${activeTab === 'trend' ? ' is-active' : ''}`} onClick={() => setActiveTab('trend')}>
              Stage · ECO 추이 &amp; PPA Diff ({blockVersions.length})
            </button>
          </nav>

          {activeTab === 'qor' && (
            <TimingQorMatrix
              detail={detail}
              onSelectScenarioGroup={(sc, ct, pg) => {
                setEpJumpFilter({ scenario: sc, checkType: ct, pathGroup: pg })
                setActiveTab('endpoints')
              }}
            />
          )}

          {activeTab === 'endpoints' && (
            <TimingEndpointsAndTrace
              pack={currentPack}
              loading={packLoading}
              error={packError}
              initialScenario={epJumpFilter.scenario}
              initialCheckType={epJumpFilter.checkType}
              initialPathGroup={epJumpFilter.pathGroup}
              onLookupSdc={handleLookupSdc}
            />
          )}

          {activeTab === 'trend' && (
            <TimingTrendCompare
              versions={blockVersions}
              currentId={selectedVersionId}
              baselineId={baselineVersionId}
              onSelectBaseline={setBaselineVersionId}
              currentPack={currentPack}
              baselinePack={baselinePack}
            />
          )}
        </>
      ) : (
        <section className="tm-card tm-empty-hero">
          <Cpu size={32} />
          <h2>아직 업로드된 Timing / STA 데이터가 없습니다</h2>
          <p className="tm-muted">
            VWP CLI(<code>bin/timing</code>)로 PrimeTime / Tempus / Innovus 리포트를 파싱·압축(<code>DATIM1</code>)해 올리거나, 상단 <b>업로드 / CLI</b> 버튼으로 테스트 데이터를 바로 등록할 수 있습니다.
          </p>
          <Button onClick={() => setUploadDialogOpen(true)}>
            <Upload size={15} /> Timing 업로드 안내 열기
          </Button>
        </section>
      )}

      <TimingSpecDialog
        open={specDialogOpen}
        onOpenChange={setSpecDialogOpen}
        blockName={selectedBlock?.name || ''}
        initialSpec={blockSpec}
        onSave={handleSaveSpec}
      />

      <TimingUploadDialog
        open={uploadDialogOpen}
        onOpenChange={setUploadDialogOpen}
        projectName={workspace?.project_name || project?.name || 'PROJECT'}
        blockName={selectedBlock?.name || 'BLOCK'}
        canWebUpload={Boolean(workspace?.can_write && !atlas.demo)}
        onWebUpload={handleWebUpload}
      />
    </main>
  )
}
