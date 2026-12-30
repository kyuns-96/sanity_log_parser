import type { CaseSourceMetadata, WorkspaceReport, WorkspaceVersion } from './workspaceApi'
import { useAtlas } from '@/features/atlas/atlasContext'
import { useTranslation } from 'react-i18next'

export default function CaseSource({ value, report, version }: {
  value: CaseSourceMetadata; report?: WorkspaceReport; version?: WorkspaceVersion
}) {
  const { t } = useTranslation()
  const atlas = useAtlas()
  const source = value.source_version
  const scope = value.scope
  const project = scope?.project_id ?? value.project_id ?? source?.project_id
  const block = scope?.block_id ?? value.block_id ?? source?.block_id
  const sourceProject = atlas?.catalog?.projects.find(item => item.id === project)
  const sourceBlock = sourceProject?.blocks.find(item => item.id === block)
  const eco = Object.prototype.hasOwnProperty.call(value, 'eco') ? value.eco : scope?.eco
  const differences: string[] = []
  const compare = (label: string, previous: unknown, current: unknown) => {
    if (previous !== undefined && current !== undefined && previous !== current) differences.push(label)
  }
  if (report) {
    compare(t('프로젝트'), project, report.project_id)
    compare(t('블록'), block, report.block_id)
    compare(t('버전'), value.version_id ?? source?.id, report.version_id)
    compare('ECO', eco, report.eco)
    compare('sanity item', scope?.item_id, report.item_id)
    compare(t('도구'), scope?.family, report.family)
    compare(t('파서'), scope?.parser, report.parser)
  }
  if (version) {
    compare('revision', source?.revision, version.revision)
    compare('layout', source?.layout ?? scope?.layout, version.layout)
  }
  const comparisonLabels: Record<string, string> = { project_id: t('프로젝트'), block_id: t('블록'), net_ver: t('버전'), revision: 'revision', layout: 'layout', eco: 'ECO', item_id: 'sanity item', family: t('도구'), parser: t('파서'), rule_version: t('규칙 버전') }
  for (const key of value.retrieval_comparison?.different_attributes || []) {
    const label = comparisonLabels[key]
    if (label && !differences.includes(label)) differences.push(label)
  }
  const differenceOrder = [t('프로젝트'), t('블록'), t('버전'), 'revision', 'layout', 'ECO', 'sanity item', t('도구'), t('파서'), t('규칙 버전')]
  differences.sort((left, right) => differenceOrder.indexOf(left) - differenceOrder.indexOf(right))
  const versionParts = [source?.net_ver && t('버전 {{netVer}}', { netVer: source.net_ver }), source?.revision && `revision ${source.revision}`,
    source?.layout ?? scope?.layout, eco === undefined ? null : eco === null ? t('ECO 없음') : `ECO ${eco}`].filter(Boolean)
  return <span className="ws-case-source">
    {(project || block) && <small>{[project && (sourceProject?.name || t('프로젝트 정보 없음')), block && (sourceBlock?.name || t('블록 정보 없음'))].filter(Boolean).join(' · ')}</small>}
    {!!versionParts.length && <small>{versionParts.join(' · ')}</small>}
    {!!differences.length && <small>{t('이번 보고서와 다른 조건: {{differences}}', { differences: differences.join(', ') })}</small>}
  </span>
}
