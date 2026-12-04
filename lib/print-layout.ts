/**
 * Print layout engine — calculates card placement on printable pages
 * and generates PDF output using jsPDF.
 */
import type { RenderedCard } from './card-renderer'
import { drawVectorWatermark } from './vector-pdf-renderer'

// ---------------------------------------------------------------------------
// Configuration types
// ---------------------------------------------------------------------------

export type PaperSize = 'a3' | 'a4' | 'letter' | 'legal' | '12x19' | 'a3plus'
export type PaperOrientation = 'portrait' | 'landscape'
export type PrintMode = 'front-only' | 'back-only' | 'duplex' | 'side-by-side'
export type LayoutMode = 'automatic' | 'custom' | 'rotated-90'
export type DuplexBackArrangement = 'normal' | 'mirror-h' | 'mirror-v' | 'rotate-180' | 'rotate-page-180'

export interface SideAdjustment {
  /** X offset in mm (positive = shift right) */
  offsetX: number
  /** Y offset in mm (positive = shift down) */
  offsetY: number
  /** Rotation in degrees around the center of the grid */
  rotation: number
}

export const DEFAULT_SIDE_ADJUSTMENT: SideAdjustment = {
  offsetX: 0,
  offsetY: 0,
  rotation: 0,
}

export interface PrintConfig {
  paperSize: PaperSize
  orientation: PaperOrientation
  margins: { top: number; bottom: number; left: number; right: number }
  /** @deprecated Use gutterH / gutterV instead. Kept for backward compat. */
  gutter?: number
  /** Horizontal gap between cards in the same row (mm) */
  gutterH: number
  /** Vertical gap between rows (mm) */
  gutterV: number
  rows: number
  columns: number
  autoLayout: boolean
  cropMarks: boolean
  cardBorders: boolean
  printMode: PrintMode
  /** Layout mode: automatic, custom grid, or rotated-90 cards */
  layoutMode: LayoutMode
  /** How the back side is arranged for duplex printing */
  duplexBack: DuplexBackArrangement
  /** Fine X/Y/rotation adjustment for front side */
  frontAdjustment: SideAdjustment
  /** Fine X/Y/rotation adjustment for back side */
  backAdjustment: SideAdjustment
  /** Rotate the entire page 180° (single-sided: front-only / back-only) */
  rotatePage180: boolean
  /** Client Mode: render cards as finished rounded ID cards for client proofs (default off) */
  clientMode?: boolean
}

/** Migrate a config that may have the old single `gutter` field */
export function migratePrintConfig(raw: Partial<PrintConfig> & { gutter?: number }): PrintConfig {
  const base = { ...DEFAULT_PRINT_CONFIG, ...raw }
  // If gutterH/gutterV were not explicitly set, fall back to the old gutter
  if (raw.gutterH === undefined && raw.gutter !== undefined) base.gutterH = raw.gutter
  if (raw.gutterV === undefined && raw.gutter !== undefined) base.gutterV = raw.gutter
  return base
}

export const DEFAULT_PRINT_CONFIG: PrintConfig = {
  paperSize: 'a4',
  orientation: 'portrait',
  margins: { top: 0, bottom: 0, left: 0, right: 0 },
  gutterH: 0,
  gutterV: 0,
  rows: 4,
  columns: 2,
  autoLayout: true,
  cropMarks: true,
  cardBorders: false,
  printMode: 'front-only',
  layoutMode: 'automatic',
  duplexBack: 'mirror-h',
  frontAdjustment: { ...DEFAULT_SIDE_ADJUSTMENT },
  backAdjustment: { ...DEFAULT_SIDE_ADJUSTMENT },
  rotatePage180: false,
}

// ---------------------------------------------------------------------------
// Paper dimensions (mm)
// ---------------------------------------------------------------------------

const PAPER_DIMS: Record<PaperSize, { w: number; h: number }> = {
  a3: { w: 297, h: 420 },
  a4: { w: 210, h: 297 },
  letter: { w: 215.9, h: 279.4 },
  legal: { w: 215.9, h: 355.6 },
  '12x19': { w: 304.8, h: 482.6 },
  // A3+ machine profile sheet — per BEST IMPRESSIONS reference (864 × 1368 pt)
  a3plus: { w: 304.8, h: 482.6 },
}

// CR-80 card (mm): 85.6 × 53.98 — used as defaults
const CARD_W_MM = 85.6
const CARD_H_MM = 54

// ---------------------------------------------------------------------------
// Layout calculation
// ---------------------------------------------------------------------------

export interface CardSlot {
  x: number // mm from left
  y: number // mm from top
  w: number // card width mm
  h: number // card height mm
  /** Rotation angle in degrees (0 = normal, 90 = rotated clockwise) */
  rotation?: number
}

export interface PageLayout {
  pageW: number
  pageH: number
  cardW: number
  cardH: number
  rows: number
  cols: number
  slots: CardSlot[]
  cardsPerPage: number
  /** Whether card images need to be rotated for this layout */
  rotateCards: boolean
}

export function calculateLayout(
  config: PrintConfig,
  cardOrientation: 'horizontal' | 'vertical' = 'horizontal',
  /** Custom card dimensions in mm. Falls back to CR-80. */
  customCardMm?: { w: number; h: number },
): PageLayout {
  if (config.paperSize === 'a3plus') return calculateA3PlusLayout(config, cardOrientation, customCardMm)
  const paper = PAPER_DIMS[config.paperSize]
  const isRotated90 = config.layoutMode === 'rotated-90'

  // For rotated-90 mode, always use portrait paper regardless of the orientation setting
  const effectiveOrientation = isRotated90 ? 'portrait' : config.orientation
  const pageW = effectiveOrientation === 'landscape' ? paper.h : paper.w
  const pageH = effectiveOrientation === 'landscape' ? paper.w : paper.h

  // Use custom card dimensions or fall back to CR-80
  const rawW = customCardMm?.w ?? CARD_W_MM
  const rawH = customCardMm?.h ?? CARD_H_MM

  // Determine base card dimensions from the card's design orientation
  const baseCardW = cardOrientation === 'vertical' ? rawH : rawW
  const baseCardH = cardOrientation === 'vertical' ? rawW : rawH

  // For rotated-90 mode, swap the card dimensions for slot layout
  // (the slot holds the rotated card, so W↔H are swapped)
  const cardW = isRotated90 ? baseCardH : baseCardW
  const cardH = isRotated90 ? baseCardW : baseCardH

  const availW = pageW - config.margins.left - config.margins.right
  const availH = pageH - config.margins.top - config.margins.bottom

  let rows = config.rows
  let cols = config.columns

  const gH = config.gutterH
  const gV = config.gutterV

  const useAutoLayout = isRotated90 ? true : config.autoLayout

  if (useAutoLayout) {
    // Calculate how many fixed-size cards fit in the available space.
    // Card dimensions are NEVER modified — only rows/cols change.
    cols = Math.max(1, Math.floor((availW + gH) / (cardW + gH)))
    rows = Math.max(1, Math.floor((availH + gV) / (cardH + gV)))
  }

  // Clamp to fit (for custom mode where user may set too many rows/cols)
  cols = Math.max(1, Math.min(cols, Math.floor((availW + gH) / (cardW + gH))))
  rows = Math.max(1, Math.min(rows, Math.floor((availH + gV) / (cardH + gV))))

  const totalGridW = cols * cardW + (cols - 1) * gH
  const totalGridH = rows * cardH + (rows - 1) * gV

  // Center the grid
  const offsetX = config.margins.left + (availW - totalGridW) / 2
  const offsetY = config.margins.top + (availH - totalGridH) / 2

  const slots: CardSlot[] = []
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      slots.push({
        x: offsetX + c * (cardW + gH),
        y: offsetY + r * (cardH + gV),
        w: cardW,
        h: cardH,
        rotation: isRotated90 ? 90 : 0,
      })
    }
  }

  return { pageW, pageH, cardW, cardH, rows, cols, slots, cardsPerPage: rows * cols, rotateCards: isRotated90 }
}

// ---------------------------------------------------------------------------
// Page distribution
// ---------------------------------------------------------------------------

export interface PrintPage {
  pageNumber: number
  side: 'front' | 'back'
  cards: { slot: CardSlot; card: RenderedCard }[]
}

/**
 * Compute the back-side slot mapping for duplex based on the arrangement mode.
 * Each arrangement transforms the slot index so that cards on the back page
 * land in the physically correct position after the paper is flipped.
 */
function computeBackSlots(
  slots: CardSlot[],
  rows: number,
  cols: number,
  arrangement: DuplexBackArrangement,
): CardSlot[] {
  return slots.map((_slot, idx) => {
    const row = Math.floor(idx / cols)
    const col = idx % cols
    switch (arrangement) {
      case 'normal':
      case 'rotate-page-180':
        // Same order as front — no slot transformation
        // ('rotate-page-180' applies a whole-page rotation instead)
        return slots[idx]
      case 'mirror-h': {
        // Columns reversed, rows same
        const mirroredCol = cols - 1 - col
        return slots[row * cols + mirroredCol]
      }
      case 'mirror-v': {
        // Rows reversed, columns same
        const mirroredRow = rows - 1 - row
        return slots[mirroredRow * cols + col]
      }
      case 'rotate-180': {
        // Both rows and columns reversed (180° rotation of grid)
        const mirroredRow = rows - 1 - row
        const mirroredCol = cols - 1 - col
        return slots[mirroredRow * cols + mirroredCol]
      }
      default:
        return slots[idx]
    }
  })
}

export function distributeCards(
  cards: RenderedCard[],
  layout: PageLayout,
  printMode: PrintMode,
  orientation: PaperOrientation = 'portrait',
  duplexBack: DuplexBackArrangement = 'mirror-h',
): PrintPage[] {
  const pages: PrintPage[] = []
  const { cardsPerPage, slots } = layout

  if (printMode === 'front-only' || printMode === 'back-only') {
    const side = printMode === 'back-only' ? 'back' : 'front'
    for (let i = 0; i < cards.length; i += cardsPerPage) {
      const chunk = cards.slice(i, i + cardsPerPage)
      pages.push({
        pageNumber: pages.length + 1,
        side,
        cards: chunk.map((card, idx) => ({ slot: slots[idx], card })),
      })
    }
  } else if (printMode === 'duplex') {
    // Front pages followed by matching back pages
    const backSlots = computeBackSlots(slots, layout.rows, layout.cols, duplexBack)
    for (let i = 0; i < cards.length; i += cardsPerPage) {
      const chunk = cards.slice(i, i + cardsPerPage)
      pages.push({
        pageNumber: pages.length + 1,
        side: 'front',
        cards: chunk.map((card, idx) => ({ slot: slots[idx], card })),
      })
      pages.push({
        pageNumber: pages.length + 1,
        side: 'back',
        cards: chunk.map((card, idx) => ({ slot: backSlots[idx], card })),
      })
    }
  } else {
    // side-by-side: fronts in top rows, backs directly below in paired rows
    // Each student occupies one column across two rows (front row + back row)
    const rowPairs = Math.max(1, Math.floor(layout.rows / 2))
    const effectivePerPage = Math.max(1, layout.cols * rowPairs)

    for (let i = 0; i < cards.length; i += effectivePerPage) {
      const chunk = cards.slice(i, i + effectivePerPage)
      pages.push({
        pageNumber: pages.length + 1,
        side: 'front', // mixed
        cards: chunk.map((card, idx) => {
          const pairRow = Math.floor(idx / layout.cols)
          const col = idx % layout.cols
          const slotIndex = pairRow * 2 * layout.cols + col
          return { slot: slots[slotIndex] ?? slots[0], card }
        }),
      })
    }
  }

  return pages
}

// ---------------------------------------------------------------------------
// Rotate image data 90° clockwise on a canvas, returning a data URL.
// Used for the rotated-90 layout mode. Does NOT modify the original card.
// ---------------------------------------------------------------------------

const rotatedImageCache = new Map<string, string>()

function rotateImageData90(dataUrl: string): Promise<string> {
  const cached = rotatedImageCache.get(dataUrl)
  if (cached) return Promise.resolve(cached)

  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      // Swap dimensions for 90° rotation
      canvas.width = img.height
      canvas.height = img.width
      const ctx = canvas.getContext('2d')!
      // Translate to center, rotate 90° clockwise, draw offset
      ctx.translate(canvas.width / 2, canvas.height / 2)
      ctx.rotate(Math.PI / 2)
      ctx.drawImage(img, -img.width / 2, -img.height / 2)
      const result = canvas.toDataURL('image/png')
      rotatedImageCache.set(dataUrl, result)
      resolve(result)
    }
    img.onerror = reject
    img.src = dataUrl
  })
}

// ---------------------------------------------------------------------------
// jsPDF format helper — maps PaperSize to jsPDF format string or [w, h] array
// ---------------------------------------------------------------------------

/** Map a PaperSize to the jsPDF `format` option. Standard sizes use their
 *  built-in name; custom sizes use an explicit [width, height] in mm. */
export function getJsPDFFormat(paperSize: PaperSize): string | [number, number] {
  switch (paperSize) {
    case 'a3': return 'a3'
    case 'a4': return 'a4'
    case 'letter': return 'letter'
    case 'legal': return 'legal'
    case '12x19': return [304.8, 482.6]
    case 'a3plus': return [304.8, 482.6]
    default: return 'a4'
  }
}

// ---------------------------------------------------------------------------
// A3+ machine profile (BEST IMPRESSIONS CR80 24-up, front/back)
// Source of truth: CR_80_24ups_Layout_{Portrait,Landscape}_FB_Reference.pdf
// and BEST_IMPRESSIONS_Imposition_Technical_Specification.pdf.
// Applies ONLY when paperSize === 'a3plus'. All other presets are untouched.
// ---------------------------------------------------------------------------

/** Portrait-space geometry (mm, origin top-left). Landscape is derived by
 *  rotating the portrait sheet: (X, Y)_landscape = (y, SHEET_W − x). */
const A3P = {
  sheetW: 304.8,
  cellW: 89, cellH: 57, cols: 3, rows: 8,
  gapH: 2.25, gapV: 0,
  marginLeft: 16.65, marginRight: 16.65, marginTop: 13.319, marginBottom: 13.281,
  thickMm: 25.4 * 2.8346 / 72, // 1.0000 mm — A, B, D marks
  thinMm: 25.4 * 1.7501 / 72,  // 0.6174 mm — C marks
  // A — external vertical lines
  outerV: { xs: [13.1502, 291.6498], y1: 4.8018, y2: 479.8018 },
  // B — external horizontal row ticks (8 per side)
  outerH: { y0: 41.8943, pitch: 57, count: 8, left: [2.4154, 13.2829], right: [291.5171, 297.8407] },
  // C — internal vertical gutter marks
  innerV: [
    { x: 106.775, y1: 13.3132, y2: 38.3132 },
    { x: 198.025, y1: 13.2808, y2: 38.2808 },
    { x: 106.775, y1: 435.4851, y2: 467.4851 },
    { x: 198.025, y1: 437.1722, y2: 469.1722 },
  ],
  // D — internal horizontal intersection marks (7 per gutter)
  innerH: { y0: 70.3691, pitch: 57, count: 7, segs: [[103.7836, 109.7664], [195.0336, 201.0164]] },
} as const

/**
 * Return the effective print config. For A3+ the machine profile is locked:
 * H gap 2.25 mm, V gap 0 mm, exact margins, 3×8 (portrait) / 8×3 (landscape),
 * no conventional crop marks. Every other paper size is returned unchanged.
 */
export function applyPaperProfile(config: PrintConfig): PrintConfig {
  if (config.paperSize !== 'a3plus') return config
  const landscape = config.orientation === 'landscape'
  return {
    ...config,
    layoutMode: config.layoutMode === 'rotated-90' ? 'automatic' : config.layoutMode,
    autoLayout: false,
    cropMarks: false,
    gutterH: landscape ? A3P.gapV : A3P.gapH,
    gutterV: landscape ? A3P.gapH : A3P.gapV,
    columns: landscape ? A3P.rows : A3P.cols,
    rows: landscape ? A3P.cols : A3P.rows,
    margins: landscape
      ? { top: A3P.marginLeft, bottom: A3P.marginRight, left: A3P.marginTop, right: A3P.marginBottom }
      : { top: A3P.marginTop, bottom: A3P.marginBottom, left: A3P.marginLeft, right: A3P.marginRight },
  }
}

/** Fixed-pitch A3+ grid: each card is centred in its 89×57 (or 57×89) cell. */
function calculateA3PlusLayout(
  config: PrintConfig,
  cardOrientation: 'horizontal' | 'vertical',
  customCardMm?: { w: number; h: number },
): PageLayout {
  const landscape = config.orientation === 'landscape'
  const paper = PAPER_DIMS.a3plus
  const pageW = landscape ? paper.h : paper.w
  const pageH = landscape ? paper.w : paper.h
  const rawW = customCardMm?.w ?? CARD_W_MM
  const rawH = customCardMm?.h ?? CARD_H_MM
  const cardW = cardOrientation === 'vertical' ? rawH : rawW
  const cardH = cardOrientation === 'vertical' ? rawW : rawH
  const cellW = landscape ? A3P.cellH : A3P.cellW
  const cellH = landscape ? A3P.cellW : A3P.cellH
  const cols = landscape ? A3P.rows : A3P.cols
  const rows = landscape ? A3P.cols : A3P.rows
  const pitchX = cellW + (landscape ? A3P.gapV : A3P.gapH)
  const pitchY = cellH + (landscape ? A3P.gapH : A3P.gapV)
  const originX = landscape ? A3P.marginTop : A3P.marginLeft
  const originY = landscape ? A3P.marginLeft : A3P.marginTop
  const slots: CardSlot[] = []
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      slots.push({
        x: originX + c * pitchX + (cellW - cardW) / 2,
        y: originY + r * pitchY + (cellH - cardH) / 2,
        w: cardW,
        h: cardH,
        rotation: 0,
      })
    }
  }
  return { pageW, pageH, cardW, cardH, rows, cols, slots, cardsPerPage: rows * cols, rotateCards: false }
}

/**
 * Draw the 36 A3+ machine registration marks (2 A + 16 B + 4 C + 14 D)
 * on the current jsPDF page, exactly as in the reference PDF. Identical on
 * front and back (never mirrored). Call outside any adjustment transform.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function drawA3PlusMachineMarks(pdf: any, pageW: number, pageH: number): void {
  const landscape = pageW > pageH
  const line = (x1: number, y1: number, x2: number, y2: number) => {
    if (landscape) pdf.line(y1, A3P.sheetW - x1, y2, A3P.sheetW - x2)
    else pdf.line(x1, y1, x2, y2)
  }
  pdf.setDrawColor(0, 0, 0, 1) // CMYK 0/0/0/100
  pdf.setLineCap('butt')
  pdf.setLineJoin('miter')

  pdf.setLineWidth(A3P.thickMm)
  // A — external vertical lines
  for (const x of A3P.outerV.xs) line(x, A3P.outerV.y1, x, A3P.outerV.y2)
  // B — external row ticks
  for (let i = 0; i < A3P.outerH.count; i++) {
    const y = A3P.outerH.y0 + A3P.outerH.pitch * i
    line(A3P.outerH.left[0], y, A3P.outerH.left[1], y)
    line(A3P.outerH.right[0], y, A3P.outerH.right[1], y)
  }
  // D — internal intersection marks
  for (let i = 0; i < A3P.innerH.count; i++) {
    const y = A3P.innerH.y0 + A3P.innerH.pitch * i
    for (const [x1, x2] of A3P.innerH.segs) line(x1, y, x2, y)
  }
  // C — internal vertical gutter marks (thinner stroke)
  pdf.setLineWidth(A3P.thinMm)
  for (const s of A3P.innerV) line(s.x, s.y1, s.x, s.y2)

  pdf.setDrawColor(0, 0, 0)
}

// ---------------------------------------------------------------------------
// Client Mode — finished-card proof appearance (rounded corners, bleed hidden,
// soft edge shadow). Purely an overlay: card content, size and placement are
// never changed. Cards are queued while a page is drawn and the overlay is
// applied once per page (so neighbouring cards can't paint over shadows).
// PDF backgrounds (vector mode) are composited beneath the jsPDF layer, so the
// white edge mask covers them too.
// ---------------------------------------------------------------------------

const CM_FINISHED_LONG = 86 // finished (cut) card long side, mm
const CM_FINISHED_SHORT = 54 // finished (cut) card short side, mm
const CM_CORNER_RADIUS = 3.18 // ISO/IEC 7810 ID-1 corner radius, mm
const CM_K = 0.5522847498 // quarter-circle Bézier constant

let _clientModeQueue: Array<[number, number, number, number]> = []

/** Queue a drawn card rectangle for the Client Mode overlay (no-op unless enabled). */
export function queueClientModeCard(config: PrintConfig, x: number, y: number, w: number, h: number): void {
  if (config.clientMode) _clientModeQueue.push([x, y, w, h])
}

/** Apply the Client Mode overlay to all cards queued on the current page. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function flushClientModeCards(pdf: any, config: PrintConfig): void {
  const rects = _clientModeQueue
  _clientModeQueue = []
  if (!config.clientMode || rects.length === 0) return

  const trims = rects.map(([x, y, w, h]) => {
    // Hide bleed only when the artwork is larger than a finished card
    const long = Math.max(w, h)
    const short = Math.min(w, h)
    const bleed = Math.min(3, Math.max(0, Math.min((long - CM_FINISHED_LONG) / 2, (short - CM_FINISHED_SHORT) / 2)))
    const tx = x + bleed, ty = y + bleed, tw = w - 2 * bleed, th = h - 2 * bleed
    const r = Math.min(CM_CORNER_RADIUS, tw / 4, th / 4)
    return { x, y, w, h, bleed, tx, ty, tw, th, r }
  })

  pdf.setFillColor(255, 255, 255)

  // 1. White mask: bleed strips + the four corner areas outside the rounded edge
  for (const t of trims) {
    if (t.bleed > 0) {
      // 0.05 mm outward overlap hides viewer anti-aliasing seams at the artwork edge
      const e = 0.05
      pdf.rect(t.x - e, t.y - e, t.w + 2 * e, t.bleed + e, 'F')
      pdf.rect(t.x - e, t.ty + t.th, t.w + 2 * e, t.bleed + e, 'F')
      pdf.rect(t.x - e, t.ty, t.bleed + e, t.th, 'F')
      pdf.rect(t.tx + t.tw, t.ty, t.bleed + e, t.th, 'F')
    }
    const { tx, ty, tw, th, r } = t
    const k = r * CM_K
    pdf.lines([[r, 0], [-k, 0, -r, r - k, -r, r]], tx, ty, [1, 1], 'F', true)
    pdf.lines([[-r, 0], [k, 0, r, r - k, r, r]], tx + tw, ty, [1, 1], 'F', true)
    pdf.lines([[r, 0], [-k, 0, -r, -(r - k), -r, -r]], tx, ty + th, [1, 1], 'F', true)
    pdf.lines([[-r, 0], [k, 0, r, -(r - k), r, -r]], tx + tw, ty + th, [1, 1], 'F', true)
  }

  // 2. Soft edge shadow — only where it stays clear of every other card
  const SH_OFF_X = 0.15, SH_OFF_Y = 0.25, SH_LW = 0.3
  const layers: Array<[number, number]> = [[1.0, 242], [0.75, 228], [0.45, 205]] // [expand mm, grey]
  const reach = 1.0 + SH_LW / 2 + SH_OFF_Y // 1.4 mm — fits inside a 1.5 mm bleed band
  pdf.setLineWidth(SH_LW)
  for (let i = 0; i < trims.length; i++) {
    const t = trims[i]
    const ex0 = t.tx - reach, ey0 = t.ty - reach, ex1 = t.tx + t.tw + reach, ey1 = t.ty + t.th + reach
    const blocked = trims.some((o, j) => j !== i &&
      ex0 < o.x + o.w - 1e-6 && ex1 > o.x + 1e-6 && ey0 < o.y + o.h - 1e-6 && ey1 > o.y + 1e-6)
    if (blocked) continue
    for (const [d, g] of layers) {
      pdf.setDrawColor(g, g, g)
      pdf.roundedRect(t.tx - d + SH_OFF_X, t.ty - d + SH_OFF_Y, t.tw + 2 * d, t.th + 2 * d, t.r + d, t.r + d, 'S')
    }
  }
  pdf.setDrawColor(0, 0, 0)
}

// ---------------------------------------------------------------------------
// PDF Generation
// ---------------------------------------------------------------------------

export async function generatePDF(
  cards: RenderedCard[],
  config: PrintConfig,
  cardOrientation: 'horizontal' | 'vertical',
  onProgress?: (current: number, total: number, status: string) => void,
  customCardMm?: { w: number; h: number },
  addWatermark = false,
): Promise<Blob> {
  const { default: jsPDF } = await import('jspdf')

  const layout = calculateLayout(config, cardOrientation, customCardMm)
  const pages = distributeCards(cards, layout, config.printMode, config.orientation, config.duplexBack)

  // For rotated-90 mode, always use portrait regardless of config.orientation
  const effectivePdfOrientation = layout.rotateCards ? 'portrait' : config.orientation

  const pdf = new jsPDF({
    orientation: effectivePdfOrientation === 'landscape' ? 'landscape' : 'portrait',
    unit: 'mm',
    format: getJsPDFFormat(config.paperSize),
  })

  const totalPages = pages.length
  const CROP_LEN = 3 // mm
  const CROP_OFFSET = 1 // mm from card edge

  try {
    // Pre-rotate images if needed (only done once per unique data URL)
    if (layout.rotateCards) {
      onProgress?.(0, totalPages, 'Preparing rotated card images…')
      const uniqueUrls = new Set<string>()
      for (const card of cards) {
        uniqueUrls.add(card.frontDataUrl)
        uniqueUrls.add(card.backDataUrl)
      }
      await Promise.all(Array.from(uniqueUrls).map((url) => rotateImageData90(url)))
    }

  // ── Page-level /Rotate 180 for 'rotate-page-180' back arrangement ──────
  // Uses the same proven mechanism as rotated-90 mode: inject /Rotate into
  // the PDF page dictionary via the putPage event.  Only back pages receive
  // the rotation; front pages are unaffected.
  if (config.duplexBack === 'rotate-page-180') {
    const backPageNumbers = new Set<number>()
    pages.forEach((p, i) => { if (p.side === 'back') backPageNumbers.add(i + 1) }) // 1-indexed

    let putPageCounter = 0
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ; (pdf as any).internal.events.subscribe('putPage', function (this: any) {
        putPageCounter++
        if (backPageNumbers.has(putPageCounter)) {
          this.internal.write('/Rotate 180')
        }
      })
  }

  // ── Page-level /Rotate 180 for single-sided rotatePage180 ──────────────
  // Same mechanism, applied to ALL pages when front-only or back-only.
  if (config.rotatePage180 && (config.printMode === 'front-only' || config.printMode === 'back-only')) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ; (pdf as any).internal.events.subscribe('putPage', function (this: any) {
      this.internal.write('/Rotate 180')
    })
  }

  for (let pi = 0; pi < pages.length; pi++) {
    const page = pages[pi]
    onProgress?.(pi + 1, totalPages, `Rendering page ${pi + 1} of ${totalPages}…`)

    if (pi > 0) pdf.addPage()

    // Apply side adjustment (offset + rotation) for this page
    const adj = page.side === 'back' ? config.backAdjustment : config.frontAdjustment
    const hasAdj = adj.offsetX !== 0 || adj.offsetY !== 0 || adj.rotation !== 0
    if (hasAdj) {
      // Save the current graphics state
      ; (pdf as any).saveGraphicsState()
      // Apply translation
      if (adj.offsetX !== 0 || adj.offsetY !== 0) {
        // jsPDF doesn't have a direct translate; we offset all coordinates below
      }
      // Apply rotation around page center
      if (adj.rotation !== 0) {
        const cx = layout.pageW / 2
        const cy = layout.pageH / 2
        // Use internal matrix transform for rotation around center
        const rad = (adj.rotation * Math.PI) / 180
        const cos = Math.cos(rad)
        const sin = Math.sin(rad)
          // Translate to center, rotate, translate back
          ; (pdf as any).setCurrentTransformationMatrix(
            (pdf as any).Matrix(cos, sin, -sin, cos, cx - cx * cos + cy * sin, cy - cx * sin - cy * cos)
          )
      }
    }

    // Draw each card on this page
    for (const { slot, card } of page.cards) {
      let imgData = page.side === 'back' ? card.backDataUrl : card.frontDataUrl

      // For rotated-90 mode, use the pre-rotated image
      if (layout.rotateCards) {
        imgData = rotatedImageCache.get(imgData) ?? imgData
      }

      // Apply X/Y offset from side adjustment
      const drawX = slot.x + adj.offsetX
      const drawY = slot.y + adj.offsetY

      // Draw card image
      try {
        pdf.addImage(imgData, 'PNG', drawX, drawY, slot.w, slot.h)
      } catch {
        // Skip if image fails
      }

      queueClientModeCard(config, drawX, drawY, slot.w, slot.h)

      // Watermark overlay (admin opt-in)
      if (addWatermark) {
        drawVectorWatermark(pdf as any, drawX, drawY, slot.w, slot.h)
      }

      // Card borders
      if (config.cardBorders) {
        pdf.setDrawColor(200, 200, 200)
        pdf.setLineWidth(0.2)
        pdf.rect(drawX, drawY, slot.w, slot.h)
      }

      // Crop marks
      if (config.cropMarks) {
        pdf.setDrawColor(0, 0, 0)
        pdf.setLineWidth(0.15)

        // Top-left
        pdf.line(drawX - CROP_OFFSET - CROP_LEN, drawY, drawX - CROP_OFFSET, drawY)
        pdf.line(drawX, drawY - CROP_OFFSET - CROP_LEN, drawX, drawY - CROP_OFFSET)

        // Top-right
        pdf.line(drawX + slot.w + CROP_OFFSET, drawY, drawX + slot.w + CROP_OFFSET + CROP_LEN, drawY)
        pdf.line(drawX + slot.w, drawY - CROP_OFFSET - CROP_LEN, drawX + slot.w, drawY - CROP_OFFSET)

        // Bottom-left
        pdf.line(drawX - CROP_OFFSET - CROP_LEN, drawY + slot.h, drawX - CROP_OFFSET, drawY + slot.h)
        pdf.line(drawX, drawY + slot.h + CROP_OFFSET, drawX, drawY + slot.h + CROP_OFFSET + CROP_LEN)

        // Bottom-right
        pdf.line(drawX + slot.w + CROP_OFFSET, drawY + slot.h, drawX + slot.w + CROP_OFFSET + CROP_LEN, drawY + slot.h)
        pdf.line(drawX + slot.w, drawY + slot.h + CROP_OFFSET, drawX + slot.w, drawY + slot.h + CROP_OFFSET + CROP_LEN)
      }
    }

    // Side-by-side mode: draw back cards below fronts (proof-sheet layout)
    if (config.printMode === 'side-by-side') {
      for (const { slot, card } of page.cards) {
        const backAdj = config.backAdjustment
        const backX = slot.x + backAdj.offsetX
        const backY = slot.y + slot.h + config.gutterV + backAdj.offsetY
        if (backY + slot.h <= layout.pageH - config.margins.bottom) {
          let backImg = card.backDataUrl
          if (layout.rotateCards) {
            backImg = rotatedImageCache.get(backImg) ?? backImg
          }
          try {
            pdf.addImage(backImg, 'PNG', backX, backY, slot.w, slot.h)
          } catch { /* skip */ }

          queueClientModeCard(config, backX, backY, slot.w, slot.h)

          // Watermark overlay on back card (admin opt-in)
          if (addWatermark) {
            drawVectorWatermark(pdf as any, backX, backY, slot.w, slot.h)
          }

          if (config.cardBorders) {
            pdf.setDrawColor(200, 200, 200)
            pdf.setLineWidth(0.2)
            pdf.rect(backX, backY, slot.w, slot.h)
          }
          if (config.cropMarks) {
            pdf.setDrawColor(0, 0, 0)
            pdf.setLineWidth(0.15)
            pdf.line(backX + slot.w + CROP_OFFSET, backY, backX + slot.w + CROP_OFFSET + CROP_LEN, backY)
            pdf.line(backX + slot.w, backY - CROP_OFFSET - CROP_LEN, backX + slot.w, backY - CROP_OFFSET)
            pdf.line(backX + slot.w + CROP_OFFSET, backY + slot.h, backX + slot.w + CROP_OFFSET + CROP_LEN, backY + slot.h)
            pdf.line(backX + slot.w, backY + slot.h + CROP_OFFSET, backX + slot.w, backY + slot.h + CROP_OFFSET + CROP_LEN)
          }
        }
      }
    }

    // Client Mode overlay (inside any adjustment transform, so it tracks the cards)
    flushClientModeCards(pdf, config)

    // Restore graphics state if we applied adjustments
    if (hasAdj && adj.rotation !== 0) {
      ; (pdf as any).restoreGraphicsState()
    }

    // A3+ machine registration marks (A3+ only; drawn above artwork, outside adjustments)
    if (config.paperSize === 'a3plus') drawA3PlusMachineMarks(pdf, layout.pageW, layout.pageH)

    // Yield to main thread
    await new Promise((r) => setTimeout(r, 0))
  }

    onProgress?.(totalPages, totalPages, 'Finalizing PDF…')
    return pdf.output('blob')
  } finally {
    // Release rotated full-resolution card PNGs immediately after PDF output
    rotatedImageCache.clear()
  }
}

// ---------------------------------------------------------------------------
// Bulk image export
// ---------------------------------------------------------------------------

export function downloadCardAsFormat(
  card: RenderedCard,
  side: 'front' | 'back',
  format: 'png' | 'jpeg' = 'png',
) {
  const dataUrl = side === 'front' ? card.frontDataUrl : card.backDataUrl
  let finalUrl = dataUrl

  if (format === 'jpeg' && dataUrl.startsWith('data:image/png')) {
    // Convert PNG to JPEG via canvas
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = img.width
      canvas.height = img.height
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0)
      finalUrl = canvas.toDataURL('image/jpeg', 0.92)
      triggerDownload(finalUrl, card.memberName, side, format)
    }
    img.src = dataUrl
    return
  }

  triggerDownload(finalUrl, card.memberName, side, format)
}

function triggerDownload(url: string, name: string, side: string, format: string) {
  const link = document.createElement('a')
  link.download = `${name.replace(/\s+/g, '_')}_${side}.${format}`
  link.href = url
  link.click()
}

export async function bulkExportImages(
  cards: RenderedCard[],
  format: 'png' | 'jpeg',
  sides: 'front' | 'back' | 'both',
  onProgress?: (current: number, total: number) => void,
) {
  const total = cards.length * (sides === 'both' ? 2 : 1)
  let count = 0

  for (const card of cards) {
    if (sides === 'front' || sides === 'both') {
      downloadCardAsFormat(card, 'front', format)
      count++
      onProgress?.(count, total)
      await new Promise((r) => setTimeout(r, 300))
    }
    if (sides === 'back' || sides === 'both') {
      downloadCardAsFormat(card, 'back', format)
      count++
      onProgress?.(count, total)
      await new Promise((r) => setTimeout(r, 300))
    }
  }
}
