import { appPathname } from '@/lib/appUrl'

// Snapshot the browser entry route once before main.tsx rewrites /workspace to
// /?page=workbench via history.replaceState. This keeps the server API boundary
// deterministic regardless of module import or lazy-loading order.
const initialPath = typeof location !== 'undefined' ? appPathname() : ''
const productionDocument = typeof location !== 'undefined' && initialPath === '/'

export const entryApplicationPath = () => initialPath
export const productionWorkbench = () => productionDocument
