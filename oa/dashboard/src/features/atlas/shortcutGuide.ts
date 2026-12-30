import { shortcutLabel } from '@/lib/shortcuts'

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
  { title: '도면', pages: ['floorplan'], rows: [
    { keys: ['F'], label: '화면 맞춤' },
    { keys: ['↑ ↓ ← →'], label: '화면 이동 · Shift는 빠르게' },
    { keys: ['Space'], label: '누른 채 드래그해 이동' },
    { keys: ['K'], label: '자 · Shift+K 모두 지우기' },
    { keys: ['U'], label: '영역 측정 · Shift+U 모두 지우기' },
    { keys: ['S'], label: '영역 캡처 · Shift+S 화면 전체' },
    { keys: ['Esc'], label: '도구 닫기 → 선택 해제 → 모듈 강조 해제' },
  ] },
  { title: '편집', pages: ['floorplan'], rows: [
    { keys: [mod('Z')], label: '실행 취소 · 매크로, Blockage, Bound' },
    { keys: [shortcutLabel('mod+shift+Z')], label: '다시 실행' },
    { keys: [mod('A')], label: '매크로 전체 선택' },
    { keys: ['↑ ↓ ← →'], label: '선택한 매크로 이동 · Shift는 10배' },
    { keys: ['R'], label: '90° 회전 · Shift+R 반대로' },
    { keys: ['Delete'], label: '선택한 Blockage · 측정 영역 삭제' },
    { keys: [mod('K')], label: 'AI 커맨드 열기' },
  ] },
  { title: 'TOP 플래닝', pages: ['floorplan-top'], rows: [
    { keys: ['F'], label: '화면 맞춤' },
    { keys: ['↑ ↓ ← →'], label: '화면 이동 · 배치 도구에서는 선택한 블록 이동' },
    { keys: ['Space'], label: '누른 채 드래그해 이동' },
    { keys: ['K'], label: '자 · Shift+K 모두 지우기' },
    { keys: ['R'], label: '배치 도구에서 90° 회전 · Shift+R 반대로' },
    { keys: [mod('A')], label: '블록 전체 선택' },
    { keys: [mod('Z')], label: '실행 취소' },
    { keys: [shortcutLabel('mod+shift+Z')], label: '다시 실행' },
    { keys: [mod('K')], label: 'AI 커맨드 열기' },
    { keys: ['Esc'], label: '도구 닫기 → 선택 해제' },
  ] },
  { title: 'Sanity 검토', pages: ['workbench'], rows: [
    { keys: ['J', 'K'], label: '다음 · 이전 그룹' },
    { keys: ['A'], label: '근거 채택하고 다음 그룹' },
    { keys: ['E'], label: '하단 원문 ↔ 분포' },
    { keys: ['M'], label: '상세 검토 ↔ 일괄 매트릭스' },
  ] },
  { title: '어디서나', rows: [
    { keys: ['/'], label: '이 화면의 검색창으로' },
    { keys: [mod('B')], label: '사이드바 접기 · 펼치기' },
    { keys: ['?'], label: '단축키 보기' },
  ] },
]
