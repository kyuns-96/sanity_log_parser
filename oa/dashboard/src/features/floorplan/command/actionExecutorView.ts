/**
 * Executor facade for Category A Floorplan Review actions
 * (Camera, View, Heatmap, Pins, Routes, Cells, Modules, CTS, Scan, Tabs, Split, Scope, UI, Ruler, PT, Probes, Tool, Capture).
 *
 * Delegated across `./viewCameraAndLayers`, `./viewCellsAndColoring`,
 * `./viewCtsScanAndPt`, and `./viewTabsSplitAndProbes`.
 */

import type { FloorplanAction } from '../floorplanCommandSchema'
import type { FloorplanCommandHost } from './engineTypesAndMatchers'
import {
  executeViewCameraAndLayersAction,
  isViewCameraAndLayersAction,
  type ViewCameraAndLayersActionType,
} from './viewCameraAndLayers'
import {
  executeViewCellsAndColoringAction,
  isViewCellsAndColoringAction,
  type ViewCellsAndColoringActionType,
} from './viewCellsAndColoring'
import {
  executeViewCtsScanAndPtAction,
  isViewCtsScanAndPtAction,
  type ViewCtsScanAndPtActionType,
} from './viewCtsScanAndPt'
import {
  executeViewTabsSplitAndProbesAction,
  isViewTabsSplitAndProbesAction,
  type ViewExecutionMutableState,
  type ViewTabsSplitAndProbesActionType,
} from './viewTabsSplitAndProbes'

export type { ViewExecutionMutableState }

export type ViewCategoryActionType =
  | ViewCameraAndLayersActionType
  | ViewCellsAndColoringActionType
  | ViewCtsScanAndPtActionType
  | ViewTabsSplitAndProbesActionType

export async function executeViewCategoryAction(
  host: FloorplanCommandHost,
  action: FloorplanAction,
  record: (ok: boolean, detail: string) => void,
  state: ViewExecutionMutableState,
): Promise<boolean> {
  if (isViewCameraAndLayersAction(action)) {
    await executeViewCameraAndLayersAction(host, action, record)
    return true
  }
  if (isViewCellsAndColoringAction(action)) {
    await executeViewCellsAndColoringAction(host, action, record)
    return true
  }
  if (isViewCtsScanAndPtAction(action)) {
    await executeViewCtsScanAndPtAction(host, action, record)
    return true
  }
  if (isViewTabsSplitAndProbesAction(action)) {
    await executeViewTabsSplitAndProbesAction(host, action, record, state)
    return true
  }
  return false
}
