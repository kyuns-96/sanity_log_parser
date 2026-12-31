import i18n from '@/lib/i18n'

export interface DrcMessage { id: keyof typeof MESSAGES; values: Record<string, string | number> }

const MESSAGES = {
  containment: (values: DrcMessage['values']) => i18n.t('매크로 {{name}}이(가) 코어/다이 경계를 이탈했습니다.', values),
  hardBlockage: (values: DrcMessage['values']) => i18n.t('매크로 {{name}}이(가) Hard Blockage({{name2}})와 겹칩니다.', values),
  smallHalo: (values: DrcMessage['values']) => i18n.t('매크로 {{name}} Halo({{minH}}µm)가 권장 최소값({{haloMin}}µm) 미만입니다.', values),
  boundaryGap: (values: DrcMessage['values']) => i18n.t('매크로 {{name}}와 경계 사이 좁은 간격({{value}}µm < {{bMin}}µm).', values),
  ioKeepout: (values: DrcMessage['values']) => i18n.t('매크로 {{name}}이(가) I/O 핀({{name2}}) 여유 공간({{ioKeep}}µm)을 침범했습니다.', values),
  pdnGrid: (values: DrcMessage['values']) => i18n.t('매크로 {{name}} 원점이 PDN 전력 격자에서 어긋남 (Δx={{errX}}µm, Δy={{errY}}µm).', values),
  bodyOverlap: (values: DrcMessage['values']) => i18n.t('매크로 본체 겹침: {{name}} ↔ {{name2}}', values),
  haloOverlap: (values: DrcMessage['values']) => i18n.t('매크로 Halo 겹침: {{name}} ↔ {{name2}}', values),
  narrowChannel: (values: DrcMessage['values']) => i18n.t('좁은 채널 ({{minGap}}µm < {{chMin}}µm): {{name}} ↔ {{name2}}', values),
  narrowPocket: (values: DrcMessage['values']) => i18n.t('표준 셀 배치 불가 좁은 포켓 구역 ({{pbox}}×{{pbox2}}µm)', values),
}

/** The DRC worker has no language setting, so it sends an id and values and the screen writes the sentence. */
export const drcMessage = ({ id, values }: DrcMessage) => MESSAGES[id](values)
