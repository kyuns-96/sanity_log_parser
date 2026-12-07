/**
 * Floorplan Natural-Language / AI Command DSL Schema & Strict Validator.
 *
 * Modularized under `./command/` with single-source metadata in `./command/aiCommandCatalog.json`.
 */

export * from './command/schemaTypes'
export {
  ALL_ACTION_TYPES,
  ALL_QUERY_TYPES,
  MAX_ACTIONS_PER_PLAN,
  MAX_PATTERNS_PER_HIGHLIGHT,
  MAX_QUERIES_PER_PLAN,
  MAX_QUERY_LIMIT,
  classifyActionRisk,
} from './command/schemaConstants'
export { validateAction } from './command/validateActionEdit'
export {
  describeActionShort,
  validatePlanEnvelope,
  validateQuery,
} from './command/validateQueryAndEnvelope'
