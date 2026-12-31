import { copyTextToClipboard } from '@/lib/clipboard'
import { downloadBlob, downloadText } from '@/lib/download'
import i18n from '@/lib/i18n'

export type ExportColumnKind = 'text' | 'number' | 'percent' | 'integer'
export type ExportCellTone = 'up' | 'down' | 'muted'

export interface ExportColumn {
  header: string
  kind?: ExportColumnKind
}

export interface ExportCell {
  /** Human-readable text (used in HTML clipboard and text columns). */
  text: string
  /** Finite numeric value for native Excel numeric cells (<c t="n">). */
  num?: number | null
  /** Exact decimal string without commas or symbols (used in CSV and TSV). */
  rawNum?: string | null
  /** Optional semantic color hint for Excel and HTML clipboard output. */
  tone?: ExportCellTone
}

export interface ExportTable {
  sheetName: string
  filenameBase: string
  columns: ExportColumn[]
  rows: ExportCell[][]
  /** Optional key-value metadata written to a secondary "요약" sheet in .xlsx. */
  metaRows?: [string, string][]
}

export function textCell(value: string, tone?: ExportCellTone): ExportCell {
  return tone ? { text: value, tone } : { text: value }
}

export function numericCell(
  displayText: string,
  rawNumeric: string | null | undefined,
  tone?: ExportCellTone,
): ExportCell {
  const cleaned = (rawNumeric?.trim() || '').replace(/^\+/, '')
  if (!cleaned) {
    return tone ? { text: '', tone } : { text: '' }
  }
  const parsed = Number(cleaned)
  const num = Number.isFinite(parsed) ? parsed : null
  const cell: ExportCell = {
    text: displayText === '—' ? '' : displayText,
    rawNum: cleaned,
    num,
  }
  if (tone) cell.tone = tone
  return cell
}

export function integerCell(value: number | null | undefined, tone?: ExportCellTone): ExportCell {
  if (value == null || !Number.isFinite(value)) return { text: '' }
  const rounded = Math.trunc(value)
  const cell: ExportCell = {
    text: rounded.toLocaleString('en-US'),
    rawNum: String(rounded),
    num: rounded,
  }
  if (tone) cell.tone = tone
  return cell
}

export function sanitizeFilename(input: string, fallback = 'area_power'): string {
  const cleaned = input
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|\u0000-\u001F]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 72)
  return cleaned || fallback
}

export function timestampSlug(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`
}

// Guard non-numeric text cells against accidental spreadsheet formula execution when opened in Excel.
function guardFormulaText(value: string): string {
  if (!value) return value
  const first = value[0]
  if (first === '=' || first === '@' || first === '\t' || first === '\r') {
    return `'${value}`
  }
  if ((first === '+' || first === '-') && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) {
    return `'${value}`
  }
  return value
}

function csvEscape(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

export function tableToCsv(table: ExportTable): string {
  const headerLine = table.columns.map(col => csvEscape(guardFormulaText(col.header))).join(',')
  const bodyLines = table.rows.map(row =>
    table.columns.map((_, idx) => {
      const cell = row[idx]
      if (!cell) return ''
      if (cell.rawNum != null && cell.rawNum !== '') return csvEscape(cell.rawNum)
      return csvEscape(guardFormulaText(cell.text))
    }).join(','),
  )
  return `\uFEFF${[headerLine, ...bodyLines].join('\r\n')}\r\n`
}

function cleanTsvField(value: string): string {
  return value.replace(/\r\n|\r|\n|\t/g, ' ')
}

export function tableToTsv(table: ExportTable): string {
  const headerLine = table.columns.map(col => cleanTsvField(col.header)).join('\t')
  const bodyLines = table.rows.map(row =>
    table.columns.map((_, idx) => {
      const cell = row[idx]
      if (!cell) return ''
      if (cell.rawNum != null && cell.rawNum !== '') return cleanTsvField(cell.rawNum)
      return cleanTsvField(cell.text)
    }).join('\t'),
  )
  return [headerLine, ...bodyLines].join('\n')
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

const TONE_CSS: Record<ExportCellTone, string> = {
  up: 'color:#b45309;',
  down: 'color:#1d4ed8;',
  muted: 'color:#64748b;',
}

export function tableToHtml(table: ExportTable): string {
  const thStyleBase = 'padding:4px 8px;border:1px solid #cbd5e1;background:#f1f5f9;color:#0f172a;font-weight:600;white-space:nowrap;'
  const tdStyleBase = 'padding:4px 8px;border:1px solid #e2e8f0;white-space:nowrap;'
  const headCells = table.columns.map(col => {
    const align = col.kind && col.kind !== 'text' ? 'text-align:right;' : 'text-align:left;'
    return `<th style="${thStyleBase}${align}">${escapeHtml(col.header)}</th>`
  }).join('')
  const bodyRows = table.rows.map(row => {
    const tds = table.columns.map((col, idx) => {
      const cell = row[idx]
      const isNum = col.kind && col.kind !== 'text'
      const align = isNum ? 'text-align:right;' : 'text-align:left;'
      const tone = cell?.tone ? TONE_CSS[cell.tone] : ''
      const content = cell ? (cell.text || cell.rawNum || '') : ''
      // Preserve leading indentation spaces in HTML table paste (Confluence/Outlook/Word).
      const rendered = escapeHtml(content).replace(/^ +/, spaces => '&nbsp;'.repeat(spaces.length))
      return `<td style="${tdStyleBase}${align}${tone}">${rendered}</td>`
    }).join('')
    return `<tr>${tds}</tr>`
  }).join('')
  return `<table style="border-collapse:collapse;font-family:Calibri,Arial,sans-serif;font-size:12px;"><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table>`
}

// --- Pure TypeScript OOXML (.xlsx) encoder (no external dependencies) ---

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const MAX_CELL_CHARS = 32767
const textEncoder = new TextEncoder()

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function dosDateTime(now: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, now.getFullYear()))
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f)
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f)
  return { dosTime, dosDate }
}

function buildZipStore(entries: Array<{ name: string; data: Uint8Array }>, now = new Date()): Uint8Array {
  const { dosTime, dosDate } = dosDateTime(now)
  const prepared = entries.map(entry => {
    const nameBytes = textEncoder.encode(entry.name)
    return { nameBytes, data: entry.data, crc: crc32(entry.data), offset: 0 }
  })

  let localSize = 0
  let centralSize = 0
  for (const item of prepared) {
    item.offset = localSize
    localSize += 30 + item.nameBytes.length + item.data.length
    centralSize += 46 + item.nameBytes.length
  }

  const out = new Uint8Array(localSize + centralSize + 22)
  const view = new DataView(out.buffer)
  let pos = 0

  for (const item of prepared) {
    view.setUint32(pos, 0x04034b50, true) // Local file header signature
    view.setUint16(pos + 4, 20, true) // Version needed to extract (2.0)
    view.setUint16(pos + 6, 0x0800, true) // General purpose flag: UTF-8 filename
    view.setUint16(pos + 8, 0, true) // Compression method: STORE
    view.setUint16(pos + 10, dosTime, true)
    view.setUint16(pos + 12, dosDate, true)
    view.setUint32(pos + 14, item.crc, true)
    view.setUint32(pos + 18, item.data.length, true)
    view.setUint32(pos + 22, item.data.length, true)
    view.setUint16(pos + 26, item.nameBytes.length, true)
    view.setUint16(pos + 28, 0, true) // Extra field length
    pos += 30
    out.set(item.nameBytes, pos)
    pos += item.nameBytes.length
    out.set(item.data, pos)
    pos += item.data.length
  }

  const centralOffset = pos
  for (const item of prepared) {
    view.setUint32(pos, 0x02014b50, true) // Central directory header signature
    view.setUint16(pos + 4, 20, true) // Version made by
    view.setUint16(pos + 6, 20, true) // Version needed to extract
    view.setUint16(pos + 8, 0x0800, true) // UTF-8 filename
    view.setUint16(pos + 10, 0, true) // STORE
    view.setUint16(pos + 12, dosTime, true)
    view.setUint16(pos + 14, dosDate, true)
    view.setUint32(pos + 16, item.crc, true)
    view.setUint32(pos + 20, item.data.length, true)
    view.setUint32(pos + 24, item.data.length, true)
    view.setUint16(pos + 28, item.nameBytes.length, true)
    view.setUint16(pos + 30, 0, true) // Extra field length
    view.setUint16(pos + 32, 0, true) // File comment length
    view.setUint16(pos + 34, 0, true) // Disk number start
    view.setUint16(pos + 36, 0, true) // Internal file attributes
    view.setUint32(pos + 38, 0, true) // External file attributes
    view.setUint32(pos + 42, item.offset, true) // Relative offset of local header
    pos += 46
    out.set(item.nameBytes, pos)
    pos += item.nameBytes.length
  }

  view.setUint32(pos, 0x06054b50, true) // End of central directory signature
  view.setUint16(pos + 4, 0, true) // Number of this disk
  view.setUint16(pos + 6, 0, true) // Disk where central directory starts
  view.setUint16(pos + 8, prepared.length, true)
  view.setUint16(pos + 10, prepared.length, true)
  view.setUint32(pos + 12, centralSize, true)
  view.setUint32(pos + 16, centralOffset, true)
  view.setUint16(pos + 20, 0, true) // Comment length
  return out
}

function escapeXml(value: string): string {
  // Strip illegal XML 1.0 control chars and enforce Excel's 32,767 char per-cell limit.
  const sanitized = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, MAX_CELL_CHARS)
  return sanitized
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function sanitizeSheetName(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[\\/?*[\]:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^'+|'+$/g, '')
    .slice(0, 31)
    .trim()
  return cleaned || fallback
}

function colLetter(oneBasedIndex: number): string {
  let n = oneBasedIndex
  let letters = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    letters = String.fromCharCode(65 + rem) + letters
    n = Math.floor((n - 1) / 26)
  }
  return letters
}

function visualCharWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    // Treat Hangul, CJK, and fullwidth characters as double-width for Excel column sizing.
    width += (code >= 0x1100 && (
      code <= 0x115f
      || (code >= 0x2e80 && code <= 0xa4cf)
      || (code >= 0xac00 && code <= 0xd7a3)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xff01 && code <= 0xff60)
    )) ? 2 : 1
  }
  return width
}

function toneIndex(tone?: ExportCellTone): number {
  if (tone === 'up') return 1
  if (tone === 'down') return 2
  if (tone === 'muted') return 3
  return 0
}

function styleIndexForNumber(kind: ExportColumnKind, num: number, tone?: ExportCellTone): number {
  const offset = toneIndex(tone)
  if (kind === 'integer') return 3 + offset
  if (kind === 'percent') return 7 + offset
  const abs = Math.abs(num)
  if (abs > 0 && abs < 0.1) return 11 + offset
  return 7 + offset
}

function styleIndexForText(tone?: ExportCellTone): number {
  if (tone === 'muted') return 15
  if (tone === 'up') return 16
  if (tone === 'down') return 17
  return 0
}

function buildStylesXml(): string {
  const numXf = (numFmtId: number, fontId: number) =>
    `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>`
  const textXf = (fontId: number) =>
    `<xf numFmtId="0" fontId="${fontId}" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`

  const cellXfs = [
    // 0: default text
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>',
    // 1: header text (left)
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>',
    // 2: header numeric (right)
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>',
    // 3..6: integer (#,##0) default, up, down, muted
    numXf(3, 0), numXf(3, 2), numXf(3, 3), numXf(3, 4),
    // 7..10: decimal 2dp / percent (#,##0.00) default, up, down, muted
    numXf(4, 0), numXf(4, 2), numXf(4, 3), numXf(4, 4),
    // 11..14: tiny decimal 4dp (#,##0.0000) default, up, down, muted
    numXf(164, 0), numXf(164, 2), numXf(164, 3), numXf(164, 4),
    // 15..17: text muted, up, down
    textXf(4), textXf(2), textXf(3),
  ]

  return `${XML_HEADER}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + '<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.0000"/></numFmts>'
    + '<fonts count="5">'
    + '<font><sz val="10"/><color rgb="FF1E293B"/><name val="Calibri"/></font>'
    + '<font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>'
    + '<font><sz val="10"/><color rgb="FFB45309"/><name val="Calibri"/></font>'
    + '<font><sz val="10"/><color rgb="FF1D4ED8"/><name val="Calibri"/></font>'
    + '<font><sz val="10"/><color rgb="FF64748B"/><name val="Calibri"/></font>'
    + '</fonts>'
    + '<fills count="3">'
    + '<fill><patternFill patternType="none"/></fill>'
    + '<fill><patternFill patternType="gray125"/></fill>'
    + '<fill><patternFill patternType="solid"><fgColor rgb="FFEFF3F8"/></patternFill></fill>'
    + '</fills>'
    + '<borders count="2">'
    + '<border><left/><right/><top/><bottom/><diagonal/></border>'
    + '<border>'
    + '<left style="thin"><color rgb="FFD8E0EA"/></left>'
    + '<right style="thin"><color rgb="FFD8E0EA"/></right>'
    + '<top style="thin"><color rgb="FFD8E0EA"/></top>'
    + '<bottom style="thin"><color rgb="FFBFC9D6"/></bottom>'
    + '<diagonal/>'
    + '</border>'
    + '</borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + `<cellXfs count="${cellXfs.length}">${cellXfs.join('')}</cellXfs>`
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
    + '</styleSheet>'
}

function buildWorksheetXml(
  columns: ExportColumn[],
  rows: ExportCell[][],
  options: { selected: boolean; freezeHeader: boolean; autoFilter: boolean },
): string {
  const colCount = Math.max(1, columns.length)
  const totalRows = rows.length + 1
  const widths = columns.map(col => Math.max(8, visualCharWidth(col.header) + 4))

  const rowXml: string[] = []
  const headerCells = columns.map((col, idx) => {
    const ref = `${colLetter(idx + 1)}1`
    const style = col.kind && col.kind !== 'text' ? 2 : 1
    return `<c r="${ref}" t="inlineStr" s="${style}"><is><t xml:space="preserve">${escapeXml(col.header)}</t></is></c>`
  }).join('')
  rowXml.push(`<row r="1" ht="22" customHeight="1">${headerCells}</row>`)

  for (let r = 0; r < rows.length; r++) {
    const rowNum = r + 2
    const row = rows[r]
    const cellsXml: string[] = []
    for (let c = 0; c < columns.length; c++) {
      const cell = row[c]
      if (!cell) continue
      const col = columns[c]
      const kind = col.kind || 'text'
      const ref = `${colLetter(c + 1)}${rowNum}`
      if (cell.num != null && Number.isFinite(cell.num)) {
        const s = styleIndexForNumber(kind, cell.num, cell.tone)
        cellsXml.push(`<c r="${ref}" t="n" s="${s}"><v>${cell.num}</v></c>`)
        const sampleWidth = (cell.text || String(cell.num)).length + 3
        if (sampleWidth > widths[c]) widths[c] = sampleWidth
      } else if (cell.text) {
        const s = styleIndexForText(cell.tone)
        cellsXml.push(`<c r="${ref}" t="inlineStr" s="${s}"><is><t xml:space="preserve">${escapeXml(cell.text)}</t></is></c>`)
        const sampleWidth = visualCharWidth(cell.text) + 3
        if (sampleWidth > widths[c]) widths[c] = sampleWidth
      }
    }
    rowXml.push(`<row r="${rowNum}">${cellsXml.join('')}</row>`)
  }

  const dimRef = `A1:${colLetter(colCount)}${totalRows}`
  const colsXml = columns.length
    ? `<cols>${widths.map((w, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${Math.min(60, Math.max(8, w)).toFixed(1)}" customWidth="1"/>`).join('')}</cols>`
    : ''
  const viewAttrs = options.selected ? ' tabSelected="1"' : ''
  const paneXml = options.freezeHeader ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' : ''
  const filterXml = options.autoFilter && columns.length > 0 ? `<autoFilter ref="${dimRef}"/>` : ''

  return `${XML_HEADER}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + `<dimension ref="${dimRef}"/>`
    + `<sheetViews><sheetView${viewAttrs} workbookViewId="0">${paneXml}</sheetView></sheetViews>`
    + colsXml
    + `<sheetData>${rowXml.join('')}</sheetData>`
    + filterXml
    + '</worksheet>'
}

export function tableToXlsx(table: ExportTable, now = new Date()): Uint8Array {
  const mainSheetName = sanitizeSheetName(table.sheetName, 'AreaPower')
  const hasMeta = Boolean(table.metaRows && table.metaRows.length > 0)
  const metaSheetName = mainSheetName === i18n.t('요약') ? i18n.t('정보') : i18n.t('요약')

  const sheetOverrides = [
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    ...(hasMeta ? ['<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'] : []),
  ].join('')

  const contentTypesXml = `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + sheetOverrides
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '</Types>'

  const rootRelsXml = `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>'

  const workbookSheets = [
    `<sheet name="${escapeXml(mainSheetName)}" sheetId="1" r:id="rId1"/>`,
    ...(hasMeta ? [`<sheet name="${escapeXml(metaSheetName)}" sheetId="2" r:id="rId2"/>`] : []),
  ].join('')

  const workbookXml = `${XML_HEADER}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
    + `<sheets>${workbookSheets}</sheets>`
    + '</workbook>'

  const styleRelId = hasMeta ? 'rId3' : 'rId2'
  const workbookRelsXml = `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    + (hasMeta ? '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' : '')
    + `<Relationship Id="${styleRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
    + '</Relationships>'

  const sheet1Xml = buildWorksheetXml(table.columns, table.rows, {
    selected: true,
    freezeHeader: true,
    autoFilter: true,
  })

  const entries: Array<{ name: string; data: Uint8Array }> = [
    { name: '[Content_Types].xml', data: textEncoder.encode(contentTypesXml) },
    { name: '_rels/.rels', data: textEncoder.encode(rootRelsXml) },
    { name: 'xl/workbook.xml', data: textEncoder.encode(workbookXml) },
    { name: 'xl/_rels/workbook.xml.rels', data: textEncoder.encode(workbookRelsXml) },
    { name: 'xl/styles.xml', data: textEncoder.encode(buildStylesXml()) },
    { name: 'xl/worksheets/sheet1.xml', data: textEncoder.encode(sheet1Xml) },
  ]

  if (hasMeta && table.metaRows) {
    const metaColumns: ExportColumn[] = [
      { header: i18n.t('항목'), kind: 'text' },
      { header: i18n.t('내용'), kind: 'text' },
    ]
    const metaCells: ExportCell[][] = table.metaRows.map(([k, v]) => [textCell(k), textCell(v)])
    const sheet2Xml = buildWorksheetXml(metaColumns, metaCells, {
      selected: false,
      freezeHeader: true,
      autoFilter: false,
    })
    entries.push({ name: 'xl/worksheets/sheet2.xml', data: textEncoder.encode(sheet2Xml) })
  }

  return buildZipStore(entries, now)
}

export function downloadTableCsv(table: ExportTable): void {
  const filename = `${sanitizeFilename(table.filenameBase)}_${timestampSlug()}.csv`
  downloadText(tableToCsv(table), filename, 'text/csv;charset=utf-8')
}

export function downloadTableXlsx(table: ExportTable): void {
  const filename = `${sanitizeFilename(table.filenameBase)}_${timestampSlug()}.xlsx`
  const bytes = tableToXlsx(table)
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  downloadBlob(new Blob([buf], { type: XLSX_MIME }), filename)
}

export async function copyTableToClipboard(table: ExportTable): Promise<boolean> {
  const tsv = tableToTsv(table)
  if (
    typeof navigator !== 'undefined'
    && navigator.clipboard
    && typeof navigator.clipboard.write === 'function'
    && typeof ClipboardItem !== 'undefined'
  ) {
    try {
      const html = tableToHtml(table)
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': new Blob([tsv], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        }),
      ])
      return true
    } catch {
      // Fall back to plain-text TSV copy (e.g., HTTP intranet or restricted permissions).
    }
  }
  return copyTextToClipboard(tsv)
}
