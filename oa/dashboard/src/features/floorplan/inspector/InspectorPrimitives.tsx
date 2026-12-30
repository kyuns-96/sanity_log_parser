import { Check, Eraser, Paintbrush, Palette, Sparkles, X } from 'lucide-react'
import { CELL_PAINT_PALETTE } from '../canvas/cellPaintOverlay'
import type { CtsColorMode } from '../ctsPack'
import type { ChecklistViewConfig, MacroBox } from '../floorplanApi'
import { MODULE_PALETTE, type ModuleLayer } from '../moduleContours'
import { paintModulePaths, unpaintModulePaths } from '../paintHelpers'
import type { LinkedPaneBannerInfo } from './inspectorTypes'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export const KIND_LABELS: Record<MacroBox['kind'], string> = {
  sram: 'SRAM',
  macro: 'Macro',
  subblock: 'Sub-block',
}

export function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

export function fmtMetric(v: unknown, suffix = ''): string {
  if (v === null || v === undefined || v === '') return '—'
  const n = Number(v)
  if (!Number.isFinite(n)) return `${String(v)}${suffix}`
  return `${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}${suffix}`
}

export function fmtAreaUm2(areaUm2: number): string {
  if (areaUm2 >= 1_000_000) return `${(areaUm2 / 1_000_000).toFixed(2)} mm²`
  if (areaUm2 >= 1000) return `${(areaUm2 / 1000).toFixed(1)}k µm²`
  return `${Math.round(areaUm2)} µm²`
}

export function summarizeViewConfig(v: ChecklistViewConfig): string {
  const parts: string[] = []
  if (v.cts?.enabled) {
    const modeMap: Record<CtsColorMode, string> = {
      depth: i18n.t('Depth별'),
      subtree: i18n.t('Branch별'),
      icg: i18n.t('ICG별'),
      latency: 'Latency',
      skew: 'Skew',
      slew: 'Slew',
      clock: i18n.t('Clock별'),
      bound: i18n.t('Bound 이탈'),
    }
    parts.push(`CTS ${modeMap[v.cts.colorBy] || v.cts.colorBy}`)
    if (v.cts.showTrunkRoutes || v.cts.showLeafRoutes) {
      parts.push(v.cts.routeColorBy === 'metal' ? i18n.t('Metal 배선') : i18n.t('Clock 배선'))
    }
    if (v.cts.showBounds) parts.push('Bounds')
  } else {
    if (v.colorBy === 'bist') parts.push(i18n.t('BIST 그룹'))
    else parts.push('Hard Macro')
  }
  if (v.cts?.longestPathClockIds?.length) {
    parts.push(`Longest Path ${v.cts.longestPathClockIds.length}`)
  }
  if (v.moduleLayers.length > 0) parts.push(`Instance ${v.moduleLayers.length}`)
  if (v.highlightAhb) parts.push(i18n.t('AHB 외곽선'))
  if (v.layers.datapaths) parts.push('Data-path')
  parts.push(`${Math.round((v.zoom || 1) * 100)}%`)
  return parts.join(' · ')
}

/**
 * Renders a hierarchical instance path in a bounded single line:
 * when space is tight, the shared parent prefix truncates first so the leaf segment(s) stay readable.
 */
export function HierPathText({
  path,
  className,
  tailSegments = 1,
}: {
  path: string
  className?: string
  tailSegments?: number
}) {
  let splitIdx = -1
  let cursor = path.length
  for (let i = 0; i < tailSegments; i++) {
    const idx = path.lastIndexOf('/', cursor - 1)
    if (idx <= 0) {
      splitIdx = -1
      break
    }
    splitIdx = idx
    cursor = idx
  }
  if (splitIdx <= 0 || splitIdx >= path.length - 1) {
    return (
      <span className={`fp-inst-path${className ? ` ${className}` : ''}`}>
        <strong className="fp-inst-leaf is-only">{path}</strong>
      </span>
    )
  }
  const prefix = path.slice(0, splitIdx)
  const leaf = path.slice(splitIdx + 1)
  return (
    <span className={`fp-inst-path${className ? ` ${className}` : ''}`}>
      <span className="fp-inst-prefix">{prefix}</span>
      <span className="fp-inst-sep" aria-hidden="true">/</span>
      <strong className="fp-inst-leaf">{leaf}</strong>
    </span>
  )
}

export function InspectorPaneBanner({ banner }: { banner: LinkedPaneBannerInfo }) {
  const { t } = useTranslation()
  return (
    <div className={`fp-inspector-pane-banner${banner.isSecondary ? ' is-secondary' : ''}`}>
      <span className="fp-inspector-pane-pill">
        <i className="fp-pane-badge-dot" aria-hidden="true" />
        {t('창 {{paneNumber}} 연동', { paneNumber: banner.paneNumber })}
      </span>
      {banner.contextText && (
        <span className="fp-inspector-pane-ctx" title={banner.contextText}>
          {banner.contextText}
        </span>
      )}
      {banner.isSecondary && banner.onFocusPrimary && (
        <button
          type="button"
          className="fp-inspector-pane-jump"
          onClick={banner.onFocusPrimary}
          title={t('체크리스트·리뷰 편집을 위해 기준 창으로 이동')}
        >
          {t('기준 창')}
        </button>
      )}
    </div>
  )
}

export function SelectedModulesPaintBar({
  selectedModules,
  moduleLayers,
  anyPainted,
  uniformColor,
  allowExtendedControls,
  onModuleLayersChange,
  onSelectedModulesChange,
}: {
  selectedModules: string[]
  moduleLayers: ModuleLayer[]
  anyPainted: boolean
  uniformColor: string | null
  allowExtendedControls: boolean
  onModuleLayersChange: (next: ModuleLayer[]) => void
  onSelectedModulesChange?: (next: string[]) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="fp-insp-paint-bar" role="group" aria-label={t('선택 모듈 색칠')}>
      <span
        className="fp-insp-paint-lbl"
        title={allowExtendedControls ? t('선택한 모듈의 인스턴스를 원하는 색으로 칠합니다') : undefined}
      >
        <Paintbrush size={11} aria-hidden="true" />
        <Trans t={t} i18nKey="<b>{{selectedModuleCount}}</b>개" values={{ selectedModuleCount: selectedModules.length }} components={{ b: <b /> }} />
      </span>
      <div className="fp-insp-paint-swatches">
        {CELL_PAINT_PALETTE.map(sw => {
          const active = uniformColor === sw.hex.toLowerCase()
          return (
            <button
              key={sw.hex}
              type="button"
              className={`fp-cell-swatch${active ? ' is-active' : ''}`}
              style={{ backgroundColor: sw.hex }}
              aria-label={t('{{label}}으로 모듈 색칠', { label: sw.label })}
              title={allowExtendedControls ? t('{{label}} 색칠 ({{count}}개 모듈)', { label: sw.label, count: selectedModules.length }) : t('{{label}} 색칠', { label: sw.label })}
              onClick={() => onModuleLayersChange(paintModulePaths(moduleLayers, selectedModules, sw.hex))}
            >
              {active && <Check size={9} strokeWidth={3} aria-hidden="true" />}
            </button>
          )
        })}
        {allowExtendedControls && (
          <label
            className="fp-cell-swatch is-custom"
            title={t('직접 색상 선택')}
          >
            <Palette size={10} aria-hidden="true" />
            <input
              type="color"
              aria-label={t('직접 색상 선택하여 모듈 색칠')}
              value={uniformColor || '#ef4444'}
              onChange={e => onModuleLayersChange(paintModulePaths(moduleLayers, selectedModules, e.target.value))}
            />
          </label>
        )}
      </div>
      <div className="fp-insp-paint-ops">
        {allowExtendedControls && (
          <button
            type="button"
            disabled={selectedModules.length < 2}
            className="fp-cell-bar-btn"
            title={t('선택한 모듈들을 서로 다른 고대비 색으로 한꺼번에 색칠')}
            onClick={() =>
              onModuleLayersChange(
                paintModulePaths(moduleLayers, selectedModules, MODULE_PALETTE[0], { distinctColors: true }),
              )
            }
          >
            <Sparkles size={10} aria-hidden="true" />
            <span>{t('각각')}</span>
          </button>
        )}
        <button
          type="button"
          className="fp-cell-bar-btn"
          disabled={!anyPainted}
          title={allowExtendedControls ? t('선택한 모듈 색칠 지우기') : undefined}
          onClick={() => {
            onModuleLayersChange(unpaintModulePaths(moduleLayers, selectedModules))
            onSelectedModulesChange?.([])
          }}
        >
          <Eraser size={10} aria-hidden="true" />
          <span>{t('지우기')}</span>
        </button>
        {onSelectedModulesChange && (
          <button
            type="button"
            className="fp-cell-bar-icon-btn"
            title={allowExtendedControls ? t('모듈 선택 해제') : undefined}
            aria-label={t('모듈 선택 해제')}
            onClick={() => onSelectedModulesChange([])}
          >
            <X size={12} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  )
}
