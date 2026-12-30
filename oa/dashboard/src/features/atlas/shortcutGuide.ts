import { shortcutLabel } from '@/lib/shortcuts'
import i18n from '@/lib/i18n'

export type ShortcutRow = { keys: string[]; label: string }
/** `pages` are page names, or the `data-shortcut-screen` of a screen inside one. */
export type ShortcutGroup = { title: string; pages?: string[]; rows: ShortcutRow[] }

/** Press G, then one of these. */
export const PAGE_KEYS: Record<string, string> = {
  home: 'h', versions: 'v', workbench: 's', review: 'r', 'area-power': 'a', timing: 't', floorplan: 'f',
}

const mod = (combo: string) => shortcutLabel(`mod+${combo}`)

/** Every shortcut that works today. Rows describe the handlers in the screens; change both together. */
export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  { get title() { return i18n.t('도면') }, pages: ['floorplan'], rows: [
    { keys: ['F'], get label() { return i18n.t('화면 맞춤') } },
    { keys: ['↑ ↓ ← →'], get label() { return i18n.t('화면 이동 · Shift는 빠르게') } },
    { keys: ['Space'], get label() { return i18n.t('누른 채 드래그해 이동') } },
    { keys: ['K'], get label() { return i18n.t('자 · Shift+K 모두 지우기') } },
    { keys: ['U'], get label() { return i18n.t('영역 측정 · Shift+U 모두 지우기') } },
    { keys: ['S'], get label() { return i18n.t('영역 캡처 · Shift+S 화면 전체') } },
    { keys: ['Esc'], get label() { return i18n.t('도구 닫기 → 선택 해제 → 모듈 강조 해제') } },
  ] },
  { get title() { return i18n.t('편집') }, pages: ['floorplan'], rows: [
    { keys: [mod('Z')], get label() { return i18n.t('실행 취소 · 매크로, Blockage, Bound') } },
    { keys: [shortcutLabel('mod+shift+Z')], get label() { return i18n.t('다시 실행') } },
    { keys: [mod('A')], get label() { return i18n.t('매크로 전체 선택') } },
    { keys: ['↑ ↓ ← →'], get label() { return i18n.t('선택한 매크로 이동 · Shift는 10배') } },
    { keys: ['R'], get label() { return i18n.t('90° 회전 · Shift+R 반대로') } },
    { keys: ['Delete'], get label() { return i18n.t('선택한 Blockage · 측정 영역 삭제') } },
    { keys: [mod('K')], get label() { return i18n.t('AI 커맨드 열기') } },
  ] },
  { get title() { return i18n.t('TOP 플래닝') }, pages: ['floorplan-top'], rows: [
    { keys: ['F'], get label() { return i18n.t('화면 맞춤') } },
    { keys: ['↑ ↓ ← →'], get label() { return i18n.t('화면 이동 · 배치 도구에서는 선택한 블록 이동') } },
    { keys: ['Space'], get label() { return i18n.t('누른 채 드래그해 이동') } },
    { keys: ['K'], get label() { return i18n.t('자 · Shift+K 모두 지우기') } },
    { keys: ['R'], get label() { return i18n.t('배치 도구에서 90° 회전 · Shift+R 반대로') } },
    { keys: [mod('A')], get label() { return i18n.t('블록 전체 선택') } },
    { keys: [mod('Z')], get label() { return i18n.t('실행 취소') } },
    { keys: [shortcutLabel('mod+shift+Z')], get label() { return i18n.t('다시 실행') } },
    { keys: [mod('K')], get label() { return i18n.t('AI 커맨드 열기') } },
    { keys: ['Esc'], get label() { return i18n.t('도구 닫기 → 선택 해제') } },
  ] },
  { get title() { return i18n.t('Sanity 검토') }, pages: ['workbench'], rows: [
    { keys: ['J', 'K'], get label() { return i18n.t('다음 · 이전 그룹') } },
    { keys: ['A'], get label() { return i18n.t('근거 채택하고 다음 그룹') } },
    { keys: ['E'], get label() { return i18n.t('하단 원문 ↔ 분포') } },
    { keys: ['M'], get label() { return i18n.t('상세 검토 ↔ 일괄 매트릭스') } },
  ] },
  { get title() { return i18n.t('어디서나') }, rows: [
    { keys: ['/'], get label() { return i18n.t('이 화면의 검색창으로') } },
    { keys: [mod('B')], get label() { return i18n.t('사이드바 접기 · 펼치기') } },
    { keys: ['?'], get label() { return i18n.t('단축키 보기') } },
  ] },
]
