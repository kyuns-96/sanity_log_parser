import { useEffect, useMemo, useState } from 'react'
import { cornerKey, formatCornerLabel, isAreaOnlyUpload, uploadName, type Upload } from '../api'
import { Button, Field } from '../components/workspace'
import type { AtlasProject } from '@/features/atlas/atlasContext'
import {
  formatEcoOptionLabel,
  formatVersionLabel,
  groupVersionsByRevision,
  pickPreferredVersion,
  revisionGroupKey,
} from '@/lib/versionUtils'
import { versionEcoNumbers } from '../tracking/trackingUtils'
import { emptySelection, type Selection } from './hierarchyUtils'
import { useTranslation } from 'react-i18next'

interface RunSelectorProps {
  label: string
  project: AtlasProject
  selection: Selection
  onChange: (value: Selection) => void
  uploads: Upload[]
  busy: boolean
  onPrepare: (selection: Selection, previous?: string | null) => void
  lockedBlock?: boolean
}

export function RunSelector({ label, project, selection, onChange, uploads, busy, onPrepare, lockedBlock = false }: RunSelectorProps) {
  const { t } = useTranslation()
  const block = project.blocks.find(row => row.id === selection.block)
  const version = block?.versions.find(row => row.id === selection.version && row.net_ver === selection.net)
  const [selectedRevKey, setSelectedRevKey] = useState('')
  const [previous, setPrevious] = useState('')

  useEffect(() => setPrevious(''), [project.id, selection.block, selection.version])
  useEffect(() => {
    if (version) setSelectedRevKey(revisionGroupKey(version))
    else if (!selection.net) setSelectedRevKey('')
  }, [selection.block, selection.net, version?.id])

  const netVersions = useMemo(
    () => (block?.versions || []).filter(row => row.net_ver === selection.net),
    [block, selection.net],
  )
  const revisionGroups = useMemo(() => groupVersionsByRevision(netVersions), [netVersions])

  const activeRevKey = version ? revisionGroupKey(version) : (revisionGroups.some(g => g.key === selectedRevKey) ? selectedRevKey : '')
  const ecoOptions = useMemo(
    () => revisionGroups.find(g => g.key === activeRevKey)?.versions || [],
    [revisionGroups, activeRevKey],
  )

  const needsLineage = version && !Object.hasOwn(version, 'previous_version_id')
  const { corners, singleCorner, singleCornerLatestId } = useMemo(() => {
    const entries = new Map<string, { label: string; areaOnly: boolean; runs: Upload[] }>()
    for (const upload of uploads) {
      const key = cornerKey(upload)
      const existing = entries.get(key)
      if (existing) {
        existing.runs.push(upload)
      } else {
        entries.set(key, { label: formatCornerLabel(upload), areaOnly: isAreaOnlyUpload(upload), runs: [upload] })
      }
    }
    const ordered = [...entries.entries()].sort(([, a], [, b]) => {
      if (a.areaOnly !== b.areaOnly) return a.areaOnly ? -1 : 1
      return a.label.localeCompare(b.label)
    })
    const only = ordered.length === 1 ? ordered[0] : null
    return {
      corners: ordered,
      singleCorner: only ? only[0] : '',
      singleCornerLatestId: only ? (only[1].runs[0]?.id || '') : '',
    }
  }, [uploads, t])
  useEffect(() => {
    if (singleCorner && !selection.corner && !selection.upload) {
      onChange({ ...selection, corner: singleCorner, upload: singleCornerLatestId })
    }
  }, [singleCorner, singleCornerLatestId, selection.block, selection.net, selection.version, selection.corner, selection.upload])
  const effectiveCorner = selection.corner || singleCorner
  const runs = effectiveCorner ? uploads.filter(row => cornerKey(row) === effectiveCorner) : []

  const chosen = uploads.find(row => row.id === selection.upload)
  // The file menu cuts long names, so the full one is written out here.
  const chosenName = chosen ? uploadName(chosen) : ''

  return <fieldset className="run-selector"><legend>{label} · {project.name}</legend><div className="run-fields">
    <Field label={`${label} Block`}><select value={selection.block} disabled={lockedBlock} onChange={event => { setSelectedRevKey(''); onChange({ ...emptySelection, block: event.target.value }); setPrevious('') }}><option value="">{t('Block 선택')}</option>{project.blocks.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></Field>
    <Field label={`${label} NET_VER`}><select value={selection.net} disabled={!block} onChange={event => {
      const nextNet = event.target.value
      setPrevious('')
      const matching = (block?.versions || []).filter(row => row.net_ver === nextNet)
      const groups = groupVersionsByRevision(matching)
      // Unambiguous single-revision smart selection (never guesses across multiple revisions).
      if (groups.length === 1) {
        const group = groups[0]
        setSelectedRevKey(group.key)
        const autoVer = pickPreferredVersion(group.versions, block?.por?.version_id)?.id || ''
        onChange({ ...selection, net: nextNet, version: autoVer, corner: '', upload: '' })
      } else {
        setSelectedRevKey('')
        onChange({ ...selection, net: nextNet, version: '', corner: '', upload: '' })
      }
    }}><option value="">{t('NET_VER 선택')}</option>{[...new Set(block?.versions.map(row => row.net_ver) || [])].map(value => <option key={value}>{value}</option>)}</select></Field>
    <Field label={`${label} REVISION`}><select value={activeRevKey} disabled={!block || !selection.net} onChange={event => {
      const nextKey = event.target.value
      setSelectedRevKey(nextKey)
      setPrevious('')
      const group = revisionGroups.find(g => g.key === nextKey)
      const autoVer = pickPreferredVersion(group?.versions || [], block?.por?.version_id)?.id || ''
      onChange({ ...selection, version: autoVer, corner: '', upload: '' })
    }}><option value="">{t('REVISION 선택')}</option>{revisionGroups.map(group => <option key={group.key} value={group.key}>{group.label}</option>)}</select></Field>
    <Field label={`${label} ECO_NUM`}><select value={selection.version} disabled={!block || !selection.net || !activeRevKey} onChange={event => { onChange({ ...selection, version: event.target.value, corner: '', upload: '' }); setPrevious('') }}><option value="">{t('ECO_NUM 선택')}</option>{ecoOptions.map(row => <option key={row.id} value={row.id}>{formatEcoOptionLabel(versionEcoNumbers(row), row.id === block?.por?.version_id)}</option>)}</select></Field>
    <Field label={`${label} corner`}><select value={effectiveCorner} disabled={!version?.area_id} onChange={event => {
      const nextCorner = event.target.value
      const nextRuns = nextCorner ? uploads.filter(row => cornerKey(row) === nextCorner) : []
      onChange({ ...selection, corner: nextCorner, upload: nextRuns[0]?.id || '' })
    }}><option value="">{t('corner 선택')}</option>{corners.map(([value, entry]) => <option key={value} value={value}>{entry.runs.length > 1 ? t('{{label}} ({{count}}건)', { label: entry.label, count: entry.runs.length }) : entry.label}</option>)}</select></Field>
    <Field label={t('{{label}} 실행 파일', { label })} className="run-file"><select value={selection.upload} disabled={!effectiveCorner} onChange={event => onChange({ ...selection, corner: effectiveCorner, upload: event.target.value })}><option value="">{t('실행 파일 선택')}</option>{runs.map(row => <option key={row.id} value={row.id}>{uploadName(row)}</option>)}</select></Field>
  </div>
    {block && (!block.area_id || version && !version.area_id) && <div className="scope-preparation"><small>{t('선택한 정확한 범위의 수치 연결이 필요합니다. 다른 범위 파일로 대체하지 않습니다.')}</small>{needsLineage && <Field label={t('{{count}} 명시적 이전 버전', { count: label })}><select value={previous} onChange={event => setPrevious(event.target.value)}><option value="">{t('계보를 선택하세요')}</option><option value="none">{t('이 버전에서 계보 시작')}</option>{block.versions.filter(row => row.id !== version.id).map(row => <option key={row.id} value={row.id}>{formatVersionLabel(row)}</option>)}</select></Field>}<Button variant="outline" disabled={busy || !project.can_write || !!needsLineage && !previous} onClick={() => onPrepare(selection, needsLineage ? previous === 'none' ? null : previous : undefined)}>{t('선택 범위 연결')}</Button></div>}
    {version?.area_id && !uploads.length
      ? <p className="run-note">{t('선택한 버전에 준비된 CSV가 없습니다. 아래 업로드 이력의 메타데이터로 PC CLI 업로드를 준비하세요.')}</p>
      : <p className="run-note" title={chosenName}>{chosenName}</p>}
  </fieldset>
}
