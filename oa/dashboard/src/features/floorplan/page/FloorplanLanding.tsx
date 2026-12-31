import { useEffect, useState } from 'react'
import { Search, Star } from 'lucide-react'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { sortProjectBlocks, isProjectTopBlock, useAtlas } from '@/features/atlas/atlasContext'
import type { AtlasBlock, AtlasProject } from '@/features/atlas/atlasContext'
import { getStageSpec, pickDefaultVersion, porVersionRows, resolveVersionStage } from '../designSteps'
import type { CatalogVersionRowLike, PorVersionRef } from '../designSteps'
import { floorplanRequest } from '../floorplanApi'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

type BlockData = {
  project_id: string
  block_id: string
  versions: (CatalogVersionRowLike & { uploaded_at: string | null })[]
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

/** The block to show when only a project was chosen: the last one viewed there, else its first card (TOP). */
export function defaultBlockOf(userId: string, project: AtlasProject): AtlasBlock | undefined {
  const recent = readRecent(userId).find(row => row.projectId === project.id && project.blocks.some(block => block.id === row.blockId))
  return recent ? project.blocks.find(block => block.id === recent.blockId) : sortProjectBlocks(project, project.blocks)[0]
}

export function porVersionOf(block?: AtlasBlock): PorVersionRef | null {
  const versionId = block?.por?.version_id
  return versionId ? { versionId, areaVersionId: block.versions.find(row => row.id === versionId)?.area_id } : null
}

export function rememberFloorplanBlock(userId: string, projectId: string, blockId: string) {
  const next = [{ projectId, blockId }, ...readRecent(userId).filter(row => row.projectId !== projectId || row.blockId !== blockId)]
  try {
    localStorage.setItem(recentKey(userId), JSON.stringify(next.slice(0, RECENT_LIMIT)))
  } catch {
    // Storage can be disabled.
  }
}

export function FloorplanLanding({ projects, focusProjectId, onOpen }: {
  projects: AtlasProject[]
  focusProjectId: string
  onOpen: (project: AtlasProject, block: AtlasBlock) => void
}) {
  const { t } = useTranslation()
  const auth = useDashboardAuth(true)
  const atlas = useAtlas()!
  const { favorite_project_ids: favoriteProjects, favorite_blocks: favoriteBlocks, default_project_id: defaultProjectId } = atlas.projectPreferences
  const [saveError, setSaveError] = useState('')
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

  const isFavoriteBlock = (project: AtlasProject, block: AtlasBlock) =>
    favoriteBlocks.some(row => row.project_id === project.id && row.block_id === block.id)
  // The project already in scope leads, then starred ones; finished projects trail unless starred.
  const rank = (project: AtlasProject) => project.id === focusProjectId ? 0
    : favoriteProjects.includes(project.id) ? 1 : project.status === 'completed' ? 3 : 2
  const byName = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' })
  const needle = query.trim().toLowerCase()
  const rows = [...projects]
    .sort((a, b) => rank(a) - rank(b) || byName(a.name, b.name))
    .map(project => {
      const blocks = sortProjectBlocks(project, project.blocks)
      const matched = !needle || project.name.toLowerCase().includes(needle)
        ? blocks
        : blocks.filter(block => `${project.name} ${block.name}`.toLowerCase().includes(needle))
      return { project, blocks: matched }
    })
    .filter(row => !needle || row.blocks.length > 0 || row.project.name.toLowerCase().includes(needle))

  const resolve = (entries: RecentBlock[]) => entries.flatMap(entry => {
    const project = projects.find(row => row.id === entry.projectId)
    const block = project?.blocks.find(row => row.id === entry.blockId)
    return project && block ? [{ project, block }] : []
  })
  // Every card list reads the same way: by project, its TOP first, then block names.
  .sort((a, b) => byName(a.project.name, b.project.name)
    || sortProjectBlocks(a.project, a.project.blocks).indexOf(a.block) - sortProjectBlocks(b.project, b.project.blocks).indexOf(b.block))
  const starred = resolve(favoriteBlocks.map(row => ({ projectId: row.project_id, blockId: row.block_id })))
  const recent = resolve(readRecent(auth.session?.user_id || '')).filter(row => !isFavoriteBlock(row.project, row.block))

  const firstMatch = () => {
    const matches = rows.flatMap(row => row.blocks.map(block => ({ project: row.project, block })))
    return matches.find(match => dataOf(match.project, match.block)) || matches[0]
  }

  const star = (projectId: string, blockId: string | null, label: string, on: boolean) => (
    <button
      type="button"
      className="fp-landing-star"
      aria-pressed={on}
      aria-label={t('{{label}} 즐겨찾기', { label })}
      title={on ? t('즐겨찾기 해제') : t('즐겨찾기')}
      onClick={() => {
        setSaveError('')
        atlas.setFavorite(projectId, blockId, !on).catch(() => setSaveError(t('즐겨찾기를 저장하지 못했습니다.')))
      }}
    >
      <Star size={15} fill={on ? 'currentColor' : 'none'} aria-hidden="true" />
    </button>
  )

  const tile = (project: AtlasProject, block: AtlasBlock, label: string) => {
    const info = dataOf(project, block)
    // The same choice the block opens with.
    const opens = info && pickDefaultVersion(info.versions, porVersionOf(block))
    const isPor = Boolean(opens && info && porVersionRows(info.versions, porVersionOf(block)).includes(opens))
    const stage = resolveVersionStage(opens)
    const summary = info
      ? [opens?.net_ver, stage && getStageSpec(stage).label].filter(Boolean).join(' · ') || t('데이터 있음')
      : data ? t('데이터 없음') : dataFailed ? '' : t('확인 중…')
    const uploadedAt = info?.versions[0]?.uploaded_at
    return (
      <div key={`${project.id}:${block.id}`} className="fp-landing-tile">
        <button
          type="button"
          className={`fp-landing-block${data && !info ? ' is-empty' : ''}`}
          title={info ? t('버전 {{count}}개{{uploadedAt}}', { count: info.versions.length, uploadedAt: uploadedAt ? ` ${t('· 최근 업로드 {{value}}', { value: new Date(uploadedAt).toLocaleDateString(i18n.language) })}` : '' }) : undefined}
          onClick={() => onOpen(project, block)}
        >
          <span className="fp-landing-block-name">
            <strong>{label}</strong>
            {isProjectTopBlock(project, block) && <em>TOP</em>}
          </span>
          <span className="fp-landing-block-data">{isPor && <em>PoR</em>}{summary}</span>
        </button>
        {star(project.id, block.id, `${project.name} ${block.name}`, isFavoriteBlock(project, block))}
      </div>
    )
  }

  const section = (title: string, entries: { project: AtlasProject; block: AtlasBlock }[]) => !needle && entries.length > 0 && (
    <div className="fp-landing-row" role="group" aria-label={title}>
      <div className="fp-landing-project"><strong>{title}</strong></div>
      <div className="fp-landing-blocks">{entries.map(({ project, block }) => tile(project, block, `${project.name} › ${block.name}`))}</div>
    </div>
  )

  return (
    <section className="fp-landing" aria-labelledby="fp-landing-title">
      <header className="fp-landing-head">
        <h1 id="fp-landing-title">{t('어느 블록을 볼까요?')}</h1>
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
            aria-label={t('프로젝트 · 블록 검색')}
            placeholder={t('프로젝트 또는 블록 이름 (Enter로 열기)')}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
        </form>
      </header>

      {dataFailed && <p className="fp-landing-note" role="alert">{t('Floorplan 데이터 현황을 불러오지 못했습니다. 블록은 그대로 열 수 있습니다.')}</p>}

      {saveError && <p className="fp-landing-note" role="alert">{saveError}</p>}

      {section(t('즐겨찾기'), starred)}
      {section(t('최근 본 블록'), recent)}

      {rows.map(({ project, blocks }) => (
        <div key={project.id} className="fp-landing-row" role="group" aria-label={project.name}>
          <div className="fp-landing-project">
            <strong>
              {project.name}
              {star(project.id, null, project.name, favoriteProjects.includes(project.id))}
            </strong>
            <small>{[project.process, project.id === defaultProjectId && t('기본'), project.status === 'completed' && t('완료')].filter(Boolean).join(' · ')}</small>
          </div>
          <div className="fp-landing-blocks">
            {blocks.map(block => tile(project, block, block.name))}
            {!blocks.length && <span className="fp-landing-note">{t('등록된 블록이 없습니다.')}</span>}
          </div>
        </div>
      ))}

      {!rows.length && <p className="fp-landing-note">{needle ? t('검색 결과가 없습니다.') : t('접근 가능한 프로젝트가 없습니다.')}</p>}
    </section>
  )
}
