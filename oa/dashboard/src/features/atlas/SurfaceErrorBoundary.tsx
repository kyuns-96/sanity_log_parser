import { Component } from 'react'
import type { ReactNode } from 'react'
import i18n from '@/lib/i18n'

/** Contains a failed screen (render error or missing route chunk) so the sidebar and other screens stay usable. */
export default class SurfaceErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (!this.state.failed) return this.props.children
    return <main className="atlas-home">
      <div role="alert"><h1>{i18n.t('화면을 열지 못했습니다.')}</h1><p>{i18n.t('새 버전이 배포되었거나 화면을 표시하는 중 오류가 발생했습니다. 새로고침하면 현재 주소의 화면을 다시 엽니다.')}</p></div>
      <button type="button" className="atlas-button" onClick={() => location.reload()}>{i18n.t('새로고침')}</button>
    </main>
  }
}
