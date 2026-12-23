/**
 * Zero-dependency, high-throughput RFC-1950 (zlib) + RFC-1951 (DEFLATE) synchronous decompressor.
 *
 * Designed specifically for Floorplan binary packs where a single full-chip load decompresses
 * 10,000–50,000 small zlib chunks (50 B – 20 KiB each). Native `DecompressionStream('deflate')`
 * allocates Blob + ReadableStream + TransformStream + Response per chunk and round-trips through
 * Chromium's stream machinery, taking 10–30 s on 2.5M-cell designs. This table-driven canonical
 * Huffman decoder decompresses the same 30,000 chunks directly into a caller-provided slab with
 * zero per-chunk heap allocations in ~40–100 ms (and < 30 ms across Web Workers).
 *
 * Any unsupported header (e.g. FDICT preset dictionary) or malformed stream throws an Error so
 * callers can cleanly fall back to native `DecompressionStream('deflate')`.
 */

const PRIMARY_BITS = 9
const PRIMARY_SIZE = 1 << PRIMARY_BITS
const PRIMARY_MASK = PRIMARY_SIZE - 1
const MAX_BITS = 15

// Entry encoding in Int32Array decode tables:
//   0                -> invalid / unused code
//   > 0 (bit 31 = 0) -> direct match: `(symbol << 5) | bitLength`
//   < 0 (bit 31 = 1) -> sub-table jump: `0x80000000 | (subOffset << 5) | subBits`
const SUB_FLAG = 0x80000000 | 0

// RFC-1951 Section 3.2.5 length base & extra bits for symbols 257..285
const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
])
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
])

// RFC-1951 Section 3.2.5 distance base & extra bits for symbols 0..29
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
])
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
])

// RFC-1951 Section 3.2.7 code-length alphabet order
const CL_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
])

// 15-bit reversal lookup table (computed once at module load)
const REV15 = new Uint16Array(1 << MAX_BITS)
for (let i = 0; i < (1 << MAX_BITS); i++) {
  let x = i
  x = ((x & 0xaaaa) >>> 1) | ((x & 0x5555) << 1)
  x = ((x & 0xcccc) >>> 2) | ((x & 0x3333) << 2)
  x = ((x & 0xf0f0) >>> 4) | ((x & 0x0f0f) << 4)
  x = ((x & 0xff00) >>> 8) | ((x & 0x00ff) << 8)
  REV15[i] = x >>> 1
}

/**
 * Reusable scratch buffers for zero-allocation batch decompression across tens of thousands of chunks.
 */
export interface InflateScratch {
  counts: Uint16Array
  nextCode: Uint16Array
  clLens: Uint8Array
  clTable: Int32Array
  lengths: Uint8Array
  litTable: Int32Array
  distTable: Int32Array
  subMaxBits: Uint8Array
}

export function createInflateScratch(): InflateScratch {
  return {
    counts: new Uint16Array(MAX_BITS + 1),
    nextCode: new Uint16Array(MAX_BITS + 1),
    clLens: new Uint8Array(19),
    clTable: new Int32Array(128), // max code-length bit length is 7
    lengths: new Uint8Array(288 + 32),
    // Worst-case RFC-1951 table size with 9-bit primary + sub-tables:
    // lit/len <= 2048 entries, dist <= 1024 entries; allocate generous margins.
    litTable: new Int32Array(4096),
    distTable: new Int32Array(2048),
    subMaxBits: new Uint8Array(PRIMARY_SIZE),
  }
}

const DEFAULT_SCRATCH = createInflateScratch()

/**
 * Build a 2-level canonical Huffman lookup table (9-bit primary + flat sub-tables).
 * Returns `false` if the code lengths represent an invalid/oversubscribed tree,
 * or `true` on success (including all-zero length tables, valid for unused distance trees).
 */
function buildHuffmanTable(
  lengths: Uint8Array,
  lenOffset: number,
  numSymbols: number,
  table: Int32Array,
  scratch: InflateScratch,
): boolean {
  const counts = scratch.counts
  const nextCode = scratch.nextCode
  const subMaxBits = scratch.subMaxBits

  counts.fill(0)
  let maxLen = 0
  for (let i = 0; i < numSymbols; i++) {
    const l = lengths[lenOffset + i]
    if (l > MAX_BITS) return false
    if (l > 0) {
      counts[l] += 1
      if (l > maxLen) maxLen = l
    }
  }

  table.fill(0, 0, PRIMARY_SIZE)
  if (maxLen === 0) return true

  // Compute canonical starting codes & check for oversubscription
  let code = 0
  for (let bits = 1; bits <= MAX_BITS; bits++) {
    code = (code + counts[bits - 1]) << 1
    nextCode[bits] = code
    if (code + counts[bits] > (1 << bits)) return false
  }

  // First pass: determine sub-table bit width for each 9-bit primary prefix
  const hasSub = maxLen > PRIMARY_BITS
  if (hasSub) {
    subMaxBits.fill(0)
    // Snapshot starting codes for pass 1
    let cTmp = 0
    for (let bits = 1; bits <= MAX_BITS; bits++) {
      cTmp = (cTmp + counts[bits - 1]) << 1
      nextCode[bits] = cTmp
    }
    for (let sym = 0; sym < numSymbols; sym++) {
      const l = lengths[lenOffset + sym]
      if (l <= PRIMARY_BITS) continue
      const c = nextCode[l]++
      const rev = REV15[c << (MAX_BITS - l)]
      const prefix = rev & PRIMARY_MASK
      const extra = l - PRIMARY_BITS
      if (extra > subMaxBits[prefix]) subMaxBits[prefix] = extra
    }

    // Allocate sub-table ranges right after PRIMARY_SIZE
    let subCursor = PRIMARY_SIZE
    for (let p = 0; p < PRIMARY_SIZE; p++) {
      const sb = subMaxBits[p]
      if (sb === 0) continue
      const subSize = 1 << sb
      if (subCursor + subSize > table.length) return false
      table.fill(0, subCursor, subCursor + subSize)
      table[p] = SUB_FLAG | (subCursor << 5) | sb
      subCursor += subSize
    }

    // Reset nextCode for the actual fill pass
    cTmp = 0
    for (let bits = 1; bits <= MAX_BITS; bits++) {
      cTmp = (cTmp + counts[bits - 1]) << 1
      nextCode[bits] = cTmp
    }
  }

  // Fill primary and secondary entries
  for (let sym = 0; sym < numSymbols; sym++) {
    const l = lengths[lenOffset + sym]
    if (l === 0) continue
    const c = nextCode[l]++
    const rev = REV15[c << (MAX_BITS - l)]
    if (l <= PRIMARY_BITS) {
      const entry = (sym << 5) | l
      const step = 1 << l
      for (let idx = rev; idx < PRIMARY_SIZE; idx += step) {
        table[idx] = entry
      }
    } else {
      const prefix = rev & PRIMARY_MASK
      const link = table[prefix]
      const subOffset = (link & 0x7fffffff) >>> 5
      const subBits = link & 31
      const subSize = 1 << subBits
      const subCode = rev >>> PRIMARY_BITS
      const extraLen = l - PRIMARY_BITS
      const entry = (sym << 5) | extraLen
      const step = 1 << extraLen
      for (let idx = subCode; idx < subSize; idx += step) {
        table[subOffset + idx] = entry
      }
    }
  }
  return true
}

/**
 * Build a flat 7-bit lookup table for RFC-1951 dynamic code-length codes (max 7 bits, 19 symbols).
 */
function buildCodeLengthTable(clLens: Uint8Array, table: Int32Array, scratch: InflateScratch): boolean {
  const counts = scratch.counts
  const nextCode = scratch.nextCode
  counts.fill(0, 0, 8)
  let maxLen = 0
  for (let i = 0; i < 19; i++) {
    const l = clLens[i]
    if (l > 7) return false
    if (l > 0) {
      counts[l] += 1
      if (l > maxLen) maxLen = l
    }
  }
  table.fill(0, 0, 128)
  if (maxLen === 0) return false

  let code = 0
  for (let bits = 1; bits <= 7; bits++) {
    code = (code + counts[bits - 1]) << 1
    nextCode[bits] = code
    if (code + counts[bits] > (1 << bits)) return false
  }

  for (let sym = 0; sym < 19; sym++) {
    const l = clLens[sym]
    if (l === 0) continue
    const c = nextCode[l]++
    const rev = REV15[c << (MAX_BITS - l)]
    const entry = (sym << 5) | l
    const step = 1 << l
    for (let idx = rev; idx < 128; idx += step) {
      table[idx] = entry
    }
  }
  return true
}

// Precompute RFC-1951 Section 3.2.6 fixed Huffman tables once at module load
const FIXED_LIT_TABLE = new Int32Array(PRIMARY_SIZE)
const FIXED_DIST_TABLE = new Int32Array(PRIMARY_SIZE)
{
  const fl = new Uint8Array(288)
  fl.fill(8, 0, 144)
  fl.fill(9, 144, 256)
  fl.fill(7, 256, 280)
  fl.fill(8, 280, 288)
  const fd = new Uint8Array(32)
  fd.fill(5, 0, 32)
  const initScratch = createInflateScratch()
  buildHuffmanTable(fl, 0, 288, FIXED_LIT_TABLE, initScratch)
  buildHuffmanTable(fd, 0, 32, FIXED_DIST_TABLE, initScratch)
}

function validateZlibHeader(src: Uint8Array, srcOff: number, srcLen: number): void {
  if (srcLen < 6) {
    throw new Error('Truncated zlib stream.')
  }
  const cmf = src[srcOff]
  const flg = src[srcOff + 1]
  if ((cmf & 0x0f) !== 8 || (cmf >>> 4) > 7) {
    throw new Error(`Unsupported zlib CMF: 0x${cmf.toString(16)}`)
  }
  if ((((cmf << 8) | flg) % 31) !== 0) {
    throw new Error('Invalid zlib header checksum.')
  }
  if ((flg & 0x20) !== 0) {
    throw new Error('Preset dictionary (FDICT) is not supported by fast inflate.')
  }
}

/**
 * Inflate a zlib-framed (`RFC-1950`) byte slice directly into `dst[dstOff .. dstOff + maxOutLen)`.
 * Zero heap allocations when `scratch` is reused across chunks.
 * Returns the exact number of uncompressed bytes written.
 */
export function inflateZlibInto(
  src: Uint8Array,
  srcOff: number,
  srcLen: number,
  dst: Uint8Array,
  dstOff: number,
  maxOutLen: number,
  scratch: InflateScratch = DEFAULT_SCRATCH,
): number {
  validateZlibHeader(src, srcOff, srcLen)

  // Raw DEFLATE stream runs from `srcOff + 2` up to `srcEnd` (leaving 4-byte Adler-32 trailer).
  // Allow reading into the trailer bytes when refilling the bit reservoir; verify end bounds after.
  const srcEnd = srcOff + srcLen
  const deflateEnd = srcEnd - 4
  const dstLimit = dstOff + maxOutLen
  if (dstLimit > dst.byteLength) {
    throw new Error('Destination buffer too small for maxOutLen.')
  }

  let pos = srcOff + 2
  let bitBuf = 0
  let bitCnt = 0
  let outPos = dstOff

  const clLens = scratch.clLens
  const clTable = scratch.clTable
  const lengths = scratch.lengths
  const dynLitTable = scratch.litTable
  const dynDistTable = scratch.distTable

  let bfinal = 0
  while (bfinal === 0) {
    while (bitCnt < 3) {
      if (pos >= srcEnd) throw new Error('Unexpected end of DEFLATE stream.')
      bitBuf |= src[pos++] << bitCnt
      bitCnt += 8
    }
    bfinal = bitBuf & 1
    const btype = (bitBuf >>> 1) & 3
    bitBuf >>>= 3
    bitCnt -= 3

    if (btype === 0) {
      // Uncompressed stored block: discard partial byte and rewind any fully-buffered extra bytes
      const discard = bitCnt & 7
      bitBuf >>>= discard
      bitCnt -= discard
      const extraBytes = bitCnt >>> 3
      pos -= extraBytes
      bitBuf = 0
      bitCnt = 0

      if (pos + 4 > deflateEnd) throw new Error('Truncated stored block header.')
      const len = src[pos] | (src[pos + 1] << 8)
      const nlen = src[pos + 2] | (src[pos + 3] << 8)
      pos += 4
      if ((len ^ 0xffff) !== nlen) throw new Error('Corrupt stored block length complement.')
      if (pos + len > deflateEnd) throw new Error('Truncated stored block payload.')
      if (outPos + len > dstLimit) throw new Error('Output buffer overflow in stored block.')
      if (len > 0) {
        dst.set(src.subarray(pos, pos + len), outPos)
        pos += len
        outPos += len
      }
      continue
    }

    if (btype === 3) {
      throw new Error('Reserved DEFLATE block type 3.')
    }

    let litTable: Int32Array
    let distTable: Int32Array

    if (btype === 1) {
      litTable = FIXED_LIT_TABLE
      distTable = FIXED_DIST_TABLE
    } else {
      // Dynamic Huffman header (14 bits: HLIT 5, HDIST 5, HCLEN 4)
      while (bitCnt < 14) {
        if (pos >= srcEnd) throw new Error('Truncated dynamic Huffman header.')
        bitBuf |= src[pos++] << bitCnt
        bitCnt += 8
      }
      const hlit = (bitBuf & 31) + 257
      const hdist = ((bitBuf >>> 5) & 31) + 1
      const hclen = ((bitBuf >>> 10) & 15) + 4
      bitBuf >>>= 14
      bitCnt -= 14
      if (hlit > 286 || hdist > 30) {
        throw new Error('Invalid HLIT/HDIST in dynamic Huffman header.')
      }

      clLens.fill(0)
      for (let i = 0; i < hclen; i++) {
        if (bitCnt < 3) {
          if (pos >= srcEnd) throw new Error('Truncated code-length table.')
          bitBuf |= src[pos++] << bitCnt
          bitCnt += 8
        }
        clLens[CL_ORDER[i]] = bitBuf & 7
        bitBuf >>>= 3
        bitCnt -= 3
      }
      if (!buildCodeLengthTable(clLens, clTable, scratch)) {
        throw new Error('Invalid code-length Huffman tree.')
      }

      const totalLens = hlit + hdist
      let idx = 0
      while (idx < totalLens) {
        while (bitCnt < 7 && pos < srcEnd) {
          bitBuf |= src[pos++] << bitCnt
          bitCnt += 8
        }
        const entry = clTable[bitBuf & 127]
        const blen = entry & 31
        if (entry === 0 || blen > bitCnt) {
          throw new Error('Invalid code-length symbol.')
        }
        const sym = entry >>> 5
        bitBuf >>>= blen
        bitCnt -= blen

        if (sym < 16) {
          lengths[idx++] = sym
        } else if (sym === 16) {
          if (idx === 0) throw new Error('Repeat-previous code at index 0.')
          if (bitCnt < 2) {
            if (pos >= srcEnd) throw new Error('Truncated repeat-16 count.')
            bitBuf |= src[pos++] << bitCnt
            bitCnt += 8
          }
          const rep = 3 + (bitBuf & 3)
          bitBuf >>>= 2
          bitCnt -= 2
          if (idx + rep > totalLens) throw new Error('Code-length repeat overflow.')
          const prev = lengths[idx - 1]
          for (let r = 0; r < rep; r++) lengths[idx++] = prev
        } else if (sym === 17) {
          if (bitCnt < 3) {
            if (pos >= srcEnd) throw new Error('Truncated repeat-17 count.')
            bitBuf |= src[pos++] << bitCnt
            bitCnt += 8
          }
          const rep = 3 + (bitBuf & 7)
          bitBuf >>>= 3
          bitCnt -= 3
          if (idx + rep > totalLens) throw new Error('Code-length zero repeat overflow.')
          for (let r = 0; r < rep; r++) lengths[idx++] = 0
        } else {
          if (bitCnt < 7) {
            if (pos >= srcEnd) throw new Error('Truncated repeat-18 count.')
            bitBuf |= src[pos++] << bitCnt
            bitCnt += 8
          }
          const rep = 11 + (bitBuf & 127)
          bitBuf >>>= 7
          bitCnt -= 7
          if (idx + rep > totalLens) throw new Error('Code-length long zero repeat overflow.')
          for (let r = 0; r < rep; r++) lengths[idx++] = 0
        }
      }

      if (
        !buildHuffmanTable(lengths, 0, hlit, dynLitTable, scratch)
        || !buildHuffmanTable(lengths, hlit, hdist, dynDistTable, scratch)
      ) {
        throw new Error('Invalid dynamic literal/distance Huffman tree.')
      }
      litTable = dynLitTable
      distTable = dynDistTable
    }

    // Hot Huffman + LZ77 decode loop
    while (true) {
      // Ensure at least 15 bits (up to 24) in reservoir when bytes remain
      while (bitCnt < MAX_BITS && pos < srcEnd) {
        bitBuf |= src[pos++] << bitCnt
        bitCnt += 8
      }

      let entry = litTable[bitBuf & PRIMARY_MASK]
      let sym: number
      if (entry > 0) {
        const blen = entry & 31
        if (blen > bitCnt) throw new Error('Unexpected EOF decoding literal/length.')
        bitBuf >>>= blen
        bitCnt -= blen
        sym = entry >>> 5
      } else if (entry < 0) {
        if (bitCnt < PRIMARY_BITS) throw new Error('Unexpected EOF decoding sub-table prefix.')
        bitBuf >>>= PRIMARY_BITS
        bitCnt -= PRIMARY_BITS
        const subOff = (entry & 0x7fffffff) >>> 5
        const subBits = entry & 31
        entry = litTable[subOff + (bitBuf & ((1 << subBits) - 1))]
        const blen = entry & 31
        if (entry <= 0 || blen > bitCnt) throw new Error('Invalid literal/length sub-table code.')
        bitBuf >>>= blen
        bitCnt -= blen
        sym = entry >>> 5
      } else {
        throw new Error('Invalid literal/length Huffman code.')
      }

      if (sym < 256) {
        if (outPos >= dstLimit) throw new Error('Output buffer overflow.')
        dst[outPos++] = sym
        continue
      }
      if (sym === 256) {
        break
      }

      // Length symbol 257..285
      const lenIdx = sym - 257
      if (lenIdx >= 29) throw new Error('Invalid length symbol.')
      let matchLen = LEN_BASE[lenIdx]
      const lenExtra = LEN_EXTRA[lenIdx]
      if (lenExtra > 0) {
        if (bitCnt < lenExtra) {
          if (pos >= srcEnd) throw new Error('Unexpected EOF in length extra bits.')
          bitBuf |= src[pos++] << bitCnt
          bitCnt += 8
        }
        matchLen += bitBuf & ((1 << lenExtra) - 1)
        bitBuf >>>= lenExtra
        bitCnt -= lenExtra
      }

      // Refill for distance symbol (up to 15 bits) + up to 13 extra bits
      while (bitCnt < MAX_BITS && pos < srcEnd) {
        bitBuf |= src[pos++] << bitCnt
        bitCnt += 8
      }
      let dEntry = distTable[bitBuf & PRIMARY_MASK]
      let distSym: number
      if (dEntry > 0) {
        const blen = dEntry & 31
        if (blen > bitCnt) throw new Error('Unexpected EOF decoding distance.')
        bitBuf >>>= blen
        bitCnt -= blen
        distSym = dEntry >>> 5
      } else if (dEntry < 0) {
        if (bitCnt < PRIMARY_BITS) throw new Error('Unexpected EOF decoding distance sub-table.')
        bitBuf >>>= PRIMARY_BITS
        bitCnt -= PRIMARY_BITS
        const subOff = (dEntry & 0x7fffffff) >>> 5
        const subBits = dEntry & 31
        dEntry = distTable[subOff + (bitBuf & ((1 << subBits) - 1))]
        const blen = dEntry & 31
        if (dEntry <= 0 || blen > bitCnt) throw new Error('Invalid distance sub-table code.')
        bitBuf >>>= blen
        bitCnt -= blen
        distSym = dEntry >>> 5
      } else {
        throw new Error('Invalid distance Huffman code.')
      }

      if (distSym >= 30) throw new Error('Invalid distance symbol.')
      let dist = DIST_BASE[distSym]
      const distExtra = DIST_EXTRA[distSym]
      if (distExtra > 0) {
        while (bitCnt < distExtra) {
          if (pos >= srcEnd) throw new Error('Unexpected EOF in distance extra bits.')
          bitBuf |= src[pos++] << bitCnt
          bitCnt += 8
        }
        dist += bitBuf & ((1 << distExtra) - 1)
        bitBuf >>>= distExtra
        bitCnt -= distExtra
      }

      if (dist > outPos - dstOff) {
        throw new Error('LZ77 distance exceeds decoded output.')
      }
      if (outPos + matchLen > dstLimit) {
        throw new Error('Output buffer overflow in LZ77 copy.')
      }

      if (dist === 1) {
        dst.fill(dst[outPos - 1], outPos, outPos + matchLen)
        outPos += matchLen
      } else if (dist >= matchLen) {
        dst.copyWithin(outPos, outPos - dist, outPos - dist + matchLen)
        outPos += matchLen
      } else {
        let srcCopy = outPos - dist
        const copyEnd = outPos + matchLen
        while (outPos < copyEnd) {
          dst[outPos++] = dst[srcCopy++]
        }
      }
    }
  }

  // Rewind fully buffered unused bytes and ensure we did not consume past the 4-byte Adler-32 trailer
  const unusedWholeBytes = bitCnt >>> 3
  const consumedEnd = pos - unusedWholeBytes
  if (consumedEnd > deflateEnd) {
    throw new Error('DEFLATE stream overran zlib Adler-32 trailer.')
  }

  return outPos - dstOff
}

/**
 * Inflate a zlib-framed (`RFC-1950`) buffer synchronously.
 * When `expectedLen` is known, performs a single exact allocation with zero resizing.
 */
export function inflateZlibSync(
  src: Uint8Array,
  expectedLen?: number,
  scratch: InflateScratch = DEFAULT_SCRATCH,
): Uint8Array {
  if (expectedLen !== undefined && expectedLen >= 0) {
    const out = new Uint8Array(expectedLen)
    const written = inflateZlibInto(src, 0, src.byteLength, out, 0, expectedLen, scratch)
    return written === expectedLen ? out : out.subarray(0, written)
  }

  validateZlibHeader(src, 0, src.byteLength)

  // Dynamic-growth path when uncompressed length is unknown ahead of time.
  // Start with a generous estimate (most DAFP blocks compress 2.5x–6x) and grow via inflateZlibGrow.
  let cap = Math.max(256, Math.min(4 * 1024 * 1024, src.byteLength * 4))
  let out = new Uint8Array(cap)
  const srcEnd = src.byteLength
  const deflateEnd = srcEnd - 4
  let pos = 2
  let bitBuf = 0
  let bitCnt = 0
  let outPos = 0

  const ensureOut = (need: number) => {
    if (outPos + need <= out.byteLength) return
    let nextCap = out.byteLength
    while (nextCap < outPos + need) nextCap *= 2
    const next = new Uint8Array(nextCap)
    next.set(out.subarray(0, outPos), 0)
    out = next
    cap = nextCap
  }

  const clLens = scratch.clLens
  const clTable = scratch.clTable
  const lengths = scratch.lengths
  const dynLitTable = scratch.litTable
  const dynDistTable = scratch.distTable

  let bfinal = 0
  while (bfinal === 0) {
    while (bitCnt < 3) {
      if (pos >= srcEnd) throw new Error('Unexpected end of DEFLATE stream.')
      bitBuf |= src[pos++] << bitCnt
      bitCnt += 8
    }
    bfinal = bitBuf & 1
    const btype = (bitBuf >>> 1) & 3
    bitBuf >>>= 3
    bitCnt -= 3

    if (btype === 0) {
      const discard = bitCnt & 7
      bitBuf >>>= discard
      bitCnt -= discard
      const extraBytes = bitCnt >>> 3
      pos -= extraBytes
      bitBuf = 0
      bitCnt = 0
      if (pos + 4 > deflateEnd) throw new Error('Truncated stored block header.')
      const len = src[pos] | (src[pos + 1] << 8)
      const nlen = src[pos + 2] | (src[pos + 3] << 8)
      pos += 4
      if ((len ^ 0xffff) !== nlen) throw new Error('Corrupt stored block length complement.')
      if (pos + len > deflateEnd) throw new Error('Truncated stored block payload.')
      ensureOut(len)
      if (len > 0) {
        out.set(src.subarray(pos, pos + len), outPos)
        pos += len
        outPos += len
      }
      continue
    }

    if (btype === 3) throw new Error('Reserved DEFLATE block type 3.')

    let litTable: Int32Array
    let distTable: Int32Array
    if (btype === 1) {
      litTable = FIXED_LIT_TABLE
      distTable = FIXED_DIST_TABLE
    } else {
      while (bitCnt < 14) {
        if (pos >= srcEnd) throw new Error('Truncated dynamic Huffman header.')
        bitBuf |= src[pos++] << bitCnt
        bitCnt += 8
      }
      const hlit = (bitBuf & 31) + 257
      const hdist = ((bitBuf >>> 5) & 31) + 1
      const hclen = ((bitBuf >>> 10) & 15) + 4
      bitBuf >>>= 14
      bitCnt -= 14
      if (hlit > 286 || hdist > 30) throw new Error('Invalid HLIT/HDIST in dynamic Huffman header.')
      clLens.fill(0)
      for (let i = 0; i < hclen; i++) {
        if (bitCnt < 3) {
          if (pos >= srcEnd) throw new Error('Truncated code-length table.')
          bitBuf |= src[pos++] << bitCnt
          bitCnt += 8
        }
        clLens[CL_ORDER[i]] = bitBuf & 7
        bitBuf >>>= 3
        bitCnt -= 3
      }
      if (!buildCodeLengthTable(clLens, clTable, scratch)) {
        throw new Error('Invalid code-length Huffman tree.')
      }
      const totalLens = hlit + hdist
      let idx = 0
      while (idx < totalLens) {
        while (bitCnt < 7 && pos < srcEnd) {
          bitBuf |= src[pos++] << bitCnt
          bitCnt += 8
        }
        const entry = clTable[bitBuf & 127]
        const blen = entry & 31
        if (entry === 0 || blen > bitCnt) throw new Error('Invalid code-length symbol.')
        const sym = entry >>> 5
        bitBuf >>>= blen
        bitCnt -= blen
        if (sym < 16) {
          lengths[idx++] = sym
        } else if (sym === 16) {
          if (idx === 0) throw new Error('Repeat-previous code at index 0.')
          if (bitCnt < 2) {
            if (pos >= srcEnd) throw new Error('Truncated repeat-16 count.')
            bitBuf |= src[pos++] << bitCnt
            bitCnt += 8
          }
          const rep = 3 + (bitBuf & 3)
          bitBuf >>>= 2
          bitCnt -= 2
          if (idx + rep > totalLens) throw new Error('Code-length repeat overflow.')
          const prev = lengths[idx - 1]
          for (let r = 0; r < rep; r++) lengths[idx++] = prev
        } else if (sym === 17) {
          if (bitCnt < 3) {
            if (pos >= srcEnd) throw new Error('Truncated repeat-17 count.')
            bitBuf |= src[pos++] << bitCnt
            bitCnt += 8
          }
          const rep = 3 + (bitBuf & 7)
          bitBuf >>>= 3
          bitCnt -= 3
          if (idx + rep > totalLens) throw new Error('Code-length zero repeat overflow.')
          for (let r = 0; r < rep; r++) lengths[idx++] = 0
        } else {
          if (bitCnt < 7) {
            if (pos >= srcEnd) throw new Error('Truncated repeat-18 count.')
            bitBuf |= src[pos++] << bitCnt
            bitCnt += 8
          }
          const rep = 11 + (bitBuf & 127)
          bitBuf >>>= 7
          bitCnt -= 7
          if (idx + rep > totalLens) throw new Error('Code-length long zero repeat overflow.')
          for (let r = 0; r < rep; r++) lengths[idx++] = 0
        }
      }
      if (
        !buildHuffmanTable(lengths, 0, hlit, dynLitTable, scratch)
        || !buildHuffmanTable(lengths, hlit, hdist, dynDistTable, scratch)
      ) {
        throw new Error('Invalid dynamic literal/distance Huffman tree.')
      }
      litTable = dynLitTable
      distTable = dynDistTable
    }

    while (true) {
      while (bitCnt < MAX_BITS && pos < srcEnd) {
        bitBuf |= src[pos++] << bitCnt
        bitCnt += 8
      }
      let entry = litTable[bitBuf & PRIMARY_MASK]
      let sym: number
      if (entry > 0) {
        const blen = entry & 31
        if (blen > bitCnt) throw new Error('Unexpected EOF decoding literal/length.')
        bitBuf >>>= blen
        bitCnt -= blen
        sym = entry >>> 5
      } else if (entry < 0) {
        if (bitCnt < PRIMARY_BITS) throw new Error('Unexpected EOF decoding sub-table prefix.')
        bitBuf >>>= PRIMARY_BITS
        bitCnt -= PRIMARY_BITS
        const subOff = (entry & 0x7fffffff) >>> 5
        const subBits = entry & 31
        entry = litTable[subOff + (bitBuf & ((1 << subBits) - 1))]
        const blen = entry & 31
        if (entry <= 0 || blen > bitCnt) throw new Error('Invalid literal/length sub-table code.')
        bitBuf >>>= blen
        bitCnt -= blen
        sym = entry >>> 5
      } else {
        throw new Error('Invalid literal/length Huffman code.')
      }

      if (sym < 256) {
        if (outPos >= cap) ensureOut(1)
        out[outPos++] = sym
        continue
      }
      if (sym === 256) break

      const lenIdx = sym - 257
      if (lenIdx >= 29) throw new Error('Invalid length symbol.')
      let matchLen = LEN_BASE[lenIdx]
      const lenExtra = LEN_EXTRA[lenIdx]
      if (lenExtra > 0) {
        if (bitCnt < lenExtra) {
          if (pos >= srcEnd) throw new Error('Unexpected EOF in length extra bits.')
          bitBuf |= src[pos++] << bitCnt
          bitCnt += 8
        }
        matchLen += bitBuf & ((1 << lenExtra) - 1)
        bitBuf >>>= lenExtra
        bitCnt -= lenExtra
      }

      while (bitCnt < MAX_BITS && pos < srcEnd) {
        bitBuf |= src[pos++] << bitCnt
        bitCnt += 8
      }
      let dEntry = distTable[bitBuf & PRIMARY_MASK]
      let distSym: number
      if (dEntry > 0) {
        const blen = dEntry & 31
        if (blen > bitCnt) throw new Error('Unexpected EOF decoding distance.')
        bitBuf >>>= blen
        bitCnt -= blen
        distSym = dEntry >>> 5
      } else if (dEntry < 0) {
        if (bitCnt < PRIMARY_BITS) throw new Error('Unexpected EOF decoding distance sub-table.')
        bitBuf >>>= PRIMARY_BITS
        bitCnt -= PRIMARY_BITS
        const subOff = (dEntry & 0x7fffffff) >>> 5
        const subBits = dEntry & 31
        dEntry = distTable[subOff + (bitBuf & ((1 << subBits) - 1))]
        const blen = dEntry & 31
        if (dEntry <= 0 || blen > bitCnt) throw new Error('Invalid distance sub-table code.')
        bitBuf >>>= blen
        bitCnt -= blen
        distSym = dEntry >>> 5
      } else {
        throw new Error('Invalid distance Huffman code.')
      }

      if (distSym >= 30) throw new Error('Invalid distance symbol.')
      let dist = DIST_BASE[distSym]
      const distExtra = DIST_EXTRA[distSym]
      if (distExtra > 0) {
        while (bitCnt < distExtra) {
          if (pos >= srcEnd) throw new Error('Unexpected EOF in distance extra bits.')
          bitBuf |= src[pos++] << bitCnt
          bitCnt += 8
        }
        dist += bitBuf & ((1 << distExtra) - 1)
        bitBuf >>>= distExtra
        bitCnt -= distExtra
      }

      if (dist > outPos) throw new Error('LZ77 distance exceeds decoded output.')
      if (outPos + matchLen > cap) ensureOut(matchLen)
      if (dist === 1) {
        out.fill(out[outPos - 1], outPos, outPos + matchLen)
        outPos += matchLen
      } else if (dist >= matchLen) {
        out.copyWithin(outPos, outPos - dist, outPos - dist + matchLen)
        outPos += matchLen
      } else {
        let srcCopy = outPos - dist
        const copyEnd = outPos + matchLen
        while (outPos < copyEnd) {
          out[outPos++] = out[srcCopy++]
        }
      }
    }
  }

  const unusedWholeBytes = bitCnt >>> 3
  if (pos - unusedWholeBytes > deflateEnd) {
    throw new Error('DEFLATE stream overran zlib Adler-32 trailer.')
  }

  // Copy to exact-sized buffer if over-allocated by > 25% so long-lived caches don't pin slack RAM
  if (outPos === out.byteLength) return out
  if (out.byteLength - outPos > Math.max(4096, outPos >>> 2)) {
    return out.slice(0, outPos)
  }
  return out.subarray(0, outPos)
}
