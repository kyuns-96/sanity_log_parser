import { entryApplicationPath } from '@/lib/entryMode'
import React from 'react'
import ReactDOM from 'react-dom/client'
import DashboardNavigation from '@/features/atlas/DashboardNavigation'
import { ToastHost } from '@/components/ui/toast'
import { initializeColorMode } from '@/lib/colorMode'
import { holdScrollPosition } from '@/lib/holdScroll'
import { appPathname, appUrl } from '@/lib/appUrl'
import 'pretendard/dist/web/variable/pretendardvariable.css'
import '@/styles/global-shell.css'
import '@/styles/live-workbench.css'
import '@/styles/button-motion.css'
import '@/styles/color-mode.css'
import '@/styles/select-controls.css'
import '@/styles/sidebar-layout.css'
import '@/features/area-power/styles.css'
import '@/styles/module-navigation.css'
import '@/styles/atlas.css'
import '@/styles/stable-layout.css'
// Access-form classes (am-*) are also used by home/version dialogs; load after the global overrides,
// matching the order the admin chunk always had.
import '@/features/access/access.css'

const App = React.lazy(() => import('@/features/review/BundleReviewApp'))
const Workspace = React.lazy(() => import('@/features/workspace/Workspace'))
document.documentElement.classList.add('studio-system')
initializeColorMode()
holdScrollPosition(document.getElementById('root')!)

if (['/workspace', '/workspace/'].includes(entryApplicationPath())) {
  const target = new URL(appUrl('/'), location.origin)
  target.search = location.search
  target.searchParams.set('page', 'workbench')
  history.replaceState(null, '', target.pathname + target.search)
}
const params = new URLSearchParams(location.search)
const applicationPath = appPathname()
const productionWorkbench = applicationPath === '/' && params.get('page') === 'workbench'
const workspace = productionWorkbench || applicationPath === '/workspace' || applicationPath === '/workspace/'
const dashboard = applicationPath === '/'
if (dashboard) document.title = 'Design Atlas'
else if (workspace) document.title = '로그 워크스페이스 | Design Atlas'
ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><ToastHost />{dashboard ? <DashboardNavigation /> : workspace ? <React.Suspense fallback={<p role="status">화면을 불러오고 있습니다…</p>}><Workspace /></React.Suspense> : <React.Suspense fallback={<p role="status">화면을 불러오고 있습니다…</p>}><App /></React.Suspense>}</React.StrictMode>)
