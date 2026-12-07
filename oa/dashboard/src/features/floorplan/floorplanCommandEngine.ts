/**
 * Floorplan Deterministic Command Engine, Local Query Runner & Phase-1 Interpreter.
 *
 * Modularized under `./command/` so individual domains can be inspected and edited
 * without loading an 8,400-line monolith.
 */

export {
  type ActionExecutionReport,
  type ActionTraceItem,
  type ActiveChecklistViewRef,
  type CatalogProjectSummary,
  type ChecklistItemSummary,
  type ChecklistItemViewSummary,
  type FloorplanCommandHost,
  type FloorplanUndoSnapshot,
  type PaneCommandAccessor,
  type PaneUndoSnapshot,
  type QueryResultEntry,
  type ViewerTabSummary,
  compileWildcardMatcher,
} from './command/engineTypesAndMatchers'
export { type HotspotRegion } from './command/packingAndHotspots'
export { buildFloorplanContextDigest } from './command/contextDigest'
export { runFloorplanQuery } from './command/queryRunnerSync'
export { runFloorplanQueryAsync } from './command/queryRunnerAsync'
export { captureUndoSnapshot, restoreUndoSnapshot } from './command/undoSnapshot'
export { executeConfirmedTier2Action, executeFloorplanActions } from './command/actionExecutorEdit'
export { guardPlanCapabilities } from './command/capabilityGuards'
export { type LocalInterpretResult, interpretLocalCommand } from './command/localInterpreter'
export { MAX_QUERY_LIMIT } from './floorplanCommandSchema'
