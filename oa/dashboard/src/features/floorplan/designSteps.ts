/**
 * Canonical 7-step physical PnR flow definitions shared across Floorplan Review,
 * Version Inventory, and Atlas navigation.
 *
 * Mirrors `common/design_steps.py` verbatim.
 */

export type DesignStep = 'syn' | 'place' | 'cts' | 'psyn' | 'route' | 'route_opt' | 'chip_finish'

export interface DesignStepSpec {
  key: DesignStep
  order: number
  label: string
  shortLabel: string
  titleKo: string
  expectsCts: boolean
}

export const DESIGN_STEPS: readonly DesignStepSpec[] = [
  { key: 'syn', order: 0, label: 'SYN', shortLabel: 'SYN', titleKo: '물리 합성', expectsCts: false },
  { key: 'place', order: 1, label: 'PLACE', shortLabel: 'PLC', titleKo: '배치 (Place)', expectsCts: false },
  { key: 'cts', order: 2, label: 'CTS', shortLabel: 'CTS', titleKo: '클럭 트리 (CTS)', expectsCts: true },
  { key: 'psyn', order: 3, label: 'PSYN', shortLabel: 'PSYN', titleKo: 'Post-CTS 최적화', expectsCts: true },
  { key: 'route', order: 4, label: 'ROUTE', shortLabel: 'RTE', titleKo: '라우팅 (Route)', expectsCts: true },
  { key: 'route_opt', order: 5, label: 'ROUTE_OPT', shortLabel: 'ROPT', titleKo: 'Post-Route 최적화', expectsCts: true },
  { key: 'chip_finish', order: 6, label: 'CHIP_FINISH', shortLabel: 'CF', titleKo: 'Chip Finish', expectsCts: true },
] as const

export const DESIGN_STEP_BY_KEY: Record<DesignStep, DesignStepSpec> = Object.fromEntries(
  DESIGN_STEPS.map(s => [s.key, s]),
) as Record<DesignStep, DesignStepSpec>

export const DESIGN_STEP_ORDER: Record<string, number> = Object.fromEntries(
  DESIGN_STEPS.map(s => [s.key, s.order]),
)

const STEP_ALIASES: Record<string, DesignStep> = {
  syn: 'syn',
  synth: 'syn',
  synthesis: 'syn',
  phys_syn: 'syn',
  physical_syn: 'syn',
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

export function normalizeDesignStep(raw?: string | null): DesignStep | null {
  if (!raw || typeof raw !== 'string') return null
  const cleaned = raw.trim().toLowerCase().replace(/[\s\-/]+/g, '_').replace(/^_+|_+$/g, '')
  return STEP_ALIASES[cleaned] ?? null
}

export function designStepOrder(step?: string | null): number {
  const canon = normalizeDesignStep(step)
  return canon ? DESIGN_STEP_ORDER[canon] : 99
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
  return v.fp_ver || '버전 미지정'
}

export interface CatalogVersionGroup<T extends {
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
}> {
  key: string
  label: string
  areaVersionId: string | null
  nativeVersionId: string | null
  netVer: string | null
  revision: string | null
  layout: string | null
  ecoNum: string | null
  isLegacy: boolean
  stepsByKey: Partial<Record<DesignStep, T>>
  items: T[]
}

export function groupVersionsByCatalog<T extends {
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
}>(versions: T[]): CatalogVersionGroup<T>[] {
  const map = new Map<string, CatalogVersionGroup<T>>()
  for (const v of versions) {
    const step = normalizeDesignStep(v.design_stage || v.step)
    const netVer = v.net_ver || v.linked_net_ver || null
    const revision = v.revision || v.linked_revision || null
    const layout = v.layout || v.linked_layout || null
    const ecoNum = v.eco_num || v.linked_eco_num || null
    const areaVid = v.area_version_id || null
    const nativeVid = v.native_version_id || null
    const isLegacy = !step
    const key = isLegacy
      ? `legacy:${v.id}`
      : (areaVid || nativeVid || `biz:${netVer || ''}|${revision || ''}|${layout || ''}|${ecoNum || ''}`)
    let grp = map.get(key)
    if (!grp) {
      grp = {
        key,
        label: isLegacy ? (v.fp_ver || formatCatalogVersionLabel(v)) : formatCatalogVersionLabel(v),
        areaVersionId: areaVid,
        nativeVersionId: nativeVid,
        netVer,
        revision,
        layout,
        ecoNum,
        isLegacy,
        stepsByKey: {},
        items: [],
      }
      map.set(key, grp)
    }
    grp.items.push(v)
    if (step) grp.stepsByKey[step] = v
  }
  const out = Array.from(map.values())
  for (const grp of out) {
    grp.items.sort((a, b) => designStepOrder(a.design_stage || a.step) - designStepOrder(b.design_stage || b.step))
  }
  return out
}
