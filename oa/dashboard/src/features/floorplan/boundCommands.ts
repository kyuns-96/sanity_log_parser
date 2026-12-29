/**
 * Fusion Compiler (ICC2/FC) & Cadence Innovus (Legacy + Stylus CUI) Floorplan Bound
 * Tcl command parser, coordinate-sync serializer, and target cell/macro containment analyzer.
 *
 * Modularized under `./bounds/` while preserving 100% of public exports.
 */

export {
  type BoundCommandDiagnostic,
  type BoundContainmentSummary,
  type BoundResizeHandle,
  type BoundSourceTool,
  type OutOfBoundZone,
  type ParseBoundCommandsResult,
  type UserBoundType,
  type UserFloorplanBound,
  USER_BOUND_PALETTE,
  USER_BOUND_TYPE_LABELS,
  allBoundPolygons,
  boundAreaUm2,
  boundBbox,
  isAxisAlignedRect,
  pickUserBoundColor,
  pointInBound,
  rectToPolygon,
  resizeRectFromHandle,
  translateBoundPoints,
  userBoundToolLabel,
} from './bounds/boundGeometry'
export {
  buildSampleBoundCommand,
  formatBoundCommand,
  setBoundFfOnly,
  syncBoundCommandGeometry,
} from './bounds/boundTclFormatter'
export { parseBoundCommands } from './bounds/boundTclParser'
export { evaluateBoundContainment } from './bounds/boundContainment'
