import type {
  AhbSramEntry,
  CmuHierarchyTreeNode,
  DetectedCmuTarget,
  FloorplanScene,
} from './types'
import i18n from '@/lib/i18n'

const CMU_BLOCK_IGNORE = new Set(['block', 'subblock', 'design', 'default', 'blk', 'sub'])
const CMU_AUX_ONLY_RE = /^(?:if|intf|apb|ahb|axi|reg|regs|csr|bridge|sync|req|ack|mon|dbg|debug|dft|bist|test|stub|dummy|mux|div|gate|buf|inv|pll|clk|clock)\d*$/i
const CMU_AUX_SUFFIX_RE = /_(?:if|intf|apb|ahb|axi|reg|regs|csr|bridge|sync|req|ack|mon|dbg|debug|dft|bist|test|stub|dummy|mux|div|gate|buf|inv|pll)\d*$/i
const CMU_WRAP_SUFFIX_RE = /^(?:_\d+|\d+|_(?:top|wrap|wrapper|inst|core|main|blk)\d*)$/i

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeCmuInstSegment(seg: string): string {
  return seg
    .trim()
    .replace(/^(?:(?:u|i|inst)\d*_)+/i, '')
    .replace(/\[\d+\]$/, '')
    .toLowerCase()
}

export function extractCmuBlockTokens(
  rawNames: Array<string | null | undefined>,
  scopeKind?: 'top' | 'subblock',
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (val: string) => {
    const clean = val.replace(/^_+|_+$/g, '').toLowerCase()
    if (!clean || CMU_BLOCK_IGNORE.has(clean) || clean.startsWith('cmu_') || clean === 'cmu') return
    if (seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  for (const raw of rawNames) {
    const norm = String(raw || '').trim().replace(/[\s-]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase()
    if (!norm) continue
    const noPrefix = norm.replace(/^(?:(?:blk|block|sub|subblk|subblock|ip|mod)_+)+/, '')
    const noSuffix = norm.replace(/_+(?:top|wrap|wrapper|blk|block)$/, '')
    const stripped = noPrefix.replace(/_+(?:top|wrap|wrapper|blk|block)$/, '')
    push(stripped)
    push(noPrefix)
    push(noSuffix)
    push(norm)
  }
  if (scopeKind === 'top') push('top')
  return out
}

interface CmuCandidateItem<T> {
  item: T
  seg: string
  depth: number
}

function matchExactBlockCmu(cleanSeg: string, tokens: string[]): { subRank: number; tokenIdx: number } | null {
  if (!cleanSeg.startsWith('cmu_')) return null
  const rest = cleanSeg.slice(4)
  if (!rest) return null
  const restNoBlk = rest.replace(/^blk_/, '')
  const restCompact = rest.replace(/_/g, '')
  const restNoBlkCompact = restNoBlk.replace(/_/g, '')
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (rest === tok || restNoBlk === tok) return { subRank: 0, tokenIdx: i }
  }
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok.length < 2) continue
    const tokCompact = tok.replace(/_/g, '')
    if (restCompact === tokCompact || restNoBlkCompact === tokCompact) return { subRank: 1, tokenIdx: i }
  }
  return null
}

function matchSuffixedBlockCmu(cleanSeg: string, tokens: string[]): number {
  if (!cleanSeg.startsWith('cmu_')) return -1
  const rest = cleanSeg.slice(4)
  if (!rest) return -1
  const restNoBlk = rest.replace(/^blk_/, '')
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    const re = new RegExp(`^${escapeRegexLiteral(tok)}(.+)$`, 'i')
    const m1 = re.exec(rest)
    if (m1 && CMU_WRAP_SUFFIX_RE.test(m1[1])) return i
    if (restNoBlk !== rest) {
      const m2 = re.exec(restNoBlk)
      if (m2 && CMU_WRAP_SUFFIX_RE.test(m2[1])) return i
    }
  }
  return -1
}

function matchGenericCmu(cleanSeg: string, tokens: string[]): number {
  if (!cleanSeg.startsWith('cmu_')) return -1
  const rest = cleanSeg.slice(4)
  if (!rest || !/^[a-z0-9_]+$/.test(rest)) return -1
  if (CMU_AUX_ONLY_RE.test(rest) || CMU_AUX_SUFFIX_RE.test(rest)) return -1
  const restNoBlk = rest.replace(/^blk_/, '')
  if (restNoBlk.length >= 2 && tokens.some(tok => tok.startsWith(restNoBlk) || tok.includes(restNoBlk))) {
    return 0
  }
  return 1
}

function matchBareCmu(cleanSeg: string): boolean {
  return /^cmu\d*$/.test(cleanSeg)
}

function selectTopCmuFromLevels<T>(
  levels: CmuCandidateItem<T>[][],
  tokens: string[],
  allowSingleWrapperDepth2: boolean,
): T[] {
  if (!levels.length) return []

  // Tier 1: Exact CMU_{BLK} (shallowest matching depth only; never descends into children)
  if (tokens.length > 0) {
    for (const level of levels) {
      let bestSub = Number.POSITIVE_INFINITY
      let bestTok = Number.POSITIVE_INFINITY
      const hits: { item: T; subRank: number; tokenIdx: number }[] = []
      for (const c of level) {
        const res = matchExactBlockCmu(normalizeCmuInstSegment(c.seg), tokens)
        if (!res) continue
        hits.push({ item: c.item, subRank: res.subRank, tokenIdx: res.tokenIdx })
        if (res.subRank < bestSub || (res.subRank === bestSub && res.tokenIdx < bestTok)) {
          bestSub = res.subRank
          bestTok = res.tokenIdx
        }
      }
      if (hits.length > 0) {
        return hits.filter(h => h.subRank === bestSub && h.tokenIdx === bestTok).map(h => h.item)
      }
    }

    // Tier 2: CMU_{BLK} with wrapper/index suffix (e.g. CMU_GPU_0, CMU_GPU_WRAP) at shallowest depth
    for (const level of levels) {
      let bestTok = Number.POSITIVE_INFINITY
      const hits: { item: T; tokenIdx: number }[] = []
      for (const c of level) {
        const tokIdx = matchSuffixedBlockCmu(normalizeCmuInstSegment(c.seg), tokens)
        if (tokIdx < 0) continue
        hits.push({ item: c.item, tokenIdx: tokIdx })
        if (tokIdx < bestTok) bestTok = tokIdx
      }
      if (hits.length > 0) {
        return hits.filter(h => h.tokenIdx === bestTok).map(h => h.item)
      }
    }
  }

  // Tiers 3 & 4 are restricted to effective top level only (depth 1, or depth 2 under a single depth-1 wrapper root)
  const effectiveLevels: CmuCandidateItem<T>[][] = []
  if (levels[0]?.[0]?.depth === 1) {
    effectiveLevels.push(levels[0])
    if (allowSingleWrapperDepth2 && levels[0].length === 1 && levels[1]?.[0]?.depth === 2) {
      effectiveLevels.push(levels[1])
    }
  }

  // Tier 3: Generic top-level CMU_<name> (excludes auxiliary/interface submodules and never matches clk/pll)
  for (const level of effectiveLevels) {
    let bestPrio = Number.POSITIVE_INFINITY
    const hits: { item: T; prio: number }[] = []
    for (const c of level) {
      const prio = matchGenericCmu(normalizeCmuInstSegment(c.seg), tokens)
      if (prio < 0) continue
      hits.push({ item: c.item, prio })
      if (prio < bestPrio) bestPrio = prio
    }
    if (hits.length > 0) {
      return hits.filter(h => h.prio === bestPrio).slice(0, 4).map(h => h.item)
    }
  }

  // Tier 4: Bare top-level CMU / u_cmu
  for (const level of effectiveLevels) {
    const hits = level.filter(c => matchBareCmu(normalizeCmuInstSegment(c.seg))).map(c => c.item)
    if (hits.length > 0) return hits.slice(0, 4)
  }

  return []
}

function groupByDepthAscending<T>(items: CmuCandidateItem<T>[]): CmuCandidateItem<T>[][] {
  const byDepth = new Map<number, CmuCandidateItem<T>[]>()
  for (const item of items) {
    const bucket = byDepth.get(item.depth)
    if (bucket) bucket.push(item)
    else byDepth.set(item.depth, [item])
  }
  return Array.from(byDepth.keys())
    .sort((a, b) => a - b)
    .map(d => byDepth.get(d)!)
}

/**
 * Detect the top-most CMU_{BLK} instance(s) for Checklist #3 initial coloring.
 * Never falls back to broad `clk` / `clock` / `pll` instance matching.
 */
export function detectTopCmuTargets(opts: {
  treeRoots?: CmuHierarchyTreeNode[] | null
  hierSeparator?: string
  scene?: FloorplanScene | null
  blockName?: string | null
  designName?: string | null
}): DetectedCmuTarget[] {
  const sep = opts.hierSeparator || '/'
  const tokens = extractCmuBlockTokens(
    [opts.blockName, opts.scene?.design_name, opts.designName],
    opts.scene?.scope_kind,
  )

  // 1. Primary source: Std-cell hierarchy tree (`cellPackStore.treeRoots`)
  if (opts.treeRoots && opts.treeRoots.length > 0) {
    const allNodes: CmuCandidateItem<CmuHierarchyTreeNode>[] = []
    const visit = (nodes: CmuHierarchyTreeNode[]) => {
      for (const n of nodes) {
        if (n.node.depth >= 1 && n.node.path !== '(top)') {
          allNodes.push({ item: n, seg: n.node.name, depth: n.node.depth })
        }
        if (n.children.length > 0) visit(n.children)
      }
    }
    visit(opts.treeRoots)
    const levels = groupByDepthAscending(allNodes)
    const hits = selectTopCmuFromLevels(levels, tokens, true)
    if (hits.length > 0) {
      return hits.map(h => ({ path: h.node.path }))
    }
  }

  // 2. Legacy fallback (only when cellPackStore is unavailable): `scene.module_regions`
  if ((!opts.treeRoots || opts.treeRoots.length === 0) && opts.scene?.module_regions?.length) {
    const directItems: CmuCandidateItem<string>[] = []
    const regionsByRoot = new Map<string, string[]>()
    for (const mr of opts.scene.module_regions) {
      if (!mr.hier_path || mr.hier_path === '(top)') continue
      const segs = mr.hier_path.split(sep).filter(Boolean)
      if (!segs.length) continue
      directItems.push({ item: mr.hier_path, seg: segs[segs.length - 1], depth: segs.length })
      const rootSeg = segs[0]
      const list = regionsByRoot.get(rootSeg)
      if (list) list.push(mr.hier_path)
      else regionsByRoot.set(rootSeg, [mr.hier_path])
    }
    const directLevels = groupByDepthAscending(directItems)
    const directHits = selectTopCmuFromLevels(directLevels, tokens, false)
    if (directHits.length > 0) {
      return directHits.map(path => ({ path }))
    }
    // `module_regions` may store depth-2 paths (`CMU_GPU/u_pll`) without a depth-1 `CMU_GPU` entry
    const rootItems: CmuCandidateItem<string>[] = Array.from(regionsByRoot.keys()).map(rootSeg => ({
      item: rootSeg,
      seg: rootSeg,
      depth: 1,
    }))
    const rootHits = selectTopCmuFromLevels(groupByDepthAscending(rootItems), tokens, false)
    if (rootHits.length > 0) {
      const out: DetectedCmuTarget[] = []
      for (const rootSeg of rootHits) {
        const members = regionsByRoot.get(rootSeg) || []
        if (members.length === 1 && members[0] === rootSeg) {
          out.push({ path: rootSeg })
        } else {
          for (const memberPath of members) {
            out.push({ path: memberPath, groupId: `cmu-top:${rootSeg}`, groupName: rootSeg })
          }
        }
      }
      if (out.length > 0) return out
    }
  }

  // 3. Hard Macro / Sub-block Macro fallback (e.g., TOP floorplan with a `CMU_TOP` subblock macro)
  if (opts.scene?.macros?.length) {
    const macroItems: CmuCandidateItem<string>[] = []
    for (const m of opts.scene.macros) {
      if (!m.inst_name) continue
      const segs = m.inst_name.split(sep).filter(Boolean)
      if (!segs.length) continue
      macroItems.push({ item: m.inst_name, seg: segs[segs.length - 1], depth: segs.length })
    }
    const macroHits = selectTopCmuFromLevels(groupByDepthAscending(macroItems), tokens, false)
    if (macroHits.length > 0) {
      return macroHits.map(path => ({ path, isMacro: true }))
    }
  }

  return []
}

export function detectAhbSramsFromScene(scene: FloorplanScene | null | undefined): AhbSramEntry[] {
  if (!scene?.macros?.length) return []
  const out: AhbSramEntry[] = []
  const seen = new Set<string>()
  const macroByInst = new Map(scene.macros.map(m => [m.inst_name, m]))

  // 1. Authoritative corporate VWP BlockBusInstanceResolver related SRAMs
  for (const bi of scene.bus_instances || []) {
    for (const instName of bi.related_srams || []) {
      if (!instName || seen.has(instName)) continue
      const m = macroByInst.get(instName)
      seen.add(instName)
      const label = bi.bus_name || bi.label || bi.hier_path
      out.push({
        inst_name: instName,
        master: m?.master || '',
        note: i18n.t('VWP Bus Instance 연동 ({{label}})', { label }),
      })
    }
  }

  // 2. Corporate macro instance attributes
  for (const m of scene.macros) {
    if (seen.has(m.inst_name)) continue
    const attrs = m.attributes || {}
    const isAhb = Object.entries(attrs).some(([k, v]) => {
      const kl = k.toLowerCase()
      const vl = String(v ?? '').toLowerCase()
      if (kl.includes('ahb') && (v === true || vl === 'true' || vl === '1' || vl === 'y' || vl === 'yes' || vl.includes('ahb'))) {
        return true
      }
      if ((kl.includes('bus') || kl.includes('access') || kl.includes('interface')) && vl.includes('ahb')) {
        return true
      }
      return false
    })
    if (isAhb) {
      seen.add(m.inst_name)
      out.push({ inst_name: m.inst_name, master: m.master, note: i18n.t('사내 속성 자동 감지 (AHB)') })
    }
  }
  return out
}

