/**
 * Extensible metadata registry for Sanity check items and EDA tool families.
 *
 * Known items receive localized labels and domain groupings; any future or
 * company-specific `item_id` / `family` automatically falls back to a clean,
 * readable display format with zero frontend code changes required.
 */

export type SanityDomain = 'CONSTRAINT' | 'POWER' | 'RTL' | 'PHYSICAL' | 'EQUIVALENCE' | 'GENERAL'

export type SanityDomainMeta = {
  id: SanityDomain
  label: string
  shortLabel: string
  order: number
}

export const SANITY_DOMAIN_META: Record<SanityDomain, SanityDomainMeta> = {
  CONSTRAINT: { id: 'CONSTRAINT', label: '제약 · 타이밍', shortLabel: 'Timing/SDC', order: 1 },
  POWER: { id: 'POWER', label: '저전력 · 전력', shortLabel: 'Low Power', order: 2 },
  RTL: { id: 'RTL', label: 'RTL · Lint · CDC', shortLabel: 'Lint/CDC', order: 3 },
  PHYSICAL: { id: 'PHYSICAL', label: '물리 검증 · PV', shortLabel: 'Physical', order: 4 },
  EQUIVALENCE: { id: 'EQUIVALENCE', label: '등가성 · 형식검증', shortLabel: 'Formal/LEC', order: 5 },
  GENERAL: { id: 'GENERAL', label: '기타 Sanity', shortLabel: 'Sanity', order: 6 },
}

export type SanityItemMeta = {
  id: string
  title: string
  shortTitle: string
  domain: SanityDomain
  domainLabel: string
  isCustom: boolean
}

const KNOWN_ITEMS: Record<string, { title: string; shortTitle: string; domain: SanityDomain }> = {
  gca_constraints: { title: 'GCA 제약조건 검사', shortTitle: 'GCA', domain: 'CONSTRAINT' },
  gca: { title: 'GCA 제약조건 검사', shortTitle: 'GCA', domain: 'CONSTRAINT' },
  sta_timing: { title: 'STA 타이밍 검사', shortTitle: 'STA', domain: 'CONSTRAINT' },
  pt_timing: { title: 'PrimeTime 타이밍 검사', shortTitle: 'PT STA', domain: 'CONSTRAINT' },
  vclp_low_power: { title: 'VC LP 저전력 검사', shortTitle: 'VC LP', domain: 'POWER' },
  vclp: { title: 'VC LP 저전력 검사', shortTitle: 'VC LP', domain: 'POWER' },
  upf_check: { title: 'UPF 전력 의도 검사', shortTitle: 'UPF', domain: 'POWER' },
  emir_check: { title: 'EM/IR 드롭 검사', shortTitle: 'EM/IR', domain: 'POWER' },
  redhawk_emir: { title: 'RedHawk EM/IR 검사', shortTitle: 'RedHawk', domain: 'POWER' },
  spyglass_lint: { title: 'SpyGlass Lint 검사', shortTitle: 'SG Lint', domain: 'RTL' },
  spyglass_cdc: { title: 'SpyGlass CDC 검사', shortTitle: 'SG CDC', domain: 'RTL' },
  spyglass_rdc: { title: 'SpyGlass RDC 검사', shortTitle: 'SG RDC', domain: 'RTL' },
  cdc_check: { title: 'CDC 클럭 도메인 검사', shortTitle: 'CDC', domain: 'RTL' },
  rdc_check: { title: 'RDC 리셋 도메인 검사', shortTitle: 'RDC', domain: 'RTL' },
  drc_check: { title: 'DRC 설계 규칙 검사', shortTitle: 'DRC', domain: 'PHYSICAL' },
  lvs_check: { title: 'LVS 레이아웃-회로 일치 검사', shortTitle: 'LVS', domain: 'PHYSICAL' },
  erc_check: { title: 'ERC 전기적 규칙 검사', shortTitle: 'ERC', domain: 'PHYSICAL' },
  antenna_check: { title: 'Antenna 규칙 검사', shortTitle: 'Antenna', domain: 'PHYSICAL' },
  esd_check: { title: 'ESD 보호 규칙 검사', shortTitle: 'ESD', domain: 'PHYSICAL' },
  lec_check: { title: 'LEC 논리 등가성 검사', shortTitle: 'LEC', domain: 'EQUIVALENCE' },
  formality_lec: { title: 'Formality 등가성 검사', shortTitle: 'Formality', domain: 'EQUIVALENCE' },
  conformal_lec: { title: 'Conformal LEC 검사', shortTitle: 'Conformal', domain: 'EQUIVALENCE' },
}

const KNOWN_FAMILIES: Record<string, { label: string; domain: SanityDomain }> = {
  GCA: { label: 'GCA', domain: 'CONSTRAINT' },
  PT: { label: 'PrimeTime', domain: 'CONSTRAINT' },
  PRIMETIME: { label: 'PrimeTime', domain: 'CONSTRAINT' },
  TEMPUS: { label: 'Tempus', domain: 'CONSTRAINT' },
  STA: { label: 'STA', domain: 'CONSTRAINT' },
  SDC: { label: 'SDC', domain: 'CONSTRAINT' },
  VCLP: { label: 'VC LP', domain: 'POWER' },
  UPF: { label: 'UPF', domain: 'POWER' },
  REDHAWK: { label: 'RedHawk', domain: 'POWER' },
  VOLTUS: { label: 'Voltus', domain: 'POWER' },
  EMIR: { label: 'EM/IR', domain: 'POWER' },
  SPYGLASS: { label: 'SpyGlass', domain: 'RTL' },
  VCSPYGLASS: { label: 'VC SpyGlass', domain: 'RTL' },
  LINT: { label: 'Lint', domain: 'RTL' },
  CDC: { label: 'CDC', domain: 'RTL' },
  RDC: { label: 'RDC', domain: 'RTL' },
  CALIBRE: { label: 'Calibre', domain: 'PHYSICAL' },
  ICV: { label: 'ICV', domain: 'PHYSICAL' },
  PEGASUS: { label: 'Pegasus', domain: 'PHYSICAL' },
  DRC: { label: 'DRC', domain: 'PHYSICAL' },
  LVS: { label: 'LVS', domain: 'PHYSICAL' },
  ERC: { label: 'ERC', domain: 'PHYSICAL' },
  ANTENNA: { label: 'Antenna', domain: 'PHYSICAL' },
  ESD: { label: 'ESD', domain: 'PHYSICAL' },
  FORMALITY: { label: 'Formality', domain: 'EQUIVALENCE' },
  CONFORMAL: { label: 'Conformal', domain: 'EQUIVALENCE' },
  LEC: { label: 'LEC', domain: 'EQUIVALENCE' },
  JASPER: { label: 'Jasper', domain: 'EQUIVALENCE' },
}

const ACRONYMS = new Set([
  'gca', 'sta', 'sdc', 'vclp', 'upf', 'lp', 'rtl', 'cdc', 'rdc', 'drc', 'lvs',
  'erc', 'esd', 'lec', 'em', 'ir', 'emir', 'icv', 'pt', 'pv', 'dft', 'atpg',
  'mbist', 'clp', 'erc', 'opc', 'cmp', 'dfm', 'eco', 'cts', 'si', 'ocv',
])

function humanizeItemId(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return '항목 미분류'
  return trimmed
    .split(/[_\-./\s]+/)
    .filter(Boolean)
    .map(token => {
      const lower = token.toLowerCase()
      if (ACRONYMS.has(lower)) return lower.toUpperCase()
      return lower.charAt(0).toUpperCase() + lower.slice(1)
    })
    .join(' ')
}

function inferDomain(itemId: string, families: string[] = []): SanityDomain {
  for (const fam of families) {
    const key = fam.trim().toUpperCase()
    if (KNOWN_FAMILIES[key]) return KNOWN_FAMILIES[key].domain
  }
  const low = `${itemId} ${families.join(' ')}`.toLowerCase()
  if (/(gca|sta|timing|sdc|clock|constraint|primetime|tempus|si_|ocv)/.test(low)) return 'CONSTRAINT'
  if (/(vclp|low_power|power|upf|emir|redhawk|voltus|ir_drop|pg_)/.test(low)) return 'POWER'
  if (/(spyglass|lint|cdc|rdc|rtl|hdl|dft|atpg)/.test(low)) return 'RTL'
  if (/(drc|lvs|erc|antenna|esd|calibre|icv|pegasus|pv_|dfm|metal|via|fill)/.test(low)) return 'PHYSICAL'
  if (/(lec|formality|conformal|equiv|formal|jasper)/.test(low)) return 'EQUIVALENCE'
  return 'GENERAL'
}

export function formatFamilyLabel(family?: string | null): string {
  if (!family) return '도구 미분류'
  const key = family.trim().toUpperCase()
  return KNOWN_FAMILIES[key]?.label || family
}

export function getSanityItemMeta(itemId?: string | null, families: string[] = []): SanityItemMeta {
  const cleanId = (itemId || '').trim()
  const lower = cleanId.toLowerCase()
  const known = KNOWN_ITEMS[lower]
  if (known) {
    return {
      id: cleanId,
      title: known.title,
      shortTitle: known.shortTitle,
      domain: known.domain,
      domainLabel: SANITY_DOMAIN_META[known.domain].label,
      isCustom: false,
    }
  }
  const domain = inferDomain(cleanId, families)
  const title = humanizeItemId(cleanId)
  return {
    id: cleanId,
    title,
    shortTitle: title.length > 18 ? `${title.slice(0, 17)}…` : title,
    domain,
    domainLabel: SANITY_DOMAIN_META[domain].label,
    isCustom: true,
  }
}

const TARGET_FIELD_KEYS = [
  'object', 'check_point', 'target', 'endpoint', 'pin', 'net', 'signal',
  'instance', 'cell', 'module', 'power_domain', 'supply_net', 'layer',
  'compare_point', 'keypoint', 'file', 'rule',
] as const

const CODE_FIELD_KEYS = ['code', 'rule', 'rule_id', 'check_id', 'check_point', 'tag'] as const

const CONTEXT_FIELD_DEFS: { key: string; label: string }[] = [
  { key: 'mode', label: '모드' },
  { key: 'scenario', label: '시나리오' },
  { key: 'corner', label: '코너' },
  { key: 'power_domain', label: '전원 도메인' },
  { key: 'domain', label: '도메인' },
  { key: 'clock', label: '클럭' },
  { key: 'layer', label: '레이어' },
  { key: 'module', label: '모듈' },
  { key: 'severity', label: '심각도' },
  { key: 'category', label: '분류' },
]

function nonEmptyString(value: unknown): string {
  if (value == null) return ''
  const s = typeof value === 'object' ? JSON.stringify(value) : String(value)
  return s.trim()
}

export function extractRecordTarget(fields: Record<string, unknown>, fallbackId: string): string {
  for (const key of TARGET_FIELD_KEYS) {
    const val = nonEmptyString(fields[key])
    if (val) return val
  }
  return fallbackId
}

export function extractRecordCode(fields: Record<string, unknown>): string {
  for (const key of CODE_FIELD_KEYS) {
    const val = nonEmptyString(fields[key])
    if (val) return val
  }
  return ''
}

export function extractRecordContext(fields: Record<string, unknown>): { label: string; value: string } {
  for (const def of CONTEXT_FIELD_DEFS) {
    const val = nonEmptyString(fields[def.key])
    if (val) return { label: def.label, value: val }
  }
  return { label: '컨텍스트', value: '—' }
}
