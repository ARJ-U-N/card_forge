/**
 * Vector PDF Renderer — renders card elements individually as vector objects
 * in the PDF instead of flattening each card into a single raster image.
 *
 * Text → vector PDF text
 * Shapes → vector PDF paths/primitives
 * QR codes → vector rectangles for dark modules
 * Code128 barcodes → vector bars
 * Images → raster image objects (not flattened with the card)
 *
 * Reuses existing print-layout slot calculations for page positioning.
 */

import type {
  CanvasElement,
  CardConfiguration,
  CardDocument,
  Design,
  Member,
} from '@/lib/models/types'
import {
  calculateLayout,
  distributeCards,
  type PrintConfig,
  type CardSlot,
  type PageLayout,
  type PrintPage,
  type LayoutMode,
  getJsPDFFormat,
  drawA3PlusMachineMarks,
  queueClientModeCard,
  flushClientModeCards,
} from '@/lib/print-layout'
import type { RenderedCard } from '@/lib/card-renderer'
import {
  BARCODE_MARGIN_PX,
  BARCODE_BAR_WIDTH,
  BARCODE_NAME_BG_HEIGHT_MM,
  BARCODE_LABEL_FONT_SIZE_PT,
  PX_PER_MM as BARCODE_PX_PER_MM,
  barcodeBarHeight,
} from '@/lib/barcode-layout'

// ---------------------------------------------------------------------------
// Coordinate conversion
// ---------------------------------------------------------------------------

// The Designer uses pixels based on CR-80: 324px / 85.6mm ≈ 3.785 px/mm
const DEFAULT_CARD_W_PX = 324
const DEFAULT_CARD_H_PX = 204
const PX_PER_MM = DEFAULT_CARD_W_PX / 85.6

/**
 * Convert Designer pixel coordinates to physical mm, given the card's mm dimensions
 * and its pixel canvas size.
 */
function pxToMm(pxValue: number, cardPxDim: number, cardMmDim: number): number {
  return (pxValue / cardPxDim) * cardMmDim
}

/**
 * Derive canvas pixel dimensions from card config (mirrors card-renderer logic)
 */
function cardPixelSize(config: CardConfiguration): { w: number; h: number } {
  const wmm = config.cardWidthMm ?? 85.6
  const hmm = config.cardHeightMm ?? 54
  return {
    w: Math.round(wmm * PX_PER_MM),
    h: Math.round(hmm * PX_PER_MM),
  }
}

// ---------------------------------------------------------------------------
// Dynamic text/image resolution (mirrors card-renderer.ts logic)
// ---------------------------------------------------------------------------

function resolveDynamicText(member: Member, fieldName: string): string {
  const custom = member.customFields?.[fieldName]
  if (custom) return custom
  switch (fieldName) {
    case 'fullName': return `${member.firstName} ${member.lastName}`.trim()
    case 'firstName': return member.firstName
    case 'lastName': return member.lastName
    case 'dateOfBirth': return member.dateOfBirth
    case 'title': return member.title
    case 'gender': return member.gender
    case 'employeeId': return member.employeeId
    case 'idNumber': return member.idNumber
    case 'parentPhone': return member.parentPhone
    case 'hireDate': return member.hireDate
    case 'branch': return member.branch
    case 'department': return member.department
    case 'expireDate': return member.expireDate
    case 'roomId': return member.roomId
    default: return member.customFields?.[fieldName] ?? `{${fieldName}}`
  }
}

function resolveDynamicImageSrc(member: Member, fieldName: string): string {
  switch (fieldName) {
    case 'profileImage': return member.profileImage
    case 'signature': return member.signature
    case 'divisionLogo': return member.divisionLogo
    case 'fingerprint': return member.fingerprint
    default: return member.customFields?.[fieldName] ?? ''
  }
}

// ---------------------------------------------------------------------------
// Image loader with cache
// ---------------------------------------------------------------------------

const _imgCache = new Map<string, string | null>()

async function loadImageAsDataUrl(src: string): Promise<string | null> {
  if (!src) return null
  if (_imgCache.has(src)) return _imgCache.get(src) ?? null

  return new Promise((resolve) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, 0, 0)
        const dataUrl = canvas.toDataURL('image/png')
        _imgCache.set(src, dataUrl)
        resolve(dataUrl)
      } catch {
        _imgCache.set(src, null)
        resolve(null)
      }
    }
    img.onerror = () => {
      _imgCache.set(src, null)
      resolve(null)
    }
    img.src = src
  })
}

/**
 * Clear cached image data URLs used by the vector PDF renderer.
 *
 * Call between batched exports to release memory from processed members'
 * dynamic images (profile photos, signatures, etc.).  Font registrations
 * are intentionally preserved — they are shared across batches and would
 * simply be re-registered.
 *
 * Static design images (logos, backgrounds) will be re-fetched and
 * re-cached on the next batch, which is a small cost compared to the
 * memory savings from releasing all per-member image data URLs.
 */
export function clearVectorImageCache(): void {
  _imgCache.clear()
}

// ---------------------------------------------------------------------------
// Original background image loader (Phase 2)
//
// For Static Images backgrounds that have an originalSrc (uploaded to Google
// Drive in Phase 1), fetch the original file and return it as a data URL that
// preserves its native format and resolution.
//
// - JPEG/PNG: fetched and converted to data URL without re-encoding through
//   canvas, preserving original pixel data and quality.
// - TIFF: decoded at full original resolution using utif2, then converted to
//   PNG data URL.
// - PDF: not handled here (uses existing preview fallback).
//
// Results are cached in _imgCache using the originalSrc URL as key, so each
// unique background is fetched only once per session regardless of how many
// cards reference it.
// ---------------------------------------------------------------------------

/** Detected format for addImage: 'JPEG' | 'PNG' */
interface OriginalImageResult {
  dataUrl: string
  format: 'JPEG' | 'PNG'
}

async function loadOriginalBackgroundAsDataUrl(
  originalSrc: string,
  originalMimeType: string,
): Promise<OriginalImageResult | null> {
  if (!originalSrc) return null

  // Check cache first (keyed by originalSrc)
  const cacheKey = `__orig__${originalSrc}`
  if (_imgCache.has(cacheKey)) {
    const cached = _imgCache.get(cacheKey)
    if (!cached) return null
    // Determine format from cached data URL
    const fmt = cached.startsWith('data:image/jpeg') ? 'JPEG' as const : 'PNG' as const
    return { dataUrl: cached, format: fmt }
  }

  try {
    const mimeNorm = (originalMimeType || '').toLowerCase()

    // Skip PDF backgrounds — use existing preview fallback
    if (mimeNorm === 'application/pdf') return null

    // Fetch original file from Google Drive proxy
    const res = await fetch(originalSrc)
    if (!res.ok) {
      console.warn(`[vector-pdf] Failed to fetch original background (${res.status}): ${originalSrc}`)
      _imgCache.set(cacheKey, null)
      return null
    }

    const blob = await res.blob()

    // ── TIFF: decode at full resolution using utif2 ──
    if (mimeNorm === 'image/tiff' || mimeNorm === 'image/tif') {
      try {
        const UTIF = await import('utif2')
        const arrayBuffer = await blob.arrayBuffer()
        const ifds = UTIF.decode(arrayBuffer)
        if (ifds.length === 0) {
          _imgCache.set(cacheKey, null)
          return null
        }
        UTIF.decodeImage(arrayBuffer, ifds[0])
        const rgba = UTIF.toRGBA8(ifds[0])
        const width = ifds[0].width
        const height = ifds[0].height

        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')!
        const imageData = ctx.createImageData(width, height)
        imageData.data.set(new Uint8Array(rgba))
        ctx.putImageData(imageData, 0, 0)
        const dataUrl = canvas.toDataURL('image/png')

        _imgCache.set(cacheKey, dataUrl)
        return { dataUrl, format: 'PNG' }
      } catch (err) {
        console.warn('[vector-pdf] TIFF decode failed for original, falling back to preview:', err)
        _imgCache.set(cacheKey, null)
        return null
      }
    }

    // ── JPEG / PNG: convert blob to data URL directly (no canvas re-encode) ──
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onloadend = () => resolve(reader.result as string)
      reader.onerror = () => reject(new Error('FileReader failed'))
      reader.readAsDataURL(blob)
    })

    const format: 'JPEG' | 'PNG' =
      mimeNorm === 'image/jpeg' || mimeNorm === 'image/jpg' ? 'JPEG' : 'PNG'

    _imgCache.set(cacheKey, dataUrl)
    return { dataUrl, format }
  } catch (err) {
    console.warn('[vector-pdf] Failed to load original background:', err)
    _imgCache.set(cacheKey, null)
    return null
  }
}

// ---------------------------------------------------------------------------
// PDF background tracking for vector embedding (Phase 3)
// ---------------------------------------------------------------------------

interface PdfBackgroundEntry {
  pageIndex: number
  xMm: number
  yMm: number
  wMm: number
  hMm: number
  originalSrc: string
  pdfPageNum: number
}

let _pdfBackgrounds: PdfBackgroundEntry[] = []
let _currentVectorPageIndex = 0

// ---------------------------------------------------------------------------
// QR Code vector generation
// ---------------------------------------------------------------------------

interface QRMatrix {
  modules: { data: Uint8Array; size: number }
}

async function getQRMatrix(text: string): Promise<QRMatrix | null> {
  try {
    const QRCode = await import('qrcode')
    const qr = QRCode.create(text || 'N/A', { errorCorrectionLevel: 'M' })
    return qr as unknown as QRMatrix
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Code128 barcode encoding
// ---------------------------------------------------------------------------

interface BarcodeBar {
  x: number
  width: number
  height: number
}

/** Result from getCode128Bars including margin metrics for proper positioning */
interface BarcodeBarResult {
  bars: BarcodeBar[]
  /** Fraction of the total height that is top margin (same for bottom) */
  verticalMarginFraction: number
}

async function getCode128Bars(
  text: string,
  totalWidth: number,
  totalHeight: number,
): Promise<BarcodeBarResult> {
  try {
    const JsBarcode = await import('jsbarcode')
    // Render to a temporary canvas to extract encoding
    const canvas = document.createElement('canvas')
    // Convert mm dimensions to pixel-equivalent so JsBarcode produces
    // the same proportions as Designer/card-renderer (which work in px).
    const heightPx = totalHeight * BARCODE_PX_PER_MM
    JsBarcode.default(canvas, text || '0000', {
      format: 'CODE128',
      width: BARCODE_BAR_WIDTH,
      height: barcodeBarHeight(heightPx),
      displayValue: false,
      margin: BARCODE_MARGIN_PX,
    })

    // Extract bar data from canvas pixel analysis
    const ctx = canvas.getContext('2d')!
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const bars: BarcodeBar[] = []

    // JsBarcode margin adds BARCODE_MARGIN_PX white margin on all sides.
    // Canvas height = totalHeight + 4, so the vertical margin fraction is:
    const verticalMarginFraction = 2 / canvas.height
    // Actual bar height in the scaled output
    const barVisualHeight = totalHeight * (1 - 2 * verticalMarginFraction)

    // Scan the MIDDLE row of the canvas to find bars.
    // y=0 is in the top margin and would find no dark pixels.
    const scanY = Math.floor(canvas.height / 2)
    let inBar = false
    let barStart = 0

    for (let x = 0; x < canvas.width; x++) {
      // Check if pixel column is dark (black bar) at the scan row
      const idx = (scanY * canvas.width + x) * 4
      const isDark = imageData.data[idx] < 128
      if (isDark && !inBar) {
        inBar = true
        barStart = x
      } else if (!isDark && inBar) {
        inBar = false
        // Scale x positions to totalWidth (margin included in canvas.width)
        const scaledX = (barStart / canvas.width) * totalWidth
        const scaledW = ((x - barStart) / canvas.width) * totalWidth
        bars.push({ x: scaledX, width: scaledW, height: barVisualHeight })
      }
    }
    // Handle bar at end
    if (inBar) {
      const scaledX = (barStart / canvas.width) * totalWidth
      const scaledW = ((canvas.width - barStart) / canvas.width) * totalWidth
      bars.push({ x: scaledX, width: scaledW, height: barVisualHeight })
    }

    return { bars, verticalMarginFraction }
  } catch {
    return { bars: [], verticalMarginFraction: 0 }
  }
}

// ---------------------------------------------------------------------------
// Font embedding helpers
// ---------------------------------------------------------------------------

/**
 * Custom fonts registered per jsPDF instance. A module-level set was used
 * before, which meant only the FIRST PDF (or first batch) got the font —
 * every later jsPDF document skipped addFont and silently fell back.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _registeredFonts = new WeakMap<any, Map<string, boolean>>()

/**
 * Attempt to convert a data URL font to a format jsPDF can embed.
 * jsPDF supports TrueType (TTF / TrueType-flavoured OTF) via addFileToVFS + addFont.
 * WOFF/WOFF2 and CFF-flavoured OTF cannot be embedded directly.
 */
async function registerCustomFont(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdf: any,
  fontFamily: string,
  fontData: string,
): Promise<boolean> {
  if (!fontData || !fontFamily) return false
  let perPdf = _registeredFonts.get(pdf)
  if (!perPdf) { perPdf = new Map(); _registeredFonts.set(pdf, perPdf) }
  const cached = perPdf.get(fontFamily)
  if (cached !== undefined) return cached

  let ok = false
  try {
    // Accept any data URL MIME (Windows often yields "" or application/octet-stream for .ttf)
    const comma = fontData.indexOf(',')
    if (!fontData.startsWith('data:') || comma < 0 || !fontData.slice(0, comma).includes(';base64')) {
      perPdf.set(fontFamily, false)
      return false
    }
    const base64 = fontData.slice(comma + 1)

    // Detect the real format from the file signature rather than the MIME type
    const sig = base64.slice(0, 6)
    if (sig.startsWith('d09GR') || sig.startsWith('d09GMg')) { // "wOFF" / "wOF2"
      console.warn(`[VectorPDF] Font "${fontFamily}" is WOFF/WOFF2 — cannot embed in vector PDF. Please import the TTF version.`)
    } else if (sig.startsWith('T1RUTw')) { // "OTTO" = CFF-based OpenType
      console.warn(`[VectorPDF] Font "${fontFamily}" is CFF-based OTF — cannot embed in vector PDF. Please import the TTF version.`)
    } else {
      const fileName = `${fontFamily.replace(/[^a-zA-Z0-9]/g, '_')}.ttf`
      pdf.addFileToVFS(fileName, base64)
      // Register the same file for every style so bold/italic elements keep
      // the custom typeface instead of falling back to Helvetica.
      for (const style of ['normal', 'bold', 'italic', 'bolditalic']) {
        pdf.addFont(fileName, fontFamily, style)
      }
      ok = true
    }
  } catch (err) {
    console.warn(`[VectorPDF] Failed to register font "${fontFamily}":`, err)
  }
  perPdf.set(fontFamily, ok)
  return ok
}

// ---------------------------------------------------------------------------
// Polygon path helpers for jsPDF
// ---------------------------------------------------------------------------

function polygonPoints(
  cx: number, cy: number, rx: number, ry: number, sides: number,
): { x: number; y: number }[] {
  const pts: { x: number; y: number }[] = []
  const angleOffset = -Math.PI / 2
  for (let i = 0; i < sides; i++) {
    const angle = angleOffset + (2 * Math.PI * i) / sides
    pts.push({
      x: cx + rx * Math.cos(angle),
      y: cy + ry * Math.sin(angle),
    })
  }
  return pts
}

function shapeSides(shape: string): number | null {
  const map: Record<string, number> = {
    pentagon: 5, hexagon: 6, heptagon: 7, octagon: 8,
    nonagon: 9, decagon: 10,
  }
  return map[shape] ?? null
}

// ---------------------------------------------------------------------------
// Core vector card renderer
// ---------------------------------------------------------------------------

/**
 * Render a single card's elements as vector objects into the jsPDF at a given
 * position (slotX, slotY) in mm.
 */
async function renderCardVectorAtSlot(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdf: any,
  cardDoc: CardDocument,
  config: CardConfiguration,
  member: Member,
  slotX: number,
  slotY: number,
  slotW: number,
  slotH: number,
  isRotated90: boolean,
) {
  const { w: baseW, h: baseH } = cardPixelSize(config)
  const isVertical = config.orientation === 'vertical'
  const cardPxW = isVertical ? baseH : baseW
  const cardPxH = isVertical ? baseW : baseH

  // Physical card mm dimensions (NOT slot dims, which may be swapped for rotated-90)
  const cardMmW = isVertical
    ? (config.cardHeightMm ?? 54)
    : (config.cardWidthMm ?? 85.6)
  const cardMmH = isVertical
    ? (config.cardWidthMm ?? 85.6)
    : (config.cardHeightMm ?? 54)

  // Save graphics state for card clipping
  pdf.saveGraphicsState()

  if (isRotated90) {
    // For rotated-90: the slot dimensions are swapped (slotW = cardMmH, slotH = cardMmW)
    // because calculateLayout() swaps card W↔H for rotated slots.
    //
    // Strategy: apply a 90° clockwise rotation around the slot center FIRST,
    // then clip and draw in the rotated coordinate space. This ensures the
    // clip region and content share the same coordinate system.
    //
    // The unrotated card rect (cardMmW × cardMmH) is centered in the slot;
    // after the CTM rotation this maps to exactly fill the slot (slotW × slotH).

    const cx = slotX + slotW / 2
    const cy = slotY + slotH / 2
    const rad = (90 * Math.PI) / 180
    const cos = Math.cos(rad)
    const sin = Math.sin(rad)
    // Rotate 90° clockwise around slot center
    pdf.setCurrentTransformationMatrix(
      pdf.Matrix(cos, sin, -sin, cos, cx - cx * cos + cy * sin, cy - cx * sin - cy * cos),
    )

    // Now clip in the ROTATED coordinate space (card's native rect)
    const rOriginX = cx - cardMmW / 2
    const rOriginY = cy - cardMmH / 2
    clipRect(pdf, rOriginX, rOriginY, cardMmW, cardMmH)
  } else {
    // Normal card clipping at slot position
    clipRect(pdf, slotX, slotY, slotW, slotH)
  }

  // Determine the origin where card content is drawn
  // For rotated-90: the card rect is centered in the slot in the rotated
  // coordinate space. Both clip and content use this same origin.
  const originX = isRotated90 ? slotX + slotW / 2 - cardMmW / 2 : slotX
  const originY = isRotated90 ? slotY + slotH / 2 - cardMmH / 2 : slotY

  // Check if this card has a PDF background (Phase 3) — skip solid bg if so
  // because the original PDF IS the background and will be composited by pdf-lib
  const hasPdfBackground = cardDoc.elements.some(
    el => el.visible && el.type === 'image' && !el.props.dynamic &&
      (el.props.originalMimeType as string)?.toLowerCase() === 'application/pdf' &&
      !!(el.props.originalSrc as string)
  )

  // Draw background (skip for PDF-background cards — the original PDF provides it)
  if (!hasPdfBackground) {
    const bg = cardDoc.background || config.frontBackground || '#ffffff'
    if (bg.startsWith('linear-gradient')) {
      // Gradient backgrounds must be rasterized as they can't be easily represented as vector
      await drawGradientBackground(pdf, bg, originX, originY, cardMmW, cardMmH, cardPxW, cardPxH)
    } else {
      const rgb = parseColor(bg)
      pdf.setFillColor(rgb.r, rgb.g, rgb.b)
      pdf.rect(originX, originY, cardMmW, cardMmH, 'F')
    }
  }

  // Sort elements by z-index
  const sorted = [...cardDoc.elements].sort((a, b) => a.zIndex - b.zIndex)

  for (const el of sorted) {
    if (!el.visible) continue

    // Convert element pixel coords to mm
    const elXmm = pxToMm(el.x, cardPxW, cardMmW) + originX
    const elYmm = pxToMm(el.y, cardPxH, cardMmH) + originY
    const elWmm = pxToMm(el.width, cardPxW, cardMmW)
    const elHmm = pxToMm(el.height, cardPxH, cardMmH)

    const opacity = (el.props.opacity as number) ?? 1
    if (opacity < 1) {
      pdf.saveGraphicsState()
      pdf.setGState(pdf.GState({ opacity }))
    }

    // Handle element rotation
    const hasRotation = el.rotation && el.rotation !== 0
    if (hasRotation) {
      pdf.saveGraphicsState()
      const cx = elXmm + elWmm / 2
      const cy = elYmm + elHmm / 2
      const rad = (el.rotation * Math.PI) / 180
      const cos = Math.cos(rad)
      const sin = Math.sin(rad)
      pdf.setCurrentTransformationMatrix(
        pdf.Matrix(cos, sin, -sin, cos, cx - cx * cos + cy * sin, cy - cx * sin - cy * cos),
      )
    }

    switch (el.type) {
      case 'text':
        await renderVectorText(pdf, el, elXmm, elYmm, elWmm, elHmm, cardPxW, cardMmW)
        break
      case 'field':
        await renderVectorField(pdf, el, member, elXmm, elYmm, elWmm, elHmm, cardPxW, cardMmW)
        break
      case 'image':
        await renderVectorImage(pdf, el, member, elXmm, elYmm, elWmm, elHmm, cardPxW, cardPxH, cardMmW, cardMmH)
        break
      case 'shape':
        renderVectorShape(pdf, el, elXmm, elYmm, elWmm, elHmm)
        break
    }

    if (hasRotation) {
      pdf.restoreGraphicsState()
    }
    if (opacity < 1) {
      pdf.restoreGraphicsState()
    }
  }

  // Restore from card clipping
  pdf.restoreGraphicsState()
}

// ---------------------------------------------------------------------------
// Clipping helper
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function clipRect(pdf: any, x: number, y: number, w: number, h: number) {
  // Use internal PDF operators for clipping rectangle
  // jsPDF's rect with 'clip' mode isn't always available, so use raw PDF ops
  pdf.rect(x, y, w, h, null)
  // Apply clip using internal method
  const pdfInternal = pdf.internal
  if (pdfInternal && typeof pdfInternal.write === 'function') {
    pdfInternal.write('W n')
  }
}

// ---------------------------------------------------------------------------
// Color parsing
// ---------------------------------------------------------------------------

function parseColor(color: string): { r: number; g: number; b: number } {
  if (!color) return { r: 255, g: 255, b: 255 }

  // Handle hex colors
  if (color.startsWith('#')) {
    let hex = color.slice(1)
    if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2]
    if (hex.length === 8) hex = hex.slice(0, 6) // strip alpha
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
    }
  }

  // Handle rgb/rgba
  const rgbMatch = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/)
  if (rgbMatch) {
    return {
      r: parseInt(rgbMatch[1]),
      g: parseInt(rgbMatch[2]),
      b: parseInt(rgbMatch[3]),
    }
  }

  // Named colors fallback
  const named: Record<string, { r: number; g: number; b: number }> = {
    transparent: { r: 255, g: 255, b: 255 },
    white: { r: 255, g: 255, b: 255 },
    black: { r: 0, g: 0, b: 0 },
    red: { r: 255, g: 0, b: 0 },
    green: { r: 0, g: 128, b: 0 },
    blue: { r: 0, g: 0, b: 255 },
  }
  return named[color.toLowerCase()] ?? { r: 0, g: 0, b: 0 }
}

// ---------------------------------------------------------------------------
// Gradient background fallback (rasterize only the gradient)
// ---------------------------------------------------------------------------

async function drawGradientBackground(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdf: any,
  bg: string,
  x: number,
  y: number,
  wMm: number,
  hMm: number,
  cardPxW: number,
  cardPxH: number,
) {
  try {
    const canvas = document.createElement('canvas')
    canvas.width = cardPxW
    canvas.height = cardPxH
    const ctx = canvas.getContext('2d')!

    const match = bg.match(/linear-gradient\((\d+)deg,\s*([^,]+),\s*([^)]+)\)/)
    if (match) {
      const angle = parseInt(match[1]) * (Math.PI / 180)
      const x1 = cardPxW / 2 + Math.cos(angle + Math.PI) * cardPxW / 2
      const y1 = cardPxH / 2 + Math.sin(angle + Math.PI) * cardPxH / 2
      const x2 = cardPxW / 2 + Math.cos(angle) * cardPxW / 2
      const y2 = cardPxH / 2 + Math.sin(angle) * cardPxH / 2
      const grad = ctx.createLinearGradient(x1, y1, x2, y2)
      const stops = bg.match(/#[0-9a-fA-F]{3,8}|rgb[a]?\([^)]+\)/g)
      if (stops) {
        stops.forEach((s, i) => grad.addColorStop(i / Math.max(1, stops.length - 1), s.trim()))
      }
      ctx.fillStyle = grad
    } else {
      ctx.fillStyle = '#ffffff'
    }
    ctx.fillRect(0, 0, cardPxW, cardPxH)

    const dataUrl = canvas.toDataURL('image/png')
    pdf.addImage(dataUrl, 'PNG', x, y, wMm, hMm)
  } catch {
    // Fallback to white
    pdf.setFillColor(255, 255, 255)
    pdf.rect(x, y, wMm, hMm, 'F')
  }
}

// ---------------------------------------------------------------------------
// Vector text renderer
// ---------------------------------------------------------------------------

function mapFontToJsPDF(fontFamily: string): string {
  // jsPDF built-in fonts
  const lower = fontFamily.toLowerCase()
  if (lower.includes('courier') || lower.includes('mono')) return 'courier'
  if (lower.includes('times') || lower.includes('serif') && !lower.includes('sans')) return 'times'
  // Default to helvetica (closest to Inter/sans-serif)
  return 'helvetica'
}

async function renderVectorText(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdf: any,
  el: CanvasElement,
  xMm: number,
  yMm: number,
  wMm: number,
  _hMm: number,
  cardPxW: number,
  cardMmW: number,
) {
  const text = (el.props.text as string) ?? ''
  if (!text) return

  const fontSize = (el.props.fontSize as number) ?? 14
  const fontWeight = (el.props.fontWeight as string) ?? 'normal'
  const fontStyle = (el.props.fontStyle as string) ?? 'normal'
  const fontFamily = (el.props.fontFamily as string) ?? 'Inter, sans-serif'
  const color = (el.props.color as string) ?? '#000'
  const textAlign = (el.props.textAlign as string) ?? 'left'
  const customFontData = (el.props.customFontData as string) ?? ''

  // Convert font size from px to mm (relative to card dimensions)
  const fontSizeMm = pxToMm(fontSize, cardPxW, cardMmW)
  // jsPDF uses points (1 pt = 0.352778 mm)
  const fontSizePt = fontSizeMm / 0.352778

  // Try to register custom font
  let usedFontFamily = mapFontToJsPDF(fontFamily)
  if (customFontData) {
    const registered = await registerCustomFont(pdf, fontFamily, customFontData)
    if (registered) usedFontFamily = fontFamily
  }

  // Determine jsPDF font style
  let jsPDFStyle = 'normal'
  if (fontWeight === 'bold' && fontStyle === 'italic') jsPDFStyle = 'bolditalic'
  else if (fontWeight === 'bold') jsPDFStyle = 'bold'
  else if (fontStyle === 'italic') jsPDFStyle = 'italic'

  const rgb = parseColor(color)
  pdf.setTextColor(rgb.r, rgb.g, rgb.b)
  pdf.setFont(usedFontFamily, jsPDFStyle)
  pdf.setFontSize(fontSizePt)

  // Handle multiline text
  const lines = text.split('\n')
  const lineHeightMm = fontSizeMm * 1.3

  // Determine text X based on alignment
  let textX = xMm
  let align: 'left' | 'center' | 'right' = 'left'
  if (textAlign === 'center') {
    textX = xMm + wMm / 2
    align = 'center'
  } else if (textAlign === 'right') {
    textX = xMm + wMm
    align = 'right'
  }

  lines.forEach((line, i) => {
    const lineY = yMm + fontSizeMm + i * lineHeightMm
    pdf.text(line, textX, lineY, {
      align,
      maxWidth: wMm,
    })
  })
}

// ---------------------------------------------------------------------------
// Vector field (dynamic text) renderer
// ---------------------------------------------------------------------------

async function renderVectorField(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdf: any,
  el: CanvasElement,
  member: Member,
  xMm: number,
  yMm: number,
  wMm: number,
  hMm: number,
  cardPxW: number,
  cardMmW: number,
) {
  const fieldName = (el.props.fieldName as string) ?? ''
  const label = (el.props.label as string) ?? ''
  const resolvedText = label + resolveDynamicText(member, fieldName)

  // Create a synthetic text element with the resolved text
  const syntheticEl: CanvasElement = {
    ...el,
    props: {
      ...el.props,
      text: resolvedText,
    },
  }

  await renderVectorText(pdf, syntheticEl, xMm, yMm, wMm, hMm, cardPxW, cardMmW)
}

// ---------------------------------------------------------------------------
// Vector image renderer (images remain raster, but with vector clipping/borders)
// ---------------------------------------------------------------------------

async function renderVectorImage(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdf: any,
  el: CanvasElement,
  member: Member,
  xMm: number,
  yMm: number,
  wMm: number,
  hMm: number,
  cardPxW: number,
  cardPxH: number,
  cardMmW: number,
  cardMmH: number,
) {
  const borderSize = (el.props.borderSize as number) ?? 0
  const borderColor = (el.props.borderColor as string) ?? '#000'

  // Independent corner radii
  const legacyR = (el.props.borderRadius as number) ?? 0
  const rTL = (el.props.borderRadiusTL as number) ?? legacyR
  const rTR = (el.props.borderRadiusTR as number) ?? legacyR
  const rBR = (el.props.borderRadiusBR as number) ?? legacyR
  const rBL = (el.props.borderRadiusBL as number) ?? legacyR
  const hasRadius = rTL > 0 || rTR > 0 || rBR > 0 || rBL > 0

  // Shape support
  const imageShape = (el.props.imageShape as string) ?? 'rectangle'
  const sides = shapeSides(imageShape)
  const isCircle = imageShape === 'circle'
  const isOval = imageShape === 'oval'
  const isPolygon = sides !== null

  // Check if QR code
  if (el.props.qrCode) {
    const fieldName = (el.props.fieldName as string) ?? 'employeeId'
    const qrText = resolveDynamicText(member, fieldName)
    const qrExtraBorder = !!el.props.qrExtraWhiteBorder
    const qrCornerRadius = qrExtraBorder ? ((el.props.qrCornerRadius as number) ?? 0) : 0
    await renderVectorQR(pdf, qrText, xMm, yMm, wMm, hMm, qrExtraBorder, qrCornerRadius)
    return
  }

  // Check if barcode
  if (el.props.barcode) {
    const fieldName = (el.props.fieldName as string) ?? 'employeeId'
    const bcText = resolveDynamicText(member, fieldName)
    // fieldName IS the table column heading for table-based designs
    await renderVectorBarcode(pdf, bcText, xMm, yMm, wMm, hMm, !!el.props.needName, fieldName)
    return
  }

  // Resolve image source
  let imgSrc = ''
  let imgFormat: 'JPEG' | 'PNG' = 'PNG'
  let useOriginal = false

  if (el.props.dynamic) {
    const fieldName = (el.props.fieldName as string) ?? 'profileImage'
    imgSrc = resolveDynamicImageSrc(member, fieldName)
  } else {
    // Static image
    const originalSrc = (el.props.originalSrc as string) ?? ''
    const originalMimeType = (el.props.originalMimeType as string) ?? ''

    // Phase 3: PDF backgrounds — record for pdf-lib post-processing, skip jsPDF rendering
    if (originalSrc && originalMimeType.toLowerCase() === 'application/pdf') {
      _pdfBackgrounds.push({
        pageIndex: _currentVectorPageIndex,
        xMm, yMm, wMm, hMm,
        originalSrc,
        pdfPageNum: (el.props.originalPdfPage as number) ?? 0,
      })
      return
    }

    // Phase 2: try original for non-PDF types (JPEG, PNG, TIFF)
    if (originalSrc && originalMimeType) {
      const originalResult = await loadOriginalBackgroundAsDataUrl(originalSrc, originalMimeType)
      if (originalResult) {
        imgSrc = originalResult.dataUrl
        imgFormat = originalResult.format
        useOriginal = true
      }
    }

    // Fall back to preview if original not available
    if (!useOriginal) {
      imgSrc = (el.props.src as string) ?? ''
    }
  }

  if (!imgSrc) return

  // Load the image (for originals, imgSrc is already a data URL; for previews/dynamic, load via Image element)
  let dataUrl: string | null
  if (useOriginal) {
    // Already a data URL from loadOriginalBackgroundAsDataUrl
    dataUrl = imgSrc
  } else {
    dataUrl = await loadImageAsDataUrl(imgSrc)
  }
  if (!dataUrl) return

  // Apply clipping for non-rectangular shapes
  const needsClip = isCircle || isOval || isPolygon || hasRadius
  if (needsClip) {
    pdf.saveGraphicsState()

    if (isCircle || isOval) {
      // Ellipse clip
      drawEllipsePath(pdf, xMm + wMm / 2, yMm + hMm / 2, wMm / 2, hMm / 2)
      const pdfInternal = pdf.internal
      if (pdfInternal && typeof pdfInternal.write === 'function') {
        pdfInternal.write('W n')
      }
    } else if (isPolygon) {
      // Polygon clip
      drawPolygonPath(pdf, xMm + wMm / 2, yMm + hMm / 2, wMm / 2, hMm / 2, sides!)
      const pdfInternal = pdf.internal
      if (pdfInternal && typeof pdfInternal.write === 'function') {
        pdfInternal.write('W n')
      }
    } else if (hasRadius) {
      // Rounded rect clip — convert radii from px to mm
      const rTLmm = pxToMm(rTL, cardPxW, cardMmW)
      const rTRmm = pxToMm(rTR, cardPxW, cardMmW)
      const rBRmm = pxToMm(rBR, cardPxW, cardMmW)
      const rBLmm = pxToMm(rBL, cardPxW, cardMmW)
      drawRoundRectPath(pdf, xMm, yMm, wMm, hMm, rTLmm, rTRmm, rBRmm, rBLmm)
      const pdfInternal = pdf.internal
      if (pdfInternal && typeof pdfInternal.write === 'function') {
        pdfInternal.write('W n')
      }
    }
  }

  // Draw the raster image (use detected format for originals, PNG for previews)
  try {
    pdf.addImage(dataUrl, imgFormat, xMm, yMm, wMm, hMm)
  } catch {
    // Skip if image fails
  }

  if (needsClip) {
    pdf.restoreGraphicsState()
  }

  // Draw vector border
  if (borderSize > 0) {
    const borderMm = pxToMm(borderSize, cardPxW, cardMmW)
    const borderRgb = parseColor(borderColor)
    pdf.setDrawColor(borderRgb.r, borderRgb.g, borderRgb.b)
    pdf.setLineWidth(borderMm)

    if (isCircle || isOval) {
      pdf.ellipse(xMm + wMm / 2, yMm + hMm / 2, wMm / 2, hMm / 2, 'S')
    } else if (isPolygon) {
      const pts = polygonPoints(xMm + wMm / 2, yMm + hMm / 2, wMm / 2, hMm / 2, sides!)
      drawPolygonLines(pdf, pts)
    } else if (hasRadius) {
      const rTLmm = pxToMm(rTL, cardPxW, cardMmW)
      const rTRmm = pxToMm(rTR, cardPxW, cardMmW)
      const rBRmm = pxToMm(rBR, cardPxW, cardMmW)
      const rBLmm = pxToMm(rBL, cardPxW, cardMmW)
      drawRoundRectPath(pdf, xMm, yMm, wMm, hMm, rTLmm, rTRmm, rBRmm, rBLmm)
      pdf.stroke()
    } else {
      pdf.rect(xMm, yMm, wMm, hMm, 'S')
    }
  }
}

// ---------------------------------------------------------------------------
// Vector QR code renderer
// ---------------------------------------------------------------------------

async function renderVectorQR(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdf: any,
  text: string,
  xMm: number,
  yMm: number,
  wMm: number,
  hMm: number,
  extraBorder = false,
  cornerRadiusMm = 0,
) {
  const qr = await getQRMatrix(text)
  if (!qr) return

  const size = qr.modules.size
  const modules = qr.modules.data

  // Use the smaller dimension for a square QR
  const qrDim = Math.min(wMm, hMm)

  // Extra border: add 5% padding around the QR modules
  const extraPad = extraBorder ? qrDim * 0.05 : 0
  const innerDim = qrDim - extraPad * 2
  const moduleSize = innerDim / size

  // Center the QR in the element
  const offsetX = xMm + (wMm - qrDim) / 2 + extraPad
  const offsetY = yMm + (hMm - qrDim) / 2 + extraPad

  // White background (rounded if needed)
  pdf.setFillColor(255, 255, 255)
  if (extraBorder && cornerRadiusMm > 0) {
    pdf.roundedRect(xMm, yMm, wMm, hMm, cornerRadiusMm, cornerRadiusMm, 'F')

    // Draw dark modules, skipping any that fall outside the rounded rect boundary
    pdf.setFillColor(0, 0, 0)
    for (let row = 0; row < size; row++) {
      for (let col = 0; col < size; col++) {
        if (modules[row * size + col]) {
          const mx = offsetX + col * moduleSize
          const my = offsetY + row * moduleSize
          // Check if this module's corners are inside the rounded rect
          if (isInsideRoundedRect(mx, my, moduleSize, moduleSize, xMm, yMm, wMm, hMm, cornerRadiusMm)) {
            pdf.rect(mx, my, moduleSize, moduleSize, 'F')
          }
        }
      }
    }
  } else {
    pdf.rect(xMm, yMm, wMm, hMm, 'F')

    // Draw dark modules as vector rectangles
    pdf.setFillColor(0, 0, 0)
    for (let row = 0; row < size; row++) {
      for (let col = 0; col < size; col++) {
        if (modules[row * size + col]) {
          pdf.rect(
            offsetX + col * moduleSize,
            offsetY + row * moduleSize,
            moduleSize,
            moduleSize,
            'F',
          )
        }
      }
    }
  }
}

/** Check if a small rect is fully inside a rounded rect boundary */
function isInsideRoundedRect(
  mx: number, my: number, mw: number, mh: number,
  rx: number, ry: number, rw: number, rh: number,
  r: number,
): boolean {
  // Check all four corners of the module
  return (
    isPointInsideRoundedRect(mx, my, rx, ry, rw, rh, r) &&
    isPointInsideRoundedRect(mx + mw, my, rx, ry, rw, rh, r) &&
    isPointInsideRoundedRect(mx, my + mh, rx, ry, rw, rh, r) &&
    isPointInsideRoundedRect(mx + mw, my + mh, rx, ry, rw, rh, r)
  )
}

/** Check if a point is inside a rounded rect */
function isPointInsideRoundedRect(
  px: number, py: number,
  rx: number, ry: number, rw: number, rh: number,
  r: number,
): boolean {
  // Must be inside the outer rect first
  if (px < rx || px > rx + rw || py < ry || py > ry + rh) return false
  // Check each corner zone
  // Top-left corner
  if (px < rx + r && py < ry + r) {
    const dx = px - (rx + r), dy = py - (ry + r)
    return dx * dx + dy * dy <= r * r
  }
  // Top-right corner
  if (px > rx + rw - r && py < ry + r) {
    const dx = px - (rx + rw - r), dy = py - (ry + r)
    return dx * dx + dy * dy <= r * r
  }
  // Bottom-right corner
  if (px > rx + rw - r && py > ry + rh - r) {
    const dx = px - (rx + rw - r), dy = py - (ry + rh - r)
    return dx * dx + dy * dy <= r * r
  }
  // Bottom-left corner
  if (px < rx + r && py > ry + rh - r) {
    const dx = px - (rx + r), dy = py - (ry + rh - r)
    return dx * dx + dy * dy <= r * r
  }
  return true
}

// ---------------------------------------------------------------------------
// Vector Code128 barcode renderer
// ---------------------------------------------------------------------------

async function renderVectorBarcode(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdf: any,
  text: string,
  xMm: number,
  yMm: number,
  wMm: number,
  hMm: number,
  needName = false,
  label = '',
) {
  // White background — covers the full element area
  pdf.setFillColor(255, 255, 255)
  pdf.rect(xMm, yMm, wMm, hMm, 'F')

  // Get barcode bars with margin metrics matching JsBarcode margin:2.
  // The barcode geometry is identical whether needName is ON or OFF.
  const result = await getCode128Bars(text, wMm, hMm)
  if (result.bars.length === 0) return

  // Offset bars vertically by the top margin so bars don't start at the
  // element edge — matching the margin:2 behavior in the Designer.
  const topMarginMm = hMm * result.verticalMarginFraction

  // Draw each bar as a vector rectangle
  pdf.setFillColor(0, 0, 0)
  for (const bar of result.bars) {
    pdf.rect(xMm + bar.x, yMm + topMarginMm, bar.width, bar.height, 'F')
  }

  // Draw column heading label BELOW the barcode element when needName is enabled.
  // A white background rectangle is drawn flush with the barcode container's
  // bottom edge, matching its width, so the two look like one continuous block.
  if (needName && label) {
    // White background rectangle for the name — zero gap, same width
    pdf.setFillColor(255, 255, 255)
    pdf.rect(xMm, yMm + hMm, wMm, BARCODE_NAME_BG_HEIGHT_MM, 'F')

    // Center the name text inside the background rectangle
    pdf.setFontSize(BARCODE_LABEL_FONT_SIZE_PT)
    pdf.setTextColor(0, 0, 0)
    const labelY = yMm + hMm + BARCODE_NAME_BG_HEIGHT_MM / 2
    pdf.text(label, xMm + wMm / 2, labelY, { align: 'center', baseline: 'middle' })
  }
}

// ---------------------------------------------------------------------------
// Vector shape renderer
// ---------------------------------------------------------------------------

function renderVectorShape(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdf: any,
  el: CanvasElement,
  xMm: number,
  yMm: number,
  wMm: number,
  hMm: number,
) {
  const shape = (el.props.shape as string) ?? 'rectangle'
  const fill = (el.props.fill as string) ?? '#3b82f6'
  const stroke = (el.props.stroke as string) ?? 'transparent'
  const strokeW = (el.props.strokeWidth as number) ?? 0
  const bR = (el.props.borderRadius as number) ?? 0

  const fillRgb = parseColor(fill)

  if (shape === 'line') {
    pdf.setDrawColor(fillRgb.r, fillRgb.g, fillRgb.b)
    pdf.setLineWidth(0.5)
    pdf.line(xMm, yMm + hMm / 2, xMm + wMm, yMm + hMm / 2)
    return
  }

  pdf.setFillColor(fillRgb.r, fillRgb.g, fillRgb.b)

  if (shape === 'circle') {
    const rx = wMm / 2
    const ry = hMm / 2
    pdf.ellipse(xMm + rx, yMm + ry, rx, ry, 'F')
    if (strokeW > 0 && stroke !== 'transparent') {
      const strokeRgb = parseColor(stroke)
      pdf.setDrawColor(strokeRgb.r, strokeRgb.g, strokeRgb.b)
      pdf.setLineWidth(strokeW * 0.264583) // px to mm approx
      pdf.ellipse(xMm + rx, yMm + ry, rx, ry, 'S')
    }
  } else if (shape === 'rounded-rect' || bR > 0) {
    const rMm = shape === 'rounded-rect' ? 3 : bR * 0.264583
    const clampedR = Math.min(rMm, wMm / 2, hMm / 2)
    pdf.roundedRect(xMm, yMm, wMm, hMm, clampedR, clampedR, 'F')
    if (strokeW > 0 && stroke !== 'transparent') {
      const strokeRgb = parseColor(stroke)
      pdf.setDrawColor(strokeRgb.r, strokeRgb.g, strokeRgb.b)
      pdf.setLineWidth(strokeW * 0.264583)
      pdf.roundedRect(xMm, yMm, wMm, hMm, clampedR, clampedR, 'S')
    }
  } else {
    pdf.rect(xMm, yMm, wMm, hMm, 'F')
    if (strokeW > 0 && stroke !== 'transparent') {
      const strokeRgb = parseColor(stroke)
      pdf.setDrawColor(strokeRgb.r, strokeRgb.g, strokeRgb.b)
      pdf.setLineWidth(strokeW * 0.264583)
      pdf.rect(xMm, yMm, wMm, hMm, 'S')
    }
  }
}

// ---------------------------------------------------------------------------
// PDF path drawing helpers
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function drawEllipsePath(pdf: any, cx: number, cy: number, rx: number, ry: number) {
  // Approximate ellipse with 4 cubic bezier curves
  const k = 0.5522848 // magic number for cubic bezier circle approximation
  const kx = rx * k
  const ky = ry * k

  const pdfScale = pdf.internal.scaleFactor
  const f = (v: number) => v * pdfScale
  const pageHeight = pdf.internal.pageSize.getHeight()
  const yf = (v: number) => (pageHeight - v) * pdfScale

  const write = pdf.internal.write.bind(pdf.internal)
  write(`${f(cx).toFixed(4)} ${yf(cy - ry).toFixed(4)} m`)
  write(`${f(cx + kx).toFixed(4)} ${yf(cy - ry).toFixed(4)} ${f(cx + rx).toFixed(4)} ${yf(cy - ky).toFixed(4)} ${f(cx + rx).toFixed(4)} ${yf(cy).toFixed(4)} c`)
  write(`${f(cx + rx).toFixed(4)} ${yf(cy + ky).toFixed(4)} ${f(cx + kx).toFixed(4)} ${yf(cy + ry).toFixed(4)} ${f(cx).toFixed(4)} ${yf(cy + ry).toFixed(4)} c`)
  write(`${f(cx - kx).toFixed(4)} ${yf(cy + ry).toFixed(4)} ${f(cx - rx).toFixed(4)} ${yf(cy + ky).toFixed(4)} ${f(cx - rx).toFixed(4)} ${yf(cy).toFixed(4)} c`)
  write(`${f(cx - rx).toFixed(4)} ${yf(cy - ky).toFixed(4)} ${f(cx - kx).toFixed(4)} ${yf(cy - ry).toFixed(4)} ${f(cx).toFixed(4)} ${yf(cy - ry).toFixed(4)} c`)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function drawPolygonPath(pdf: any, cx: number, cy: number, rx: number, ry: number, sides: number) {
  const pts = polygonPoints(cx, cy, rx, ry, sides)
  const pdfScale = pdf.internal.scaleFactor
  const f = (v: number) => v * pdfScale
  const pageHeight = pdf.internal.pageSize.getHeight()
  const yf = (v: number) => (pageHeight - v) * pdfScale

  const write = pdf.internal.write.bind(pdf.internal)
  pts.forEach((pt, i) => {
    if (i === 0) {
      write(`${f(pt.x).toFixed(4)} ${yf(pt.y).toFixed(4)} m`)
    } else {
      write(`${f(pt.x).toFixed(4)} ${yf(pt.y).toFixed(4)} l`)
    }
  })
  write('h') // close path
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function drawPolygonLines(pdf: any, pts: { x: number; y: number }[]) {
  if (pts.length < 2) return
  for (let i = 0; i < pts.length; i++) {
    const next = pts[(i + 1) % pts.length]
    pdf.line(pts[i].x, pts[i].y, next.x, next.y)
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function drawRoundRectPath(
  pdf: any,
  x: number,
  y: number,
  w: number,
  h: number,
  tl: number,
  tr: number,
  br: number,
  bl: number,
) {
  tl = Math.min(tl, w / 2, h / 2)
  tr = Math.min(tr, w / 2, h / 2)
  br = Math.min(br, w / 2, h / 2)
  bl = Math.min(bl, w / 2, h / 2)

  const pdfScale = pdf.internal.scaleFactor
  const f = (v: number) => v * pdfScale
  const pageHeight = pdf.internal.pageSize.getHeight()
  const yf = (v: number) => (pageHeight - v) * pdfScale

  const write = pdf.internal.write.bind(pdf.internal)
  const k = 0.5522848

  // Move to start (top-left corner, after radius)
  write(`${f(x + tl).toFixed(4)} ${yf(y).toFixed(4)} m`)
  // Top edge
  write(`${f(x + w - tr).toFixed(4)} ${yf(y).toFixed(4)} l`)
  // Top-right curve
  if (tr > 0) {
    write(`${f(x + w - tr + tr * k).toFixed(4)} ${yf(y).toFixed(4)} ${f(x + w).toFixed(4)} ${yf(y + tr - tr * k).toFixed(4)} ${f(x + w).toFixed(4)} ${yf(y + tr).toFixed(4)} c`)
  }
  // Right edge
  write(`${f(x + w).toFixed(4)} ${yf(y + h - br).toFixed(4)} l`)
  // Bottom-right curve
  if (br > 0) {
    write(`${f(x + w).toFixed(4)} ${yf(y + h - br + br * k).toFixed(4)} ${f(x + w - br + br * k).toFixed(4)} ${yf(y + h).toFixed(4)} ${f(x + w - br).toFixed(4)} ${yf(y + h).toFixed(4)} c`)
  }
  // Bottom edge
  write(`${f(x + bl).toFixed(4)} ${yf(y + h).toFixed(4)} l`)
  // Bottom-left curve
  if (bl > 0) {
    write(`${f(x + bl - bl * k).toFixed(4)} ${yf(y + h).toFixed(4)} ${f(x).toFixed(4)} ${yf(y + h - bl + bl * k).toFixed(4)} ${f(x).toFixed(4)} ${yf(y + h - bl).toFixed(4)} c`)
  }
  // Left edge
  write(`${f(x).toFixed(4)} ${yf(y + tl).toFixed(4)} l`)
  // Top-left curve
  if (tl > 0) {
    write(`${f(x).toFixed(4)} ${yf(y + tl - tl * k).toFixed(4)} ${f(x + tl - tl * k).toFixed(4)} ${yf(y).toFixed(4)} ${f(x + tl).toFixed(4)} ${yf(y).toFixed(4)} c`)
  }
  write('h')
}

// ---------------------------------------------------------------------------
// Crop marks & card borders (reused from existing logic)
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function drawCropMarks(pdf: any, x: number, y: number, w: number, h: number) {
  const CROP_LEN = 3
  const CROP_OFFSET = 1

  pdf.setDrawColor(0, 0, 0)
  pdf.setLineWidth(0.15)

  // Top-left
  pdf.line(x - CROP_OFFSET - CROP_LEN, y, x - CROP_OFFSET, y)
  pdf.line(x, y - CROP_OFFSET - CROP_LEN, x, y - CROP_OFFSET)
  // Top-right
  pdf.line(x + w + CROP_OFFSET, y, x + w + CROP_OFFSET + CROP_LEN, y)
  pdf.line(x + w, y - CROP_OFFSET - CROP_LEN, x + w, y - CROP_OFFSET)
  // Bottom-left
  pdf.line(x - CROP_OFFSET - CROP_LEN, y + h, x - CROP_OFFSET, y + h)
  pdf.line(x, y + h + CROP_OFFSET, x, y + h + CROP_OFFSET + CROP_LEN)
  // Bottom-right
  pdf.line(x + w + CROP_OFFSET, y + h, x + w + CROP_OFFSET + CROP_LEN, y + h)
  pdf.line(x + w, y + h + CROP_OFFSET, x + w, y + h + CROP_OFFSET + CROP_LEN)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function drawCardBorder(pdf: any, x: number, y: number, w: number, h: number) {
  pdf.setDrawColor(200, 200, 200)
  pdf.setLineWidth(0.2)
  pdf.rect(x, y, w, h)
}

// ---------------------------------------------------------------------------
// Duplex back-slot mapping (reused from print-layout)
// ---------------------------------------------------------------------------

function computeBackSlots(
  slots: CardSlot[],
  rows: number,
  cols: number,
  arrangement: string,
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
        const mirroredCol = cols - 1 - col
        return slots[row * cols + mirroredCol]
      }
      case 'mirror-v': {
        const mirroredRow = rows - 1 - row
        return slots[mirroredRow * cols + col]
      }
      case 'rotate-180': {
        const mirroredRow = rows - 1 - row
        const mirroredCol = cols - 1 - col
        return slots[mirroredRow * cols + mirroredCol]
      }
      default:
        return slots[idx]
    }
  })
}

// ---------------------------------------------------------------------------
// Page distribution for vector rendering
// (similar to distributeCards but works with member indices)
// ---------------------------------------------------------------------------

interface VectorPrintPage {
  pageNumber: number
  side: 'front' | 'back'
  cards: { slot: CardSlot; memberIndex: number }[]
}

function distributeCardsForVector(
  memberCount: number,
  layout: PageLayout,
  printMode: string,
  duplexBack: string,
): VectorPrintPage[] {
  const pages: VectorPrintPage[] = []
  const { cardsPerPage, slots } = layout

  if (printMode === 'front-only' || printMode === 'back-only') {
    const side = printMode === 'back-only' ? 'back' : 'front'
    for (let i = 0; i < memberCount; i += cardsPerPage) {
      const count = Math.min(cardsPerPage, memberCount - i)
      const cards: VectorPrintPage['cards'] = []
      for (let j = 0; j < count; j++) {
        cards.push({ slot: slots[j], memberIndex: i + j })
      }
      pages.push({ pageNumber: pages.length + 1, side: side as 'front' | 'back', cards })
    }
  } else if (printMode === 'duplex') {
    const backSlots = computeBackSlots(slots, layout.rows, layout.cols, duplexBack)
    for (let i = 0; i < memberCount; i += cardsPerPage) {
      const count = Math.min(cardsPerPage, memberCount - i)
      const frontCards: VectorPrintPage['cards'] = []
      const backCards: VectorPrintPage['cards'] = []
      for (let j = 0; j < count; j++) {
        frontCards.push({ slot: slots[j], memberIndex: i + j })
        backCards.push({ slot: backSlots[j], memberIndex: i + j })
      }
      pages.push({ pageNumber: pages.length + 1, side: 'front', cards: frontCards })
      pages.push({ pageNumber: pages.length + 1, side: 'back', cards: backCards })
    }
  } else {
    // side-by-side: fronts in top rows, backs directly below in paired rows
    const rowPairs = Math.max(1, Math.floor(layout.rows / 2))
    const studentsPerPage = Math.max(1, layout.cols * rowPairs)
    for (let i = 0; i < memberCount; i += studentsPerPage) {
      const count = Math.min(studentsPerPage, memberCount - i)
      const cards: VectorPrintPage['cards'] = []
      for (let j = 0; j < count; j++) {
        const pairRow = Math.floor(j / layout.cols)
        const col = j % layout.cols
        const slotIndex = pairRow * 2 * layout.cols + col
        cards.push({ slot: slots[slotIndex] ?? slots[0], memberIndex: i + j })
      }
      pages.push({ pageNumber: pages.length + 1, side: 'front', cards })
    }
  }

  return pages
}

// ---------------------------------------------------------------------------
// Watermark — repeating diagonal "CARDForge ©" for portal exports (vector)
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function drawVectorWatermark(
  pdf: any,
  x: number,
  y: number,
  wMm: number,
  hMm: number,
) {
  const text = 'CARDForge \u00A9'
  const angle = -30 // degrees
  const spacingXmm = 32
  const spacingYmm = 13
  const fontSizePt = 9

  pdf.saveGraphicsState()
  pdf.setGState(pdf.GState({ opacity: 0.13 }))
  pdf.setFont('helvetica', 'bold')
  pdf.setFontSize(fontSizePt)
  pdf.setTextColor(136, 136, 136)

  const diag = Math.sqrt(wMm * wMm + hMm * hMm)
  const startX = -diag / 2
  const startY = -diag / 2
  const endX = wMm + diag / 2
  const endY = hMm + diag / 2

  for (let dy = startY; dy < endY; dy += spacingYmm) {
    for (let dx = startX; dx < endX; dx += spacingXmm) {
      pdf.text(text, x + dx, y + dy, { angle })
    }
  }

  pdf.restoreGraphicsState()
}

// ---------------------------------------------------------------------------
// pdf-lib post-processing: embed original PDF backgrounds (Phase 3)
// ---------------------------------------------------------------------------

/**
 * After jsPDF produces the vector PDF, this function uses pdf-lib to compose
 * original PDF backgrounds BEHIND the jsPDF content.
 *
 * For pages WITHOUT PDF backgrounds: copied verbatim from jsPDF output.
 * For pages WITH PDF backgrounds:
 *   1. Create a blank page with the same dimensions
 *   2. Draw the original PDF background page (bottom layer)
 *   3. Overlay the entire jsPDF page on top (all CardForge elements)
 *
 * This guarantees correct layering: PDF background → CardForge elements on top.
 */
async function embedPdfBackgrounds(
  jsPdfBytes: ArrayBuffer,
  backgrounds: PdfBackgroundEntry[],
): Promise<Uint8Array> {
  const { PDFDocument } = await import('pdf-lib')

  const overlayDoc = await PDFDocument.load(jsPdfBytes)
  const finalDoc = await PDFDocument.create()

  // Cache fetched original PDFs by their Drive URL
  const origPdfCache = new Map<string, Awaited<ReturnType<typeof PDFDocument.load>>>()

  // Group backgrounds by page index
  const bgByPage = new Map<number, PdfBackgroundEntry[]>()
  for (const bg of backgrounds) {
    const list = bgByPage.get(bg.pageIndex) ?? []
    list.push(bg)
    bgByPage.set(bg.pageIndex, list)
  }

  const totalPages = overlayDoc.getPageCount()
  const mmToPt = 72 / 25.4

  for (let pi = 0; pi < totalPages; pi++) {
    const pageBgs = bgByPage.get(pi)

    if (!pageBgs || pageBgs.length === 0) {
      // No PDF backgrounds on this page — copy verbatim (preserves /Rotate)
      const [copied] = await finalDoc.copyPages(overlayDoc, [pi])
      finalDoc.addPage(copied)
      continue
    }

    // This page has PDF backgrounds — compose layers
    const overlayPage = overlayDoc.getPage(pi)
    const { width, height } = overlayPage.getSize()
    const finalPage = finalDoc.addPage([width, height])

    // 1. Draw PDF backgrounds (bottom layer)
    for (const bg of pageBgs) {
      try {
        let origDoc = origPdfCache.get(bg.originalSrc)
        if (!origDoc) {
          const res = await fetch(bg.originalSrc)
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const bytes = await res.arrayBuffer()
          origDoc = await PDFDocument.load(bytes, { ignoreEncryption: true })
          origPdfCache.set(bg.originalSrc, origDoc)
        }

        const pageNum = Math.max(0, Math.min(bg.pdfPageNum, origDoc.getPageCount() - 1))
        const [embedded] = await finalDoc.embedPages([origDoc.getPage(pageNum)])

        // Convert mm coordinates (jsPDF top-left origin) to pdf-lib points (bottom-left origin)
        const xPt = bg.xMm * mmToPt
        const yPt = height - bg.yMm * mmToPt - bg.hMm * mmToPt
        const wPt = bg.wMm * mmToPt
        const hPt = bg.hMm * mmToPt

        finalPage.drawPage(embedded, { x: xPt, y: yPt, width: wPt, height: hPt })
      } catch (err) {
        console.warn('[vector-pdf] Failed to embed PDF background, skipping:', err)
        // Fallback: the card just won't have this background layer.
        // The PNG preview was already skipped in renderVectorImage, so the
        // card will appear without a background — acceptable graceful degradation.
      }
    }

    // 2. Overlay jsPDF content on top (all CardForge elements: text, QR, photos, etc.)
    const [overlayEmbed] = await finalDoc.embedPages([overlayPage])
    finalPage.drawPage(overlayEmbed, { x: 0, y: 0, width, height })

    // Preserve page rotation from jsPDF (/Rotate for rotated-90, rotate-page-180, etc.)
    const rotation = overlayPage.getRotation()
    if (rotation.angle !== 0) {
      finalPage.setRotation(rotation)
    }
  }

  return finalDoc.save()
}

// ---------------------------------------------------------------------------
// Sheet-level rendering for batched export (Phase 1)
//
// These functions allow the batch orchestrator to control rendering at the
// physical-sheet level, enabling per-sheet checkpoints and adaptive decisions.
// ---------------------------------------------------------------------------

/**
 * Opaque handle to a jsPDF document being built incrementally.
 * The batch orchestrator creates one per batch, renders sheets into it,
 * and finalises it when the batch is complete.
 */
export interface VectorPDFHandle {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdf: any
  pageCount: number
  isRotated90: boolean
  hasRotatePageEvent: boolean
  /** Track page numbers that are duplex back pages (1-indexed, for putPage event). */
  backPageNumbers: Set<number>
}

/**
 * Create a new jsPDF document configured for the given design and print config.
 * Returns a handle that can be passed to renderSheetToExistingPDF().
 */
export async function createVectorPDF(
  design: Design,
  config: PrintConfig,
  customCardMm?: { w: number; h: number },
): Promise<VectorPDFHandle> {
  const { default: jsPDF } = await import('jspdf')

  const isRotated90 = config.layoutMode === 'rotated-90'
  const pdfOrientation = isRotated90 ? 'landscape' : config.orientation

  // Reset PDF background tracking for this batch — entries accumulate
  // across sheets within the batch, then finalizePDFAsBlob processes them all.
  _pdfBackgrounds = []
  _currentVectorPageIndex = 0

  const pdf = new jsPDF({
    orientation: pdfOrientation === 'landscape' ? 'landscape' : 'portrait',
    unit: 'mm',
    format: getJsPDFFormat(config.paperSize),
  })

  // Register page-level /Rotate for rotated-90 mode
  if (isRotated90) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ; (pdf as any).internal.events.subscribe('putPage', function (this: any) {
      this.internal.write('/Rotate 90')
    })
  }

  // Register page-level /Rotate 180 for single-sided rotatePage180
  let hasRotatePageEvent = false
  if (config.rotatePage180 && (config.printMode === 'front-only' || config.printMode === 'back-only')) {
    const rotateValue = isRotated90 ? 270 : 180
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ; (pdf as any).internal.events.subscribe('putPage', function (this: any) {
      this.internal.write(`/Rotate ${rotateValue}`)
    })
    hasRotatePageEvent = true
  }

  // Track back page numbers for duplex rotate-page-180.
  // The set is populated by renderSheetToExistingPDF as pages are added.
  const backPageNumbers = new Set<number>()

  if (config.duplexBack === 'rotate-page-180') {
    const rotateValue = isRotated90 ? 270 : 180
    let putPageCounter = 0
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ; (pdf as any).internal.events.subscribe('putPage', function (this: any) {
      putPageCounter++
      if (backPageNumbers.has(putPageCounter)) {
        this.internal.write(`/Rotate ${rotateValue}`)
      }
    })
  }

  return { pdf, pageCount: 0, isRotated90, hasRotatePageEvent, backPageNumbers }
}

/**
 * Render one complete physical sheet into an existing PDF handle.
 *
 * A physical sheet is:
 * - Single-sided (front-only/back-only): 1 page with up to cardsPerPage cards
 * - Duplex: 2 pages (front + back) with up to cardsPerPage students
 * - Side-by-side: 1 page with front+back pairs
 *
 * Returns the number of PDF pages added.
 */
export async function renderSheetToExistingPDF(
  handle: VectorPDFHandle,
  design: Design,
  sheetMembers: Member[],
  globalMemberOffset: number,
  config: PrintConfig,
  layout: import('@/lib/print-layout').PageLayout,
  isPortal: boolean,
  _pageOffsetInBatch: number,
): Promise<number> {
  const { pdf, isRotated90 } = handle
  const cardConfig = design.cardConfiguration
  const frontDoc = design.frontDocument
  const backDoc = design.backDocument

  // Build the effective config for rotated-90 (same logic as generateVectorPDF)
  const effectiveConfig: PrintConfig = isRotated90
    ? {
      ...config,
      layoutMode: (config.autoLayout ? 'automatic' : 'custom') as import('@/lib/print-layout').LayoutMode,
      orientation: 'landscape' as const,
      gutterH: config.gutterV,
      gutterV: config.gutterH,
      rows: config.columns,
      columns: config.rows,
      margins: {
        left: config.margins.top,
        right: config.margins.bottom,
        top: config.margins.right,
        bottom: config.margins.left,
      },
      frontAdjustment: {
        offsetX: config.frontAdjustment.offsetY,
        offsetY: -config.frontAdjustment.offsetX,
        rotation: config.frontAdjustment.rotation,
      },
      backAdjustment: {
        offsetX: config.backAdjustment.offsetY,
        offsetY: -config.backAdjustment.offsetX,
        rotation: config.backAdjustment.rotation,
      },
    }
    : config

  const pagesRendered: number[] = []

  // Determine the pages this sheet produces
  const { cardsPerPage, slots } = layout

  if (config.printMode === 'front-only' || config.printMode === 'back-only') {
    // Single page per sheet
    const side = config.printMode === 'back-only' ? 'back' : 'front'
    const cardDoc = side === 'back' ? backDoc : frontDoc

    if (handle.pageCount > 0) pdf.addPage()
    handle.pageCount++
    _currentVectorPageIndex = handle.pageCount - 1

    const adj = side === 'back' ? effectiveConfig.backAdjustment : effectiveConfig.frontAdjustment
    const hasAdj = adj.offsetX !== 0 || adj.offsetY !== 0 || adj.rotation !== 0
    if (hasAdj) {
      pdf.saveGraphicsState()
      if (adj.rotation !== 0) {
        const cx = layout.pageW / 2
        const cy = layout.pageH / 2
        const rad = (adj.rotation * Math.PI) / 180
        const cos = Math.cos(rad)
        const sin = Math.sin(rad)
        pdf.setCurrentTransformationMatrix(
          pdf.Matrix(cos, sin, -sin, cos, cx - cx * cos + cy * sin, cy - cx * sin - cy * cos),
        )
      }
    }

    for (let j = 0; j < sheetMembers.length; j++) {
      const member = sheetMembers[j]
      if (!member) continue
      const slot = slots[j]
      if (!slot) continue

      const drawX = slot.x + adj.offsetX
      const drawY = slot.y + adj.offsetY

      await renderCardVectorAtSlot(pdf, cardDoc, cardConfig, member, drawX, drawY, slot.w, slot.h, false)

      queueClientModeCard(config, drawX, drawY, slot.w, slot.h)
      if (isPortal) drawVectorWatermark(pdf, drawX, drawY, slot.w, slot.h)
      if (config.cardBorders) drawCardBorder(pdf, drawX, drawY, slot.w, slot.h)
      if (config.cropMarks) drawCropMarks(pdf, drawX, drawY, slot.w, slot.h)
    }

    flushClientModeCards(pdf, config)
    if (hasAdj && adj.rotation !== 0) pdf.restoreGraphicsState()
    if (config.paperSize === 'a3plus') drawA3PlusMachineMarks(pdf, layout.pageW, layout.pageH)
    pagesRendered.push(handle.pageCount - 1)

  } else if (config.printMode === 'duplex') {
    // Two pages per sheet: front then back
    const backSlots = computeBackSlots(slots, layout.rows, layout.cols, config.duplexBack)

    // ── Front page ──
    if (handle.pageCount > 0) pdf.addPage()
    handle.pageCount++
    _currentVectorPageIndex = handle.pageCount - 1

    const frontAdj = effectiveConfig.frontAdjustment
    const hasFrontAdj = frontAdj.offsetX !== 0 || frontAdj.offsetY !== 0 || frontAdj.rotation !== 0
    if (hasFrontAdj) {
      pdf.saveGraphicsState()
      if (frontAdj.rotation !== 0) {
        const cx = layout.pageW / 2
        const cy = layout.pageH / 2
        const rad = (frontAdj.rotation * Math.PI) / 180
        const cos = Math.cos(rad)
        const sin = Math.sin(rad)
        pdf.setCurrentTransformationMatrix(
          pdf.Matrix(cos, sin, -sin, cos, cx - cx * cos + cy * sin, cy - cx * sin - cy * cos),
        )
      }
    }

    for (let j = 0; j < sheetMembers.length; j++) {
      const member = sheetMembers[j]
      if (!member) continue
      const slot = slots[j]
      if (!slot) continue

      const drawX = slot.x + frontAdj.offsetX
      const drawY = slot.y + frontAdj.offsetY

      await renderCardVectorAtSlot(pdf, frontDoc, cardConfig, member, drawX, drawY, slot.w, slot.h, false)

      queueClientModeCard(config, drawX, drawY, slot.w, slot.h)
      if (isPortal) drawVectorWatermark(pdf, drawX, drawY, slot.w, slot.h)
      if (config.cardBorders) drawCardBorder(pdf, drawX, drawY, slot.w, slot.h)
      if (config.cropMarks) drawCropMarks(pdf, drawX, drawY, slot.w, slot.h)
    }

    flushClientModeCards(pdf, config)
    if (hasFrontAdj && frontAdj.rotation !== 0) pdf.restoreGraphicsState()
    if (config.paperSize === 'a3plus') drawA3PlusMachineMarks(pdf, layout.pageW, layout.pageH)
    pagesRendered.push(handle.pageCount - 1)

    // ── Back page ──
    pdf.addPage()
    handle.pageCount++
    _currentVectorPageIndex = handle.pageCount - 1

    // Register this page as a back page for rotate-page-180 event handler
    if (config.duplexBack === 'rotate-page-180') {
      handle.backPageNumbers.add(handle.pageCount)
    }

    const backAdj = effectiveConfig.backAdjustment
    const hasBackAdj = backAdj.offsetX !== 0 || backAdj.offsetY !== 0 || backAdj.rotation !== 0
    if (hasBackAdj) {
      pdf.saveGraphicsState()
      if (backAdj.rotation !== 0) {
        const cx = layout.pageW / 2
        const cy = layout.pageH / 2
        const rad = (backAdj.rotation * Math.PI) / 180
        const cos = Math.cos(rad)
        const sin = Math.sin(rad)
        pdf.setCurrentTransformationMatrix(
          pdf.Matrix(cos, sin, -sin, cos, cx - cx * cos + cy * sin, cy - cx * sin - cy * cos),
        )
      }
    }

    for (let j = 0; j < sheetMembers.length; j++) {
      const member = sheetMembers[j]
      if (!member) continue
      const bSlot = backSlots[j]
      if (!bSlot) continue

      const drawX = bSlot.x + backAdj.offsetX
      const drawY = bSlot.y + backAdj.offsetY

      await renderCardVectorAtSlot(pdf, backDoc, cardConfig, member, drawX, drawY, bSlot.w, bSlot.h, false)

      queueClientModeCard(config, drawX, drawY, bSlot.w, bSlot.h)
      if (isPortal) drawVectorWatermark(pdf, drawX, drawY, bSlot.w, bSlot.h)
      if (config.cardBorders) drawCardBorder(pdf, drawX, drawY, bSlot.w, bSlot.h)
      if (config.cropMarks) drawCropMarks(pdf, drawX, drawY, bSlot.w, bSlot.h)
    }

    flushClientModeCards(pdf, config)
    if (hasBackAdj && backAdj.rotation !== 0) pdf.restoreGraphicsState()
    if (config.paperSize === 'a3plus') drawA3PlusMachineMarks(pdf, layout.pageW, layout.pageH)
    pagesRendered.push(handle.pageCount - 1)

  } else {
    // Side-by-side: one page per sheet, front + back pairs
    if (handle.pageCount > 0) pdf.addPage()
    handle.pageCount++
    _currentVectorPageIndex = handle.pageCount - 1

    const adj = effectiveConfig.frontAdjustment
    const hasAdj = adj.offsetX !== 0 || adj.offsetY !== 0 || adj.rotation !== 0
    if (hasAdj) {
      pdf.saveGraphicsState()
      if (adj.rotation !== 0) {
        const cx = layout.pageW / 2
        const cy = layout.pageH / 2
        const rad = (adj.rotation * Math.PI) / 180
        const cos = Math.cos(rad)
        const sin = Math.sin(rad)
        pdf.setCurrentTransformationMatrix(
          pdf.Matrix(cos, sin, -sin, cos, cx - cx * cos + cy * sin, cy - cx * sin - cy * cos),
        )
      }
    }

    for (let j = 0; j < sheetMembers.length; j++) {
      const member = sheetMembers[j]
      if (!member) continue
      const pairRow = Math.floor(j / layout.cols)
      const col = j % layout.cols
      const slotIndex = pairRow * 2 * layout.cols + col
      const slot = slots[slotIndex] ?? slots[0]
      if (!slot) continue

      const drawX = slot.x + adj.offsetX
      const drawY = slot.y + adj.offsetY

      // Front card
      await renderCardVectorAtSlot(pdf, frontDoc, cardConfig, member, drawX, drawY, slot.w, slot.h, false)
      queueClientModeCard(config, drawX, drawY, slot.w, slot.h)
      if (isPortal) drawVectorWatermark(pdf, drawX, drawY, slot.w, slot.h)
      if (config.cardBorders) drawCardBorder(pdf, drawX, drawY, slot.w, slot.h)
      if (config.cropMarks) drawCropMarks(pdf, drawX, drawY, slot.w, slot.h)

      // Back card (side-by-side — below front, proof-sheet layout)
      const backAdj = effectiveConfig.backAdjustment
      const backX = slot.x + backAdj.offsetX
      const backY = slot.y + slot.h + config.gutterV + backAdj.offsetY

      if (backY + slot.h <= layout.pageH - config.margins.bottom) {
        await renderCardVectorAtSlot(pdf, backDoc, cardConfig, member, backX, backY, slot.w, slot.h, false)
        queueClientModeCard(config, backX, backY, slot.w, slot.h)
        if (isPortal) drawVectorWatermark(pdf, backX, backY, slot.w, slot.h)
        if (config.cardBorders) drawCardBorder(pdf, backX, backY, slot.w, slot.h)
        if (config.cropMarks) drawCropMarks(pdf, backX, backY, slot.w, slot.h)
      }
    }

    flushClientModeCards(pdf, config)
    if (hasAdj && adj.rotation !== 0) pdf.restoreGraphicsState()
    if (config.paperSize === 'a3plus') drawA3PlusMachineMarks(pdf, layout.pageW, layout.pageH)
    pagesRendered.push(handle.pageCount - 1)
  }

  // Yield to main thread after each sheet
  await new Promise((r) => setTimeout(r, 0))

  return pagesRendered.length
}

/**
 * Finalise a batch PDF and return it as a Blob.
 *
 * If PDF backgrounds were recorded during rendering, post-processes
 * the output with pdf-lib to embed them (Phase 3 compatibility).
 */
export async function finalizePDFAsBlob(handle: VectorPDFHandle): Promise<Blob> {
  const { pdf } = handle

  // Phase 3: If any PDF backgrounds were recorded, post-process with pdf-lib
  if (_pdfBackgrounds.length > 0) {
    try {
      const jsPdfBytes = pdf.output('arraybuffer') as ArrayBuffer
      const finalBytes = await embedPdfBackgrounds(jsPdfBytes, _pdfBackgrounds)
      _pdfBackgrounds = []
      return new Blob([finalBytes], { type: 'application/pdf' })
    } catch (err) {
      console.warn('[vector-pdf] PDF background embedding failed, returning jsPDF output:', err)
      _pdfBackgrounds = []
      return pdf.output('blob')
    }
  }

  _pdfBackgrounds = []
  return pdf.output('blob')
}

// ---------------------------------------------------------------------------
// Main vector PDF export function
// ---------------------------------------------------------------------------

export interface VectorPDFInput {
  design: Design
  members: Member[]
  config: PrintConfig
  /** Existing RenderedCard[] — only used as fallback reference, NOT for vector rendering */
  renderedCards?: RenderedCard[]
  onProgress?: (current: number, total: number, status: string) => void
  /** When true, overlay a repeating copyright watermark on every card */
  isPortal?: boolean
}

export async function generateVectorPDF(input: VectorPDFInput): Promise<Blob> {
  const { design, members, config, onProgress, isPortal } = input
  const { default: jsPDF } = await import('jspdf')

  // Reset Phase 3 tracking state
  _pdfBackgrounds = []
  _currentVectorPageIndex = 0

  const cardConfig = design.cardConfiguration
  const frontDoc = design.frontDocument
  const backDoc = design.backDocument

  const customCardMm =
    cardConfig.cardWidthMm && cardConfig.cardHeightMm
      ? { w: cardConfig.cardWidthMm, h: cardConfig.cardHeightMm }
      : undefined

  // ── Rotated-90 architecture ───────────────────────────────────────────
  // For "Rotate Cards 90°" mode, we use the proven landscape vector
  // pipeline and then rotate the finished PDF pages at the page level.
  //
  // 1. Create a landscape config clone (no card-dim swapping, no rotation)
  // 2. calculateLayout() produces normal landscape slots
  // 3. Render every element using the normal (non-rotated) vector pipeline
  // 4. Apply PDF /Rotate 90 to each page via the jsPDF putPage event
  //
  // This means renderCardVectorAtSlot always receives isRotated90=false,
  // so the element rendering is identical to working normal Landscape PDF.
  // ──────────────────────────────────────────────────────────────────────

  const isRotated90 = config.layoutMode === 'rotated-90'

  // For rotated-90: convert to an equivalent landscape config so
  // calculateLayout produces normal landscape slots (no card-dim swap,
  // no rotateCards flag).  Preserve the user's actual layout choice:
  //   autoLayout=true  → layoutMode 'automatic' (landscape auto-fit)
  //   autoLayout=false → layoutMode 'custom'    (user's rows/cols on landscape)
  //
  // Because the finished landscape pages receive a page-level /Rotate 90
  // (90° clockwise display rotation), all spatial settings must be
  // pre-transformed so they map to the correct visual axes after rotation:
  //
  //   Landscape axis        After /Rotate 90 appears as
  //   ──────────────────    ────────────────────────────
  //   horizontal (width)  → vertical
  //   vertical   (height) → horizontal
  //   left edge           → top edge
  //   right edge          → bottom edge
  //   top edge            → right edge
  //   bottom edge         → left edge
  //
  // Adjustment rotation is NOT compensated because /Rotate 90 rotates
  // both content and page edges equally, preserving their relative angle.
  const effectiveConfig: PrintConfig = isRotated90
    ? {
      ...config,
      layoutMode: (config.autoLayout ? 'automatic' : 'custom') as LayoutMode,
      orientation: 'landscape' as const,
      // Swap gaps: user's H gap → landscape V (appears visual H after /Rotate)
      gutterH: config.gutterV,
      gutterV: config.gutterH,
      // Swap rows/cols: user's columns → landscape rows (appears visual cols after /Rotate)
      rows: config.columns,
      columns: config.rows,
      // Rotate margins: landscape-left → visual-top after /Rotate 90
      margins: {
        left: config.margins.top,
        right: config.margins.bottom,
        top: config.margins.right,
        bottom: config.margins.left,
      },
      // Rotate offsets: landscape +X → visual +Y, landscape +Y → visual −X
      frontAdjustment: {
        offsetX: config.frontAdjustment.offsetY,
        offsetY: -config.frontAdjustment.offsetX,
        rotation: config.frontAdjustment.rotation,
      },
      backAdjustment: {
        offsetX: config.backAdjustment.offsetY,
        offsetY: -config.backAdjustment.offsetX,
        rotation: config.backAdjustment.rotation,
      },
    }
    : config

  const layout = calculateLayout(effectiveConfig, cardConfig.orientation, customCardMm)
  const pages = distributeCardsForVector(
    members.length,
    layout,
    config.printMode,
    config.duplexBack,
  )

  // PDF orientation: landscape for rendering (rotated-90), then /Rotate
  // will make it appear portrait. For normal modes, use config orientation.
  const pdfOrientation = isRotated90 ? 'landscape' : config.orientation

  const pdf = new jsPDF({
    orientation: pdfOrientation === 'landscape' ? 'landscape' : 'portrait',
    unit: 'mm',
    format: getJsPDFFormat(config.paperSize),
  })

  // ── Register page-level /Rotate for rotated-90 mode ───────────────────
  // The jsPDF putPage event fires while writing each page's dictionary.
  // We inject "/Rotate 90" so the PDF viewer displays the landscape
  // content rotated 90° clockwise, producing a portrait-appearing page
  // with each card rotated.
  // Using per-instance events.subscribe (not global API.events.push)
  // so this only affects this specific PDF document.
  if (isRotated90) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ; (pdf as any).internal.events.subscribe('putPage', function (this: any) {
      this.internal.write('/Rotate 90')
    })
  }

  // ── Page-level /Rotate 180 for 'rotate-page-180' back arrangement ──────
  // Same proven mechanism as rotated-90: inject /Rotate into the page
  // dictionary.  Only back pages receive the rotation.
  // NOTE: if rotated-90 is also active, back pages already get /Rotate 90
  // from the handler above.  Adding /Rotate 180 here means the PDF page
  // dictionary will contain both; the last one wins in most PDF viewers,
  // so we use a combined value (270 = 90 + 180) when both are active.
  if (config.duplexBack === 'rotate-page-180') {
    const backPageNumbers = new Set<number>()
    pages.forEach((p, i) => { if (p.side === 'back') backPageNumbers.add(i + 1) }) // 1-indexed

    let putPageCounter180 = 0
    const rotateValue = isRotated90 ? 270 : 180
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ; (pdf as any).internal.events.subscribe('putPage', function (this: any) {
        putPageCounter180++
        if (backPageNumbers.has(putPageCounter180)) {
          this.internal.write(`/Rotate ${rotateValue}`)
        }
      })
  }

  // ── Page-level /Rotate 180 for single-sided rotatePage180 ──────────────
  // Same mechanism, applied to ALL pages when front-only or back-only.
  // NOTE: if rotated-90 is also active, every page already gets /Rotate 90
  // from the handler above.  The last /Rotate wins in the PDF dictionary,
  // so we use the combined value (270 = 90 + 180) to avoid overriding it.
  if (config.rotatePage180 && (config.printMode === 'front-only' || config.printMode === 'back-only')) {
    const rotateValue = isRotated90 ? 270 : 180
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ; (pdf as any).internal.events.subscribe('putPage', function (this: any) {
        this.internal.write(`/Rotate ${rotateValue}`)
      })
  }

  const totalPages = pages.length

  for (let pi = 0; pi < pages.length; pi++) {
    const page = pages[pi]
    onProgress?.(pi + 1, totalPages, `Rendering vector page ${pi + 1} of ${totalPages}…`)

    if (pi > 0) pdf.addPage()

    // Track current page index for Phase 3 PDF background recording
    _currentVectorPageIndex = pi

    // Apply side adjustment (offset + rotation)
    const adj = page.side === 'back' ? config.backAdjustment : config.frontAdjustment
    const hasAdj = adj.offsetX !== 0 || adj.offsetY !== 0 || adj.rotation !== 0

    if (hasAdj) {
      ; (pdf as any).saveGraphicsState()
      if (adj.rotation !== 0) {
        const cx = layout.pageW / 2
        const cy = layout.pageH / 2
        const rad = (adj.rotation * Math.PI) / 180
        const cos = Math.cos(rad)
        const sin = Math.sin(rad)
          ; (pdf as any).setCurrentTransformationMatrix(
            (pdf as any).Matrix(cos, sin, -sin, cos, cx - cx * cos + cy * sin, cy - cx * sin - cy * cos),
          )
      }
    }

    // Draw each card on this page — always non-rotated (isRotated90=false)
    // because page-level /Rotate handles the 90° rotation.
    for (const { slot, memberIndex } of page.cards) {
      const member = members[memberIndex]
      if (!member) continue

      const drawX = slot.x + adj.offsetX
      const drawY = slot.y + adj.offsetY

      const cardDoc = page.side === 'back' ? backDoc : frontDoc

      // Render card content as vector elements (normal, non-rotated)
      await renderCardVectorAtSlot(
        pdf as any,
        cardDoc,
        cardConfig,
        member,
        drawX,
        drawY,
        slot.w,
        slot.h,
        false, // never per-card rotation — page-level /Rotate handles it
      )

      queueClientModeCard(config, drawX, drawY, slot.w, slot.h)

      // Portal watermark overlay
      if (isPortal) {
        drawVectorWatermark(pdf as any, drawX, drawY, slot.w, slot.h)
      }

      // Card borders
      if (config.cardBorders) {
        drawCardBorder(pdf as any, drawX, drawY, slot.w, slot.h)
      }

      // Crop marks
      if (config.cropMarks) {
        drawCropMarks(pdf as any, drawX, drawY, slot.w, slot.h)
      }
    }

    // Side-by-side mode: draw back cards below fronts (proof-sheet layout)
    if (config.printMode === 'side-by-side') {
      for (const { slot, memberIndex } of page.cards) {
        const member = members[memberIndex]
        if (!member) continue

        const backAdj = config.backAdjustment
        const backX = slot.x + backAdj.offsetX
        const backY = slot.y + slot.h + config.gutterV + backAdj.offsetY

        if (backY + slot.h <= layout.pageH - config.margins.bottom) {
          await renderCardVectorAtSlot(
            pdf as any,
            backDoc,
            cardConfig,
            member,
            backX,
            backY,
            slot.w,
            slot.h,
            false, // never per-card rotation
          )

          queueClientModeCard(config, backX, backY, slot.w, slot.h)

          // Portal watermark overlay (back side-by-side)
          if (isPortal) {
            drawVectorWatermark(pdf as any, backX, backY, slot.w, slot.h)
          }

          if (config.cardBorders) {
            drawCardBorder(pdf as any, backX, backY, slot.w, slot.h)
          }
          if (config.cropMarks) {
            drawCropMarks(pdf as any, backX, backY, slot.w, slot.h)
          }
        }
      }
    }

    // Client Mode overlay (inside any adjustment transform)
    flushClientModeCards(pdf, config)

    // Restore graphics state
    if (hasAdj && adj.rotation !== 0) {
      ; (pdf as any).restoreGraphicsState()
    }

    // A3+ machine registration marks (A3+ only)
    if (config.paperSize === 'a3plus') drawA3PlusMachineMarks(pdf, layout.pageW, layout.pageH)

    // Yield to main thread
    await new Promise((r) => setTimeout(r, 0))
  }

  onProgress?.(totalPages, totalPages, 'Finalizing vector PDF…')

  // Phase 3: If any PDF backgrounds were recorded, post-process with pdf-lib
  if (_pdfBackgrounds.length > 0) {
    onProgress?.(totalPages, totalPages, 'Embedding PDF backgrounds…')
    try {
      const jsPdfBytes = pdf.output('arraybuffer') as ArrayBuffer
      const finalBytes = await embedPdfBackgrounds(jsPdfBytes, _pdfBackgrounds)
      _pdfBackgrounds = []
      return new Blob([finalBytes], { type: 'application/pdf' })
    } catch (err) {
      console.warn('[vector-pdf] PDF background embedding failed, returning jsPDF output:', err)
      _pdfBackgrounds = []
      // Graceful fallback: return jsPDF output without PDF backgrounds
      return pdf.output('blob')
    }
  }

  _pdfBackgrounds = []
  return pdf.output('blob')
}

