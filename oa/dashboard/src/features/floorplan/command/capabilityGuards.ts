/** Pre-execution data-pack & write-permission capability guard (`guardPlanCapabilities`). */
import { type FloorplanAiPlanEnvelope } from '../floorplanCommandSchema'
import {
  type FloorplanCommandHost,
  resolveTargetPanes,
} from './engineTypesAndMatchers'
import i18n from '@/lib/i18n'

export function guardPlanCapabilities(
  envelope: FloorplanAiPlanEnvelope,
  host: FloorplanCommandHost,
): FloorplanAiPlanEnvelope {
  if (envelope.mode !== 'execute' || !envelope.actions?.length) return envelope
  const focusedPane = host.panes.find(p => p.paneId === host.focusedPaneId) || host.panes[0] || null
  const hasCompare = Boolean(host.detail?.compare_scene)
  const siblingCount = host.detail?.sibling_steps?.length || 0

  for (const act of envelope.actions) {
    const targetPane = 'pane' in act && act.pane !== undefined
      ? (resolveTargetPanes(host, act.pane)[0] || focusedPane)
      : focusedPane
    const paneHasCts = Boolean(targetPane?.ctsPackStore)
    const paneHasScan = Boolean(targetPane?.hasScanPack || targetPane?.scanPackStore)
    const paneHasRouting = Boolean(targetPane?.hasRoutingPack || targetPane?.routingPackStore)
    const paneHasPins = Boolean(targetPane?.pinPackStore)
    const paneHasPmk = Boolean(targetPane?.hasPmkPack || targetPane?.pmkPackSummary || targetPane?.pmkPackStore)
    const paneHasNetRoutes = Boolean(targetPane?.hasNetRoutePack)
    const paneHasConnectivity = Boolean(targetPane?.hasConnectivityPack)

    if (!paneHasCts && (act.type === 'cts.focus_sink' || act.type === 'cts.open_tab' || act.type === 'cts.open_tree_split' || (act.type === 'cts.set_state' && act.enabled !== false))) {
      return {
        mode: 'unsupported',
        reply: i18n.t('현재 버전에 CTS 팩(DAFPCTS1)이 로드되지 않아 CTS 분석을 수행할 수 없습니다.'),
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: i18n.t('현재 버전에 CTS 팩(DAFPCTS1)이 업로드되지 않았습니다.'),
          alternatives: [
            { label: i18n.t('Cell Density 히트맵 보기'), prompt: 'Cell Density 히트맵 켜줘' },
            { label: i18n.t('모듈 전체 색칠'), prompt: '모듈 전체 색칠해줘' },
          ],
        },
      }
    }
    if (!paneHasScan && (act.type === 'scan.focus_occ_cluster' || act.type === 'scan.focus_chain' || act.type === 'scan.open_tab' || (act.type === 'scan.set_state' && act.enabled !== false))) {
      return {
        mode: 'unsupported',
        reply: i18n.t('현재 버전에 Scan 팩(DAFPSCAN)이 로드되지 않아 Scan/OCC 분석을 수행할 수 없습니다.'),
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: i18n.t('현재 버전에 Scan 팩(DAFPSCAN)이 업로드되지 않았습니다.'),
          alternatives: [
            { label: i18n.t('Cell Density 히트맵 보기'), prompt: 'Cell Density 히트맵 켜줘' },
          ],
        },
      }
    }
    if (!paneHasRouting && act.type === 'heatmap.set' && act.mode === 'routing_density') {
      return {
        mode: 'unsupported',
        reply: i18n.t('현재 버전에 Routing 팩(DAFPRTG1)이 업로드되지 않아 Routing Congestion 히트맵을 표시할 수 없습니다.'),
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: i18n.t('현재 버전에 Routing 팩(DAFPRTG1)이 업로드되지 않았습니다.'),
          alternatives: [
            { label: i18n.t('Cell Density 히트맵 보기'), prompt: 'Cell Density 히트맵 켜줘' },
            { label: i18n.t('LVT 40%+ 히트맵 보기'), prompt: 'LVT 히트맵 켜고 40% 이상만 보여줘' },
          ],
        },
      }
    }
    if (!paneHasPins && act.type === 'pins.set_state' && act.enabled !== false) {
      return {
        mode: 'unsupported',
        reply: i18n.t('현재 버전에 물리 핀 팩(DAFPPIN1)이 없어 물리 핀 오버레이를 표시할 수 없습니다.'),
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: i18n.t('현재 버전에 DAFPPIN1 물리 핀 팩이 업로드되지 않았습니다.'),
          alternatives: [
            { label: i18n.t('IO Pin 레이어 켜기'), prompt: 'IO 핀 레이어 켜줘' },
          ],
        },
      }
    }
    if (!paneHasPmk && act.type === 'pmk.set_state' && act.enabled !== false) {
      return {
        mode: 'unsupported',
        reply: i18n.t('현재 버전에 PMK 셀 팩(DAFPPMK1)이 없어 PMK 오버레이를 표시할 수 없습니다.'),
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: i18n.t('현재 버전에 DAFPPMK1 PMK 셀 팩이 없거나 분류된 PMK 셀이 0개입니다.'),
          alternatives: [
            { label: i18n.t('Cell Density 히트맵 보기'), prompt: 'Cell Density 히트맵 켜줘' },
          ],
        },
      }
    }
    if (!paneHasNetRoutes && ((act.type === 'routes.set_state' && act.enabled !== false) || act.type === 'routes.search' || act.type === 'routes.focus_pin')) {
      return {
        mode: 'unsupported',
        reply: i18n.t('현재 버전에 Net Routes 팩(DAFPNET1)이 없어 배선 오버레이/검색을 실행할 수 없습니다.'),
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: i18n.t('현재 버전에 DAFPNET1 배선 팩이 업로드되지 않았습니다.'),
          alternatives: [
            { label: i18n.t('Routing 혼잡도 히트맵 보기'), prompt: 'Routing 혼잡도 히트맵 켜줘' },
          ],
        },
      }
    }
    if (
      !paneHasConnectivity &&
      ((act.type === 'flyline.set_state' && act.enabled !== false && !act.clear) ||
        (act.type === 'sandbox.auto_place' && Boolean(act.flyline) && act.flyline?.basis !== 'diagram') ||
        (act.type === 'datapath.import_mermaid' && act.operation === 'extract') ||
        act.type === 'schematic.open_split' ||
        (act.type === 'schematic.trace' && !act.clear) ||
        (act.type === 'split.set_pane_view' && act.viewMode === 'schematic'))
    ) {
      return {
        mode: 'unsupported',
        reply: i18n.t('현재 버전에 통합 Netlist 팩(DAFPNETL)이 없어 Data Flyline / Schematic Trace / Flyline 기준 배치를 실행할 수 없습니다.'),
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: i18n.t('현재 버전에 DAFPNETL Netlist 팩이 업로드되지 않았습니다.'),
          alternatives: [
            { label: i18n.t('모듈 전체 색칠'), prompt: '모듈 전체 색칠해줘' },
          ],
        },
      }
    }
    if (!hasCompare && siblingCount <= 1 && act.type === 'heatmap.set_delta' && act.enabled && !act.compareStep && !act.compareFpId) {
      return {
        mode: 'unsupported',
        reply: i18n.t('비교할 이전 스텝이나 다른 Floorplan 버전이 없어 밀도 차이(Δ) 비교를 실행할 수 없습니다.'),
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: i18n.t('비교 가능한 다른 스텝/버전이 존재하지 않습니다.'),
          alternatives: [
            { label: i18n.t('현재 Cell Density 보기'), prompt: 'Cell Density 히트맵 켜줘' },
          ],
        },
      }
    }
    if (!host.canWrite && (act.type === 'review.save' || act.type === 'proposal.save' || act.type === 'auto_place.run' || act.type === 'auto_place.save_decision' || act.type === 'auto_place.register_golden' || act.type === 'auto_place.build_playbook_loo' || act.type === 'heatmap.save_target_lvt' || act.type === 'checklist.save_template' || act.type === 'scope.set_top_block')) {
      return {
        mode: 'unsupported',
        reply: i18n.t('현재 계정은 읽기 전용 권한이라 리뷰·제안·Target LVT·체크리스트 템플릿·TOP 블록 지정을 DB에 저장할 수 없습니다.'),
        unsupported: {
          reasonCode: 'permission_denied',
          missingRequirement: i18n.t('현재 프로젝트/블록의 쓰기 권한(can_write)이 필요합니다.'),
          alternatives: [
            { label: i18n.t('현재 화면 스냅샷 캡처'), prompt: '화면 스냅샷 캡처해줘' },
          ],
        },
      }
    }
    if (act.type === 'preset.save' && act.scope === 'shared' && !host.canManageSharedViewerPresets) {
      return {
        mode: 'unsupported',
        reply: i18n.t('현재 계정에 팀 표준 프리셋 저장 권한이 없습니다. 개인 프리셋(personal)으로 저장해 보세요.'),
        unsupported: {
          reasonCode: 'permission_denied',
          missingRequirement: i18n.t('팀 표준 프리셋 관리 권한이 필요합니다.'),
          alternatives: [
            { label: i18n.t('개인 프리셋으로 저장'), prompt: `개인 프리셋 '${act.name}'으로 저장해줘` },
          ],
        },
      }
    }
  }
  return envelope
}
