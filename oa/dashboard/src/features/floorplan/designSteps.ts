/**
 * Unified physical PnR & post-chip_finish ECO progression helpers shared across
 * Floorplan Review, Version Inventory, and Atlas navigation.
 *
 * Mirrors `common/design_steps.py`:
 *   syn -> place -> cts -> psyn -> route -> route_opt -> chip_finish -> eco00..eco99 (+ custom eco_num)
 */

import i18n from '@/lib/i18n'

export type CoreDesignStep = 'syn' | 'place' | 'cts' | 'psyn' | 'route' | 'route_opt' | 'chip_finish'
export type DesignStep = string

export interface DesignStepSpec {
  key: string
  order: number
  label: string
  shortLabel: string
  titleKo: string
  expectsCts: boolean
  isEco?: boolean
}

export const DESIGN_STEPS: readonly DesignStepSpec[] = [
  { key: 'syn', order: 0, label: 'SYN', shortLabel: 'SYN', get titleKo() { return i18n.t('물리 합성') }, expectsCts: false, isEco: false },
  { key: 'place', order: 1, label: 'PLACE', shortLabel: 'PLC', get titleKo() { return i18n.t('배치 (Place)') }, expectsCts: false, isEco: false },
  { key: 'cts', order: 2, label: 'CTS', shortLabel: 'CTS', get titleKo() { return i18n.t('클럭 트리 (CTS)') }, expectsCts: true, isEco: false },
  { key: 'psyn', order: 3, label: 'PSYN', shortLabel: 'PSYN', get titleKo() { return i18n.t('Post-CTS 최적화') }, expectsCts: true, isEco: false },
  { key: 'route', order: 4, label: 'ROUTE', shortLabel: 'RTE', get titleKo() { return i18n.t('라우팅 (Route)') }, expectsCts: true, isEco: false },
  { key: 'route_opt', order: 5, label: 'ROUTE_OPT', shortLabel: 'ROPT', get titleKo() { return i18n.t('Post-Route 최적화') }, expectsCts: true, isEco: false },
  { key: 'chip_finish', order: 6, label: 'CHIP_FINISH', shortLabel: 'CF', titleKo: 'Chip Finish', expectsCts: true, isEco: false },
] as const

export const DESIGN_STEP_BY_KEY: Record<string, DesignStepSpec> = Object.fromEntries(
  DESIGN_STEPS.map(s => [s.key, s]),
)

export const DESIGN_STEP_ORDER: Record<string, number> = Object.fromEntries(
  DESIGN_STEPS.map(s => [s.key, s.order]),
)

const STEP_ALIASES: Record<string, CoreDesignStep> = {
  syn: 'syn',
  synth: 'syn',
  synthesis: 'syn',
  phys_syn: 'syn',
  physical_syn: 'syn',
  physical_synthesis: 'syn',
  compile: 'syn',
  compile_fusion: 'syn',
  dc: 'syn',
  dcg: 'syn',
  place: 'place',
  place_opt: 'place',
  placement: 'place',
  init_place: 'place',
  pre_cts: 'place',
  prects: 'place',
  cts: 'cts',
  clock_opt: 'cts',
  clock_tree: 'cts',
  ccopt: 'cts',
  clock: 'cts',
  psyn: 'psyn',
  psyn_opt: 'psyn',
  post_cts: 'psyn',
  postcts: 'psyn',
  post_cts_opt: 'psyn',
  clock_opt_final: 'psyn',
  route: 'route',
  route_auto: 'route',
  routing: 'route',
  detail_route: 'route',
  droute: 'route',
  route_opt: 'route_opt',
  routeopt: 'route_opt',
  post_route: 'route_opt',
  postroute: 'route_opt',
  post_route_opt: 'route_opt',
  ropt: 'route_opt',
  chip_finish: 'chip_finish',
  chipfinish: 'chip_finish',
  finish: 'chip_finish',
  signoff: 'chip_finish',
  final: 'chip_finish',
}

const ECO_STAGE_RE = /^eco[_\-]?(\d{1,3})$/i

export function parseEcoStageNumber(raw?: string | null): number | null {
  if (!raw || typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/[\s\-/]+/g, '_').replace(/^_+|_+$/g, '')
  const m = ECO_STAGE_RE.exec(cleaned)
  return m ? Number.parseInt(m[1], 10) : null
}

/** Normalize a known PnR step/alias or `eco00..eco99` into canonical key, else null. */
export function normalizeKnownStage(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null
  const cleaned = raw.trim().toLowerCase().replace(/[\s\-/]+/g, '_').replace(/^_+|_+$/g, '')
  if (STEP_ALIASES[cleaned]) return STEP_ALIASES[cleaned]
  const ecoIdx = parseEcoStageNumber(cleaned)
  if (ecoIdx !== null) return `eco${String(ecoIdx).padStart(2, '0')}`
  return null
}

/** Normalize `eco_num` / stage into canonical PnR/ECO key while preserving arbitrary company `eco_num` strings. */
export function normalizeDesignStep(raw?: string | null): DesignStep | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return normalizeKnownStage(trimmed) ?? trimmed
}

export function designStepOrder(step?: string | null): number {
  if (!step || typeof step !== 'string' || !step.trim()) return 999
  const canon = normalizeKnownStage(step)
  if (canon) {
    if (canon in DESIGN_STEP_ORDER) return DESIGN_STEP_ORDER[canon]
    const ecoIdx = parseEcoStageNumber(canon)
    if (ecoIdx !== null) return 100 + ecoIdx
  }
  return 500
}

export function compareStageKeys(a?: string | null, b?: string | null): number {
  const oa = designStepOrder(a)
  const ob = designStepOrder(b)
  if (oa !== ob) return oa - ob
  return String(a || '').toLowerCase().localeCompare(String(b || '').toLowerCase())
}

export function getStageSpec(raw?: string | null): DesignStepSpec {
  const key = normalizeDesignStep(raw) || 'unknown'
  if (key in DESIGN_STEP_BY_KEY) return DESIGN_STEP_BY_KEY[key]
  const ecoIdx = parseEcoStageNumber(key)
  if (ecoIdx !== null) {
    const code = String(ecoIdx).padStart(2, '0')
    return {
      key: `eco${code}`,
      order: 100 + ecoIdx,
      label: `ECO${code}`,
      shortLabel: `ECO${code}`,
      titleKo: `ECO ${code}`,
      expectsCts: true,
      isEco: true,
    }
  }
  return {
    key,
    order: 500,
    label: key.toUpperCase(),
    shortLabel: key.length > 8 ? key.slice(0, 8).toUpperCase() : key.toUpperCase(),
    titleKo: `ECO (${key})`,
    expectsCts: true,
    isEco: true,
  }
}

export function formatSeriesVersionLabel(v: {
  net_ver?: string | null
  revision?: string | null
  layout?: string | null
  linked_net_ver?: string | null
  linked_revision?: string | null
  linked_layout?: string | null
  fp_ver?: string | null
}): string {
  const netVer = v.net_ver || v.linked_net_ver
  const rev = v.revision || v.linked_revision
  const layout = v.layout || v.linked_layout
  const parts = [netVer, rev, layout].filter((p): p is string => Boolean(p && p.trim()))
  if (parts.length > 0) return parts.join(' · ')
  return v.fp_ver || i18n.t('버전 미지정')
}

export function formatCatalogVersionLabel(v: {
  net_ver?: string | null
  revision?: string | null
  layout?: string | null
  eco_num?: string | null
  linked_net_ver?: string | null
  linked_revision?: string | null
  linked_layout?: string | null
  linked_eco_num?: string | null
  fp_ver?: string | null
}): string {
  const netVer = v.net_ver || v.linked_net_ver
  const rev = v.revision || v.linked_revision
  const layout = v.layout || v.linked_layout
  const eco = v.eco_num || v.linked_eco_num
  const parts = [netVer, rev, layout, eco].filter((p): p is string => Boolean(p && p.trim()))
  if (parts.length > 0) return parts.join(' · ')
  return v.fp_ver || i18n.t('버전 미지정')
}

export interface CatalogVersionRowLike {
  id: string
  fp_ver: string
  step?: string | null
  design_stage?: string | null
  area_version_id?: string | null
  native_version_id?: string | null
  net_ver?: string | null
  revision?: string | null
  layout?: string | null
  eco_num?: string | null
  linked_net_ver?: string | null
  linked_revision?: string | null
  linked_layout?: string | null
  linked_eco_num?: string | null
}

export function resolveVersionStage(v?: Partial<CatalogVersionRowLike> | null): string | null {
  if (!v) return null
  return normalizeDesignStep(v.design_stage || v.step || v.eco_num || v.linked_eco_num)
}

/**
 * Pick the latest progression stage version from a list/group of catalog snapshots
 * (e.g. `eco02` > `eco01` > `chip_finish` > `route_opt` > `route` > `psyn` > `cts` > `place` > `syn`).
 * Rows without a resolved stage do not override staged rows.
 */
export function pickLatestStageVersion<T extends CatalogVersionRowLike>(items: readonly T[]): T | null {
  if (!items.length) return null
  const staged = items.filter(v => Boolean(resolveVersionStage(v)))
  const pool = staged.length > 0 ? staged : items
  let best = pool[0]
  for (let i = 1; i < pool.length; i += 1) {
    if (compareStageKeys(resolveVersionStage(best), resolveVersionStage(pool[i])) < 0) {
      best = pool[i]
    }
  }
  return best
}

export type PorVersionRef = { versionId: string; areaVersionId?: string | null }

/** Rows that are the block's PoR; rows without a catalog version id are matched by their numeric version. */
export function porVersionRows<T extends CatalogVersionRowLike>(versions: readonly T[], por?: PorVersionRef | null): T[] {
  if (!por) return []
  return versions.filter(v => v.native_version_id
    ? v.native_version_id === por.versionId
    : Boolean(por.areaVersionId) && v.area_version_id === por.areaVersionId)
}

/**
 * The version a block opens with: its PoR when that has a floorplan, otherwise the
 * highest NET_VER · REV · LAYOUT at its latest stage, whatever order they were uploaded in.
 */
export function pickDefaultVersion<T extends CatalogVersionRowLike>(versions: readonly T[], por?: PorVersionRef | null): T | null {
  const porRow = pickLatestStageVersion(porVersionRows(versions, por))
  if (porRow) return porRow
  const newer = (a: string | null, b: string | null) => (b || '').localeCompare(a || '', 'en', { numeric: true, sensitivity: 'base' })
  const groups = groupVersionsByCatalog([...versions]).sort((a, b) =>
    newer(a.netVer, b.netVer) || newer(a.revision, b.revision) || Number(b.layout === 'POST') - Number(a.layout === 'POST'))
  return groups.length ? pickLatestStageVersion(groups[0].items) : null
}

export interface CatalogVersionGroup<T extends CatalogVersionRowLike> {
  key: string
  label: string
  areaVersionId: string | null
  nativeVersionId: string | null
  netVer: string | null
  revision: string | null
  layout: string | null
  ecoNum: string | null
  isLegacy: boolean
  stepsByKey: Record<string, T | undefined>
  extraStages: DesignStepSpec[]
  barStages: DesignStepSpec[]
  items: T[]
}

export function groupVersionsByCatalog<T extends CatalogVersionRowLike>(versions: T[]): CatalogVersionGroup<T>[] {
  // Detect legacy Phase 1-4 multi-step rows sharing the same area_version_id
  const areaVidCounts = new Map<string, number>()
  for (const v of versions) {
    if (v.area_version_id) {
      areaVidCounts.set(v.area_version_id, (areaVidCounts.get(v.area_version_id) || 0) + 1)
    }
  }

  const map = new Map<string, CatalogVersionGroup<T>>()
  for (const v of versions) {
    const netVer = (v.net_ver || v.linked_net_ver || '').trim() || null
    const revision = (v.revision || v.linked_revision || '').trim() || null
    const layout = (v.layout || v.linked_layout || '').trim().toUpperCase() || null
    const ecoNum = (v.eco_num || v.linked_eco_num || '').trim() || null
    const areaVid = v.area_version_id || null
    const nativeVid = v.native_version_id || null
    const stageKey = resolveVersionStage(v)
    const isLegacyMultiStep = Boolean(areaVid && (areaVidCounts.get(areaVid) || 0) > 1)
    const hasSeries = Boolean(netVer || revision)
    const isLegacy = !hasSeries && !stageKey

    let key: string
    let label: string
    if (isLegacy) {
      key = `legacy:${v.id}`
      label = v.fp_ver || formatCatalogVersionLabel(v)
    } else if (isLegacyMultiStep) {
      key = `area:${areaVid}`
      label = formatCatalogVersionLabel(v)
    } else if (hasSeries) {
      key = `series:${netVer || ''}|${revision || ''}|${layout || ''}`
      label = formatSeriesVersionLabel(v)
    } else {
      key = areaVid ? `area:${areaVid}` : `legacy:${v.id}`
      label = formatCatalogVersionLabel(v)
    }

    let grp = map.get(key)
    if (!grp) {
      grp = {
        key,
        label,
        areaVersionId: areaVid,
        nativeVersionId: nativeVid,
        netVer,
        revision,
        layout,
        ecoNum: isLegacyMultiStep ? ecoNum : null,
        isLegacy,
        stepsByKey: {},
        extraStages: [],
        barStages: [...DESIGN_STEPS],
        items: [],
      }
      map.set(key, grp)
    }
    grp.items.push(v)
    if (stageKey) {
      grp.stepsByKey[stageKey] = v
    }
  }

  const out = Array.from(map.values())
  for (const grp of out) {
    grp.items.sort((a, b) => compareStageKeys(resolveVersionStage(a), resolveVersionStage(b)))
    const extraKeys = Object.keys(grp.stepsByKey)
      .filter(k => !(k in DESIGN_STEP_BY_KEY))
      .sort(compareStageKeys)
    grp.extraStages = extraKeys.map(k => getStageSpec(k))
    grp.barStages = [...DESIGN_STEPS, ...grp.extraStages]
  }
  return out
}
