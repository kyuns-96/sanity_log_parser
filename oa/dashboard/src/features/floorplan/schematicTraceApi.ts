import type {
  CircuitSearchItem,
  SchematicCone,
  SchematicEdge,
  SchematicNode,
} from '@/features/workspace/schematic/schematicTypes'

export interface FloorplanSchematicConeRequest {
  target?: string | null
  targets?: string[]
  direction?: 'auto' | 'fanin' | 'fanout' | 'both'
  fanin_depth?: number | null
  fanout_depth?: number | null
  max_nodes?: number
  collapse_buffers?: boolean
  stop_at_seq?: boolean
  pull_control_hops?: number
  expand_node_id?: string | null
  expand_direction?: 'fanin' | 'fanout' | 'both'
  expand_depth?: number | null
  max_branch?: number
  existing_node_ids?: string[]
  add_node_ids?: string[]
  exclude_node_ids?: string[]
  pin_filter?: string | null
  max_pins_per_node?: number
}

export interface InstPinItem {
  name: string
  direction: 'INPUT' | 'OUTPUT' | 'INOUT' | 'UNKNOWN'
  role: string
  net: string
  driver_count: number
  fanout_count: number
}

export interface InstPinsResponse {
  found: boolean
  inst_name: string
  node_id: string | null
  logic_kind: string
  master: string
  total_pin_count: number
  filtered_count: number
  offset: number
  limit: number
  pins: InstPinItem[]
}

export interface NetEndpointItem {
  node_id: string
  name: string
  short_name: string
  pin: string
  logic_kind: string
  master: string
  x_um: number | null
  y_um: number | null
  dist_um: number | null
}

export interface NetEndpointsResponse {
  found: boolean
  net: string
  driver_count: number
  load_count: number
  filtered_load_count?: number
  drivers: NetEndpointItem[]
  loads: NetEndpointItem[]
}

export interface SchematicPhysicalOverlayState {
  fpId: string
  enabled: boolean
  nodes: SchematicNode[]
  edges: SchematicEdge[]
  selectedNodeId: string | null
  hoveredNodeId: string | null
  selectedNetName: string | null
  hoveredEdgeId: string | null
}

export interface FloorplanExternalSelectionSignal {
  target: string
  kind: 'macro' | 'cell' | 'net'
  nonce: number
}

export interface PrimarySchematicLink {
  fpId: string
  paneNumber: number
  paneMode: 'layout' | 'cts_tree' | 'schematic' | 'top_bus'
  hasConnectivityPack: boolean
  hasNetRoutePack: boolean
  externalSelection: FloorplanExternalSelectionSignal | null
  onSelectNodeInFloorplan: (node: SchematicNode, opts: { autoZoom: boolean }) => void
  onSelectNetInFloorplan: (
    netName: string,
    edge: SchematicEdge | null,
    cone: SchematicCone | null,
    opts: { autoZoom: boolean; loadRoutes?: boolean },
  ) => void
  onFocusPointInFloorplan: (xUm: number, yUm: number, minZoom?: number) => void
  onUpdatePhysicalOverlay: (overlay: SchematicPhysicalOverlayState | null) => void
}

export interface SchematicTraceStateSummary {
  target: string
  direction: 'fanin' | 'fanout' | 'both'
  depth: number
  nodeCount: number
  edgeCount: number
  selectedNodeName: string | null
  selectedNetName: string | null
  collapseBuffers: boolean
  foldModules: boolean
  stopAtSeq: boolean
  followSelection: boolean
  autoZoom: boolean
  autoLoadRoutes: boolean
  showPhysicalOverlay: boolean
}

export interface SchematicTraceCommandPatch {
  target?: string
  direction?: 'fanin' | 'fanout' | 'both'
  depth?: number
  expandNodeId?: string
  expandDirection?: 'fanin' | 'fanout' | 'both'
  pinFilter?: string
  collapseBuffers?: boolean
  foldModules?: boolean
  stopAtSeq?: boolean
  followSelection?: boolean
  autoZoom?: boolean
  autoLoadRoutes?: boolean
  showPhysicalOverlay?: boolean
  selectNode?: string
  selectNet?: string
  clear?: boolean
}

export interface SchematicTraceHandle {
  applyCommand: (patch: SchematicTraceCommandPatch) => Promise<{ ok: boolean; detail: string; summary?: SchematicTraceStateSummary }>
  getStateSummary: () => SchematicTraceStateSummary
}

export type FloorplanAuthRequest = <R>(
  path: string,
  body?: Record<string, unknown>,
  plain?: boolean | 'blob',
  signal?: AbortSignal,
) => Promise<R>

export async function fetchFloorplanSchematicCone(
  authRequest: FloorplanAuthRequest,
  fpVersionId: string,
  params: FloorplanSchematicConeRequest,
  signal?: AbortSignal,
): Promise<SchematicCone> {
  return authRequest<SchematicCone>(
    `/api/floorplan/versions/${encodeURIComponent(fpVersionId)}/connectivity/cone`,
    params as unknown as Record<string, unknown>,
    undefined,
    signal,
  )
}

export async function searchFloorplanConnectivity(
  authRequest: FloorplanAuthRequest,
  fpVersionId: string,
  q: string,
  kind: 'all' | 'instance' | 'net' | 'port' | 'sdc' = 'all',
  limit = 16,
  signal?: AbortSignal,
): Promise<{ query: string; items: CircuitSearchItem[]; total: number }> {
  const qs = new URLSearchParams({
    q: q.trim(),
    kind,
    limit: String(limit),
  })
  return authRequest<{ query: string; items: CircuitSearchItem[]; total: number }>(
    `/api/floorplan/versions/${encodeURIComponent(fpVersionId)}/connectivity/search?${qs.toString()}`,
    undefined,
    undefined,
    signal,
  )
}

export async function fetchFloorplanNetEndpoints(
  authRequest: FloorplanAuthRequest,
  fpVersionId: string,
  netName: string,
  opts?: { q?: string; sortBy?: 'distance' | 'name'; limit?: number },
  signal?: AbortSignal,
): Promise<NetEndpointsResponse> {
  const qs = new URLSearchParams({
    net_name: netName,
    sort_by: opts?.sortBy ?? 'distance',
    limit: String(opts?.limit ?? 80),
  })
  if (opts?.q?.trim()) qs.set('q', opts.q.trim())
  return authRequest<NetEndpointsResponse>(
    `/api/floorplan/versions/${encodeURIComponent(fpVersionId)}/connectivity/net-endpoints?${qs.toString()}`,
    undefined,
    undefined,
    signal,
  )
}

export async function fetchFloorplanInstPins(
  authRequest: FloorplanAuthRequest,
  fpVersionId: string,
  instName: string,
  opts?: {
    q?: string
    direction?: 'all' | 'INPUT' | 'OUTPUT' | 'INOUT'
    offset?: number
    limit?: number
  },
  signal?: AbortSignal,
): Promise<InstPinsResponse> {
  const qs = new URLSearchParams({
    inst_name: instName,
    direction: opts?.direction ?? 'all',
    offset: String(opts?.offset ?? 0),
    limit: String(opts?.limit ?? 60),
  })
  if (opts?.q?.trim()) qs.set('q', opts.q.trim())
  return authRequest<InstPinsResponse>(
    `/api/floorplan/versions/${encodeURIComponent(fpVersionId)}/connectivity/inst-pins?${qs.toString()}`,
    undefined,
    undefined,
    signal,
  )
}
