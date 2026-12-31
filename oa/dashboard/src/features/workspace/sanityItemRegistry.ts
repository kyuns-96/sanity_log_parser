/**
 * Lookup for Sanity items and tool families.
 *
 * Items are declared in `sanityItemDefinitions.ts`. Any future or company-specific
 * `item_id` / `family` that is not declared yet falls back to a readable name and an
 * inferred domain, so new reports display without frontend changes.
 */
import { SANITY_DOMAIN_META, SANITY_ITEM_DEFINITIONS, SANITY_TOOL_FAMILIES, type SanityDomain, type SanityItemDefinition } from './sanityItemDefinitions'
import i18n from '@/lib/i18n'

export { SANITY_DOMAIN_META, type SanityDomain, type SanityItemDefinition }

export type SanityItemMeta = {
  id: string
  title: string
  shortTitle: string
  domain: SanityDomain
  domainLabel: string
  isCustom: boolean
  /** Declared definition this item_id belongs to (by id or alias). */
  definition?: SanityItemDefinition
}

const DEFINITION_BY_ID = new Map<string, SanityItemDefinition>()
for (const definition of SANITY_ITEM_DEFINITIONS) {
  for (const key of [definition.id, ...(definition.aliases || [])]) DEFINITION_BY_ID.set(key.toLowerCase(), definition)
}

export function getSanityItemDefinition(itemId?: string | null): SanityItemDefinition | undefined {
  return DEFINITION_BY_ID.get((itemId || '').trim().toLowerCase())
}

/** Items every version should receive; absent ones are shown as not submitted. */
export const EXPECTED_SANITY_ITEMS = SANITY_ITEM_DEFINITIONS.filter(definition => definition.expected)

/** Declaration order of an item_id (undeclared items sort after declared ones). */
export function sanityItemOrder(itemId?: string | null): number {
  const definition = getSanityItemDefinition(itemId)
  return definition ? SANITY_ITEM_DEFINITIONS.indexOf(definition) : SANITY_ITEM_DEFINITIONS.length
}

const ACRONYMS = new Set([
  'gca', 'sta', 'sdc', 'vclp', 'upf', 'lp', 'rtl', 'cdc', 'rdc', 'drc', 'lvs',
  'erc', 'esd', 'lec', 'em', 'ir', 'emir', 'icv', 'pt', 'pv', 'dft', 'atpg',
  'mbist', 'clp', 'opc', 'cmp', 'dfm', 'eco', 'cts', 'si', 'ocv',
])

function humanizeItemId(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return i18n.t('항목 미분류')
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
    const known = SANITY_TOOL_FAMILIES[fam.trim().toUpperCase()]
    if (known) return known.domain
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
  if (!family) return i18n.t('도구 미분류')
  return SANITY_TOOL_FAMILIES[family.trim().toUpperCase()]?.label || family
}

export function getSanityItemMeta(itemId?: string | null, families: string[] = []): SanityItemMeta {
  const cleanId = (itemId || '').trim()
  const definition = getSanityItemDefinition(cleanId)
  if (definition) {
    return {
      id: cleanId,
      title: definition.title,
      shortTitle: definition.shortTitle,
      domain: definition.domain,
      domainLabel: SANITY_DOMAIN_META[definition.domain].label,
      isCustom: false,
      definition,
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
  { key: 'mode', get label() { return i18n.t('모드') } },
  { key: 'scenario', get label() { return i18n.t('시나리오') } },
  { key: 'corner', get label() { return i18n.t('코너') } },
  { key: 'power_domain', get label() { return i18n.t('전원 도메인') } },
  { key: 'domain', get label() { return i18n.t('도메인') } },
  { key: 'clock', get label() { return i18n.t('클럭') } },
  { key: 'layer', get label() { return i18n.t('레이어') } },
  { key: 'module', get label() { return i18n.t('모듈') } },
  { key: 'severity', get label() { return i18n.t('심각도') } },
  { key: 'category', get label() { return i18n.t('분류') } },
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
  return { label: i18n.t('컨텍스트'), value: '—' }
}
