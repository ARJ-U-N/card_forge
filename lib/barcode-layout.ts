/**
 * Shared barcode layout constants and calculations.
 *
 * Used by all barcode rendering paths (Designer, card-renderer, vector-pdf)
 * to guarantee identical barcode container dimensions, margins, and label
 * positioning regardless of which renderer is active.
 */

// ---------------------------------------------------------------------------
// JsBarcode rendering parameters — must be identical everywhere
// ---------------------------------------------------------------------------

/** JsBarcode `margin` parameter in pixels (applied on all four sides) */
export const BARCODE_MARGIN_PX = 2

/** JsBarcode `width` multiplier for bar widths */
export const BARCODE_BAR_WIDTH = 1.5

// ---------------------------------------------------------------------------
// Bar height calculation
// ---------------------------------------------------------------------------

/**
 * Pixels deducted from the element height to compute the JsBarcode `height`
 * parameter. This reserves space so the barcode's internal margins don't get
 * squished when the barcode image is drawn into the element's bounding box.
 */
const BAR_DEDUCT_PX = 16

/** Minimum JsBarcode bar height in pixels */
const MIN_BAR_HEIGHT_PX = 20

/**
 * Compute the JsBarcode `height` parameter for a given element height in
 * CSS/canvas pixels. This is the bar-only height; JsBarcode adds its own
 * `margin` on top/bottom.
 *
 * All rendering paths MUST use this function so the barcode's proportions
 * (bar height vs. margin) are identical across Designer, raster PDF, and
 * vector PDF.
 */
export function barcodeBarHeight(elementHeightPx: number): number {
  return Math.max(MIN_BAR_HEIGHT_PX, elementHeightPx - BAR_DEDUCT_PX)
}

// ---------------------------------------------------------------------------
// Need Name label positioning
// ---------------------------------------------------------------------------

/** Label font size in PDF points (used by vector-pdf-renderer) */
export const BARCODE_LABEL_FONT_SIZE_PT = 7

/** Label font size in CSS pixels (used by card-renderer canvas) */
export const BARCODE_LABEL_FONT_SIZE_PX = 10

/**
 * Height of the white background rectangle behind the barcode name label, in mm.
 * Sized to fit the BARCODE_LABEL_FONT_SIZE_PT text with vertical padding.
 * 7pt ≈ 2.47mm + ~1mm padding = 3.5mm total.
 */
export const BARCODE_NAME_BG_HEIGHT_MM = 3.5

// ---------------------------------------------------------------------------
// Coordinate conversion
// ---------------------------------------------------------------------------

/** Pixels per mm — CR-80 reference: 324 px / 85.6 mm ≈ 3.785 */
export const PX_PER_MM = 324 / 85.6

// ---------------------------------------------------------------------------
// Shared barcode geometry (Designer, raster card renderer, vector PDF)
//
// Professional barcode practice: encode once into modules, then derive the
// module width (X-dimension) from the physical space available, reserving a
// proper quiet zone on the left and right. The element's stored size and
// position are never changed — the barcode is laid out INSIDE that box.
// ---------------------------------------------------------------------------

/** Minimum quiet zone reserved on each side, in modules (ISO/IEC 15417 Code 128 = 10X) */
export const BARCODE_QUIET_ZONE_MODULES = 10

/** Commonly recommended minimum X-dimension for reliable scanning (7.5 mil) */
export const BARCODE_MIN_X_MM = 0.19

/**
 * Preferred upper bound for the X-dimension (~10 mil = 0.254 mm, matching
 * professional ID-card software). When an element box is wider than needed for
 * n modules + 20X at 0.254 mm, the extra space becomes clean left/right quiet
 * zone rather than over-inflating individual bars.
 */
export const BARCODE_MAX_X_MM = 0.254

/**
 * Encode text into the barcode's module string ('1' = dark module,
 * '0' = light module) using JsBarcode's ObjectRenderer. The encoding is the
 * standard JsBarcode encoding for the chosen format — data is not altered.
 * Returns null when the value is invalid for the format.
 */
export async function encodeBarcodeModules(text: string, format: string): Promise<string | null> {
  try {
    const JsBarcode = await import('jsbarcode')
    const holder: { encodings?: Array<{ data?: string }> } = {}
    JsBarcode.default(holder, text || '0000', {
      format,
      displayValue: false,
      margin: 0,
    })
    const modules = (holder.encodings ?? []).map((e) => e.data ?? '').join('')
    return modules || null
  } catch {
    return null
  }
}

export interface BarcodeGeometry {
  /** Bars in mm, relative to the element's top-left corner */
  bars: { x: number; width: number }[]
  /** Top of the bars (mm from element top) */
  barTop: number
  /** Bar height (mm) */
  barHeight: number
  /** Module width / X-dimension (mm) */
  xDim: number
  /** Quiet zone used on each side, in modules */
  quietZoneModules: number
  /** True when the box is too narrow to reach BARCODE_MIN_X_MM */
  tooDense: boolean
}

/**
 * Lay out an encoded barcode inside an element box (all values in mm).
 *
 * Horizontal:
 *   1. Reserve at least BARCODE_QUIET_ZONE_MODULES (10X) on both left and right
 *      sides inside boxWMm BEFORE calculating bar width:
 *        maxX = boxWMm / (n + 2 * BARCODE_QUIET_ZONE_MODULES)
 *      Quiet zones are NEVER reduced below 10X.
 *   2. Cap X at BARCODE_MAX_X_MM (~0.254 mm / 10 mil) so wide boxes or short
 *      values produce clean extra quiet-zone margin rather than oversized bars;
 *      centre the symbol within boxWMm.
 *   3. Flag tooDense = true whenever maxX < BARCODE_MIN_X_MM (0.19 mm) so the
 *      Designer warns the user instead of silently sacrificing quiet zones.
 *
 * Vertical: unchanged — bars keep JsBarcode's margin proportion
 * (BARCODE_MARGIN_PX top/bottom, barcodeBarHeight bars).
 */
export function computeBarcodeGeometry(modules: string, boxWMm: number, boxHMm: number): BarcodeGeometry {
  const n = modules.length
  const maxX = boxWMm / (n + 2 * BARCODE_QUIET_ZONE_MODULES)
  const x = Math.min(maxX, BARCODE_MAX_X_MM)
  const symbolW = n * x
  const startX = (boxWMm - symbolW) / 2
  const leftQzMm = startX
  const rightQzMm = boxWMm - (startX + symbolW)

  const bars: { x: number; width: number }[] = []
  let run = 0
  for (let i = 0; i <= n; i++) {
    if (i < n && modules[i] === '1') {
      run++
    } else if (run > 0) {
      bars.push({ x: startX + (i - run) * x, width: run * x })
      run = 0
    }
  }

  const hPx = boxHMm * PX_PER_MM
  const barHPx = barcodeBarHeight(hPx)
  const totalPx = barHPx + 2 * BARCODE_MARGIN_PX
  const barTop = boxHMm * (BARCODE_MARGIN_PX / totalPx)
  const barHeight = boxHMm * (barHPx / totalPx)

  return {
    bars,
    barTop,
    barHeight,
    xDim: x,
    quietZoneModules: Math.min(leftQzMm, rightQzMm) / x,
    tooDense: maxX < BARCODE_MIN_X_MM,
  }
}
