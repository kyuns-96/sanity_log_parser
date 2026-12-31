/**
 * Sanity 항목 정의 — 새 항목은 `SANITY_ITEM_DEFINITIONS`에 한 줄을 추가하는 것으로 끝난다.
 *
 * 상태 계산(서버 `review_state`)과 상태 표·진행 막대·보고서 표는 항목과 무관한 공통 코드라
 * 항목을 추가해도 화면 코드를 고치지 않는다. 등록하지 않은 item_id가 들어와도
 * `sanityItemRegistry.ts`가 이름과 영역을 추정해 그대로 표시한다.
 */

import i18n from '@/lib/i18n'

export type SanityDomain = 'CONSTRAINT' | 'POWER' | 'RTL' | 'PHYSICAL' | 'EQUIVALENCE' | 'GENERAL'

export type SanityItemDefinition = {
  /** VWP parser 등록의 item_id (보고서 payload.item_id와 같은 값). */
  id: string
  /** 같은 검사를 뜻하는 다른 item_id. */
  aliases?: readonly string[]
  title: string
  shortTitle: string
  domain: SanityDomain
  /** 이 항목의 보고서를 만드는 도구 family (보고서 payload.family). */
  families: readonly string[]
  /** true면 모든 버전·ECO에서 받아야 하는 항목이다. 보고서가 없으면 '미제출'로 표시한다. */
  expected?: boolean
}

export const SANITY_ITEM_DEFINITIONS: readonly SanityItemDefinition[] = [
  { id: 'gca_constraints', aliases: ['gca'], get title() { return i18n.t('GCA 제약조건 검사') }, shortTitle: 'GCA', domain: 'CONSTRAINT', families: ['GCA'], expected: true },
  // 공개 합성 parser와 데모 자료가 만드는 항목. 운영에서 받기 시작하면 expected를 켠다.
  { id: 'vclp_low_power', aliases: ['vclp'], get title() { return i18n.t('VC LP 저전력 검사') }, shortTitle: 'VC LP', domain: 'POWER', families: ['VCLP'] },
  { id: 'spyglass_lint', get title() { return i18n.t('SpyGlass Lint 검사') }, shortTitle: 'SG Lint', domain: 'RTL', families: ['SPYGLASS'] },
]

export const SANITY_DOMAIN_META: Record<SanityDomain, { id: SanityDomain; label: string; shortLabel: string; order: number }> = {
  CONSTRAINT: { id: 'CONSTRAINT', get label() { return i18n.t('제약 · 타이밍') }, shortLabel: 'Timing/SDC', order: 1 },
  POWER: { id: 'POWER', get label() { return i18n.t('저전력 · 전력') }, shortLabel: 'Low Power', order: 2 },
  RTL: { id: 'RTL', label: 'RTL · Lint · CDC', shortLabel: 'Lint/CDC', order: 3 },
  PHYSICAL: { id: 'PHYSICAL', get label() { return i18n.t('물리 검증 · PV') }, shortLabel: 'Physical', order: 4 },
  EQUIVALENCE: { id: 'EQUIVALENCE', get label() { return i18n.t('등가성 · 형식검증') }, shortLabel: 'Formal/LEC', order: 5 },
  GENERAL: { id: 'GENERAL', get label() { return i18n.t('기타 Sanity') }, shortLabel: 'Sanity', order: 6 },
}

/** 도구 family 표시 이름. 등록하지 않은 family는 받은 값을 그대로 표시한다. */
export const SANITY_TOOL_FAMILIES: Record<string, { label: string; domain: SanityDomain }> = {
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
