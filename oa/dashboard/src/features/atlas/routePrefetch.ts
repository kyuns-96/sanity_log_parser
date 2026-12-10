export const routeLoaders = {
  versions: () => import('./VersionInventoryPage'),
  workbench: () => import('@/features/workspace/Workspace'),
  'area-power': () => import('@/features/area-power/App'),
  timing: () => import('@/features/timing/TimingPage'),
  floorplan: () => import('@/features/floorplan/FloorplanReviewPage'),
  review: () => import('./AtlasRouteSurface').then(m => ({ default: m.AtlasRouteSurface })),
  admin: () => import('./AtlasRouteSurface').then(m => ({ default: m.AtlasRouteSurface })),
} as const

const prefetched = new Set<string>()

export function prefetchDashboardPage(page: string): void {
  if (prefetched.has(page)) return
  const loader = routeLoaders[page as keyof typeof routeLoaders]
  if (!loader) return
  prefetched.add(page)
  void loader().catch(() => {
    prefetched.delete(page)
  })
}
