import { useEffect, useState } from 'react'
import { Search, Star } from 'lucide-react'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { sortProjectBlocks, isProjectTopBlock } from '@/features/atlas/atlasContext'
import type { AtlasBlock, AtlasProject } from '@/features/atlas/atlasContext'
import { getStageSpec } from '../designSteps'
import { floorplanRequest } from '../floorplanApi'

type BlockData = {
  project_id: string
  block_id: string
  version_count: number
  net_ver: string | null
  step: string | null
  uploaded_at: string | null
}

type RecentBlock = { projectId: string; blockId: string }

const RECENT_LIMIT = 4
const recentKey = (userId: string) => `design-atlas:floorplan-recent:${userId}`

function readRecent(userId: string): RecentBlock[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(recentKey(userId)) || '[]')
    return Array.isArray(value) ? value.filter(row => row?.projectId && row?.blockId) : []
  } catch {
    return []
  }
}

export function rememberFloorplanBlock(userId: string, projectId: string, blockId: string) {
  const next = [{ projectId, blockId }, ...readRecent(userId).filter(row => row.projectId !== projectId || row.blockId !== blockId)]
  try {
    localStorage.setItem(recentKey(userId), JSON.stringify(next.slice(0, RECENT_LIMIT)))
  } catch {
    // Storage can be disabled.
  }
}

export function FloorplanLanding({ projects, focusProjectId, defaultProjectId, onOpen }: {
  projects: AtlasProject[]
  focusProjectId: string
  defaultProjectId: string | null
  onOpen: (project: AtlasProject, block: AtlasBlock) => void
}) {
  const auth = useDashboardAuth(true)
  const [query, setQuery] = useState('')
  const [data, setData] = useState<Map<string, BlockData> | null>(null)
  const [dataFailed, setDataFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    floorplanRequest<{ blocks: BlockData[] }>(auth.request, '/overview', undefined, controller.signal)
      .then(value => {
        if (controller.signal.aborted) return
        setData(new Map(value.blocks.map(row => [`${row.project_id}:${row.block_id}`, row])))
        setDataFailed(false)
      })
      .catch(() => { if (!controller.signal.aborted) setDataFailed(true) })
    return () => controller.abort()
  }, [auth.request])

  const dataOf = (project: AtlasProject, block: AtlasBlock) => data?.get(`${project.area_id}:${block.area_id}`)

  // The project already in scope leads, finished projects trail; the catalog order (starred first) holds otherwise.
  const rank = (project: AtlasProject) => project.id === focusProjectId ? 0 : project.status === 'completed' ? 2 : 1
  const needle = query.trim().toLowerCase()
  const rows = [...projects]
    .sort((a, b) => rank(a) - rank(b))
    .map(project => {
      const blocks = sortProjectBlocks(project, project.blocks)
      const matched = !needle || project.name.toLowerCase().includes(needle)
        ? blocks
        : blocks.filter(block => `${project.name} ${block.name}`.toLowerCase().includes(needle))
      // Blocks with something to show come first.
      return { project, blocks: [...matched].sort((a, b) => Number(!dataOf(project, a)) - Number(!dataOf(project, b))) }
    })
    .filter(row => !needle || row.blocks.length > 0 || row.project.name.toLowerCase().includes(needle))

  const recent = readRecent(auth.session?.user_id || '').flatMap(entry => {
    const project = projects.find(row => row.id === entry.projectId)
    const block = project?.blocks.find(row => row.id === entry.blockId)
    return project && block ? [{ project, block }] : []
  })

  const firstMatch = () => {
    const matches = rows.flatMap(row => row.blocks.map(block => ({ project: row.project, block })))
    return matches.find(match => dataOf(match.project, match.block)) || matches[0]
  }

  const tile = (project: AtlasProject, block: AtlasBlock, label: string) => {
    const info = dataOf(project, block)
    const summary = info
      ? [info.net_ver, info.step && getStageSpec(info.step).label].filter(Boolean).join(' · ') || '데이터 있음'
      : data ? '데이터 없음' : dataFailed ? '' : '확인 중…'
    return (
      <button
        key={`${project.id}:${block.id}`}
        type="button"
        className={`fp-landing-block${data && !info ? ' is-empty' : ''}`}
        title={info ? `버전 ${info.version_count}개${info.uploaded_at ? ` · 최근 업로드 ${new Date(info.uploaded_at).toLocaleDateString('ko-KR')}` : ''}` : undefined}
        onClick={() => onOpen(project, block)}
      >
        <span className="fp-landing-block-name">
          <strong>{label}</strong>
          {isProjectTopBlock(project, block) && <em>TOP</em>}
        </span>
        <span className="fp-landing-block-data">{summary}</span>
      </button>
    )
  }

  return (
    <section className="fp-landing" aria-labelledby="fp-landing-title">
      <header className="fp-landing-head">
        <h1 id="fp-landing-title">어느 블록을 볼까요?</h1>
        <form
          className="fp-landing-search"
          role="search"
          onSubmit={event => {
            event.preventDefault()
            const match = needle ? firstMatch() : undefined
            if (match) onOpen(match.project, match.block)
          }}
        >
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            aria-label="프로젝트 · 블록 검색"
            placeholder="프로젝트 또는 블록 이름 (Enter로 열기)"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
        </form>
      </header>

      {dataFailed && <p className="fp-landing-note" role="alert">Floorplan 데이터 현황을 불러오지 못했습니다. 블록은 그대로 열 수 있습니다.</p>}

      {!needle && recent.length > 0 && (
        <div className="fp-landing-row is-recent">
          <div className="fp-landing-project"><strong>최근 본 블록</strong></div>
          <div className="fp-landing-blocks">{recent.map(({ project, block }) => tile(project, block, `${project.name} › ${block.name}`))}</div>
        </div>
      )}

      {rows.map(({ project, blocks }) => (
        <div key={project.id} className="fp-landing-row" role="group" aria-label={project.name}>
          <div className="fp-landing-project">
            <strong>
              {project.id === defaultProjectId && <Star size={13} aria-label="기본 프로젝트" />}
              {project.name}
            </strong>
            <small>{[project.process, project.status === 'completed' && '완료'].filter(Boolean).join(' · ')}</small>
          </div>
          <div className="fp-landing-blocks">
            {blocks.map(block => tile(project, block, block.name))}
            {!blocks.length && <span className="fp-landing-note">등록된 블록이 없습니다.</span>}
          </div>
        </div>
      ))}

      {!rows.length && <p className="fp-landing-note">{needle ? '검색 결과가 없습니다.' : '접근 가능한 프로젝트가 없습니다.'}</p>}
    </section>
  )
}
