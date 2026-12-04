/**
 * Card renderer — takes a Design + Member and produces front/back card images
 * as data URLs by painting onto an off-screen canvas. This is the same
 * representation used by the Designer's visual canvas so output matches.
 */
import type {
  CanvasElement,
  CardConfiguration,
  CardDocument,
  Member,
} from '@/lib/models/types'
import {
  BARCODE_NAME_BG_HEIGHT_MM,
  BARCODE_LABEL_FONT_SIZE_PX,
  encodeBarcodeModules,
  computeBarcodeGeometry,
} from '@/lib/barcode-layout'

// ---------------------------------------------------------------------------
// Custom font registry — loaded on-demand and cached for the session
// ---------------------------------------------------------------------------

const _loadedFonts = new Set<string>()

async function ensureCustomFont(el: CanvasElement): Promise<void> {
  const fontFamily = (el.props.fontFamily as string) ?? ''
  const fontData = (el.props.customFontData as string) ?? ''
  if (!fontData || !fontFamily) return
  if (_loadedFonts.has(fontFamily)) return

  try {
    const font = new FontFace(fontFamily, `url(${fontData})`)
    const loaded = await font.load()
      ; (document.fonts as FontFaceSet).add(loaded)
    _loadedFonts.add(fontFamily)
  } catch {
    // Font load failed — fall back to sans-serif
  }
}

/**
 * Family string for ctx.font. Imported custom font names (e.g. "Custom-Poppins 700")
 * must be quoted — an unquoted name with numeric/special tokens makes the whole
 * ctx.font value invalid and the canvas silently keeps its default font.
 */
function canvasFontFamily(el: CanvasElement): string {
  const family = (el.props.fontFamily as string) ?? 'Inter, sans-serif'
  if (!el.props.customFontData) return family
  return `"${family.replace(/"/g, '')}", sans-serif`
}

// ---------------------------------------------------------------------------
// Polygon path helper — generates regular N-sided polygon path on canvas
// ---------------------------------------------------------------------------

function polygonPath(
  ctx: CanvasRenderingContext2D,
  cx: number, cy: number, rx: number, ry: number, sides: number,
) {
  ctx.beginPath()
  const angleOffset = -Math.PI / 2 // start at top
  for (let i = 0; i < sides; i++) {
    const angle = angleOffset + (2 * Math.PI * i) / sides
    const px = cx + rx * Math.cos(angle)
    const py = cy + ry * Math.sin(angle)
    if (i === 0) ctx.moveTo(px, py)
    else ctx.lineTo(px, py)
  }
  ctx.closePath()
}

/** Map shape name to number of polygon sides, or null for non-polygon shapes */
function shapeSides(shape: string): number | null {
  const map: Record<string, number> = {
    pentagon: 5, hexagon: 6, heptagon: 7, octagon: 8,
    nonagon: 9, decagon: 10,
  }
  return map[shape] ?? null
}

// CR-80 defaults (pixels): 324 × 204
const DEFAULT_CARD_W = 324
const DEFAULT_CARD_H = 204

// Consistent pixels-per-mm scale factor (based on CR-80: 324px / 85.6mm)
const PX_PER_MM = DEFAULT_CARD_W / 85.6

/** Derive canvas pixel dimensions from card config (mm → px) */
function cardPixelSize(config: CardConfiguration): { w: number; h: number } {
  const wmm = config.cardWidthMm ?? 85.6
  const hmm = config.cardHeightMm ?? 54
  return {
    w: Math.round(wmm * PX_PER_MM),
    h: Math.round(hmm * PX_PER_MM),
  }
}
export function resolveDynamicText(member: Member, fieldName: string): string {
  // Prefer customFields (parent form stores all values here).
  // Fall back to built-in Member fields for normal member rendering.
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
    default:
      return member.customFields?.[fieldName] ?? `{${fieldName}}`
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

async function loadImage(src: string): Promise<HTMLImageElement | null> {
  if (!src) return null
  return new Promise((resolve) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => resolve(null)
    img.src = src
  })
}

async function generateQRDataUrl(text: string, size: number, extraBorder = false): Promise<string> {
  try {
    const QRCode = await import('qrcode')
    // margin 0 = no library quiet zone; margin 2 adds ~2 module quiet zone for extra border
    return await QRCode.toDataURL(text || 'N/A', { width: size, margin: extraBorder ? 2 : 0 })
  } catch {
    return ''
  }
}

function parseBackground(bg: string): string | CanvasGradient {
  // Simple: just return the color/gradient string for ctx.fillStyle
  return bg || '#ffffff'
}

async function renderSide(
  cardDoc: CardDocument,
  config: CardConfiguration,
  member: Member,
  isPortal = false,
): Promise<HTMLCanvasElement> {
  const { w: baseW, h: baseH } = cardPixelSize(config)
  const isVertical = config.orientation === 'vertical'
  const w = isVertical ? baseH : baseW
  const h = isVertical ? baseW : baseH

  const canvas = document.createElement('canvas')
  canvas.width = w * 2 // 2x for quality
  canvas.height = h * 2
  const ctx = canvas.getContext('2d')!
  ctx.scale(2, 2)

  // Background
  const bg = cardDoc.background || config.frontBackground || '#ffffff'
  if (bg.startsWith('linear-gradient')) {
    // Parse simple linear gradient
    const match = bg.match(/linear-gradient\((\d+)deg,\s*([^,]+),\s*([^)]+)\)/)
    if (match) {
      const angle = parseInt(match[1]) * (Math.PI / 180)
      const x1 = w / 2 + Math.cos(angle + Math.PI) * w / 2
      const y1 = h / 2 + Math.sin(angle + Math.PI) * h / 2
      const x2 = w / 2 + Math.cos(angle) * w / 2
      const y2 = h / 2 + Math.sin(angle) * h / 2
      const grad = ctx.createLinearGradient(x1, y1, x2, y2)
      // Parse color stops
      const stops = bg.match(/#[0-9a-fA-F]{3,8}|rgb[a]?\([^)]+\)/g)
      if (stops) {
        stops.forEach((s, i) => grad.addColorStop(i / Math.max(1, stops.length - 1), s.trim()))
      }
      ctx.fillStyle = grad
    } else {
      ctx.fillStyle = '#ffffff'
    }
  } else {
    ctx.fillStyle = bg
  }
  ctx.fillRect(0, 0, w, h)

  // Sort by z-index
  const sorted = [...cardDoc.elements].sort((a, b) => a.zIndex - b.zIndex)

  for (const el of sorted) {
    if (!el.visible) continue
    const opacity = (el.props.opacity as number) ?? 1
    ctx.globalAlpha = opacity
    ctx.save()

    if (el.rotation) {
      ctx.translate(el.x + el.width / 2, el.y + el.height / 2)
      ctx.rotate((el.rotation * Math.PI) / 180)
      ctx.translate(-(el.x + el.width / 2), -(el.y + el.height / 2))
    }

    switch (el.type) {
      case 'text': {
        await ensureCustomFont(el)
        const text = (el.props.text as string) ?? ''
        const fontSize = (el.props.fontSize as number) ?? 14
        const fontWeight = (el.props.fontWeight as string) ?? 'normal'
        const fontStyle = (el.props.fontStyle as string) ?? 'normal'
        const fontFamily = (el.props.fontFamily as string) ?? 'Inter, sans-serif'
        const color = (el.props.color as string) ?? '#000'
        const textAlign = (el.props.textAlign as CanvasTextAlign) ?? 'left'

        ctx.font = `${fontStyle} ${fontWeight} ${fontSize}px ${canvasFontFamily(el)}`
        ctx.fillStyle = color
        ctx.textAlign = textAlign
        ctx.textBaseline = 'top'

        const lines = text.split('\n')
        const lineH = fontSize * 1.3
        let textX = el.x
        if (textAlign === 'center') textX = el.x + el.width / 2
        else if (textAlign === 'right') textX = el.x + el.width

        lines.forEach((line, i) => {
          ctx.fillText(line, textX, el.y + i * lineH, el.width)
        })
        break
      }

      case 'field': {
        await ensureCustomFont(el)
        const fieldName = (el.props.fieldName as string) ?? ''
        const label = (el.props.label as string) ?? ''
        const resolvedText = label + resolveDynamicText(member, fieldName)
        const fontSize = (el.props.fontSize as number) ?? 14
        const fontWeight = (el.props.fontWeight as string) ?? 'normal'
        const fontStyle = (el.props.fontStyle as string) ?? 'normal'
        const fontFamily = (el.props.fontFamily as string) ?? 'Inter, sans-serif'
        const color = (el.props.color as string) ?? '#000'
        const textAlign = (el.props.textAlign as CanvasTextAlign) ?? 'left'

        ctx.font = `${fontStyle} ${fontWeight} ${fontSize}px ${canvasFontFamily(el)}`
        ctx.fillStyle = color
        ctx.textAlign = textAlign
        ctx.textBaseline = 'top'

        let textX = el.x
        if (textAlign === 'center') textX = el.x + el.width / 2
        else if (textAlign === 'right') textX = el.x + el.width

        // Word-wrap: split into lines that fit el.width, matching the
        // Designer's CSS white-space:pre-wrap + overflow-wrap:anywhere.
        const lineH = fontSize * 1.3
        const wrapLines: string[] = []
        const spaceW = ctx.measureText(' ').width
        const words = resolvedText.split(/\s+/)
        let curLine = ''
        let curW = 0
        for (const word of words) {
          const wordW = ctx.measureText(word).width
          const gap = curLine ? spaceW : 0
          if (curLine && curW + gap + wordW > el.width) {
            wrapLines.push(curLine)
            curLine = ''
            curW = 0
          }
          if (curLine) { curLine += ' '; curW += spaceW }
          // If word fits, add it
          if (wordW <= el.width - curW) {
            curLine += word
            curW += wordW
          } else {
            // Word wider than el.width — break char by char
            for (const ch of word) {
              const chW = ctx.measureText(ch).width
              if (curW + chW > el.width && curW > 0) {
                wrapLines.push(curLine)
                curLine = ch
                curW = chW
              } else {
                curLine += ch
                curW += chW
              }
            }
          }
        }
        if (curLine) wrapLines.push(curLine)

        wrapLines.forEach((line, i) => {
          ctx.fillText(line, textX, el.y + i * lineH)
        })
        break
      }

      case 'image': {
        const borderSize = (el.props.borderSize as number) ?? 0
        const borderColor = (el.props.borderColor as string) ?? '#000'

        // Independent corner radii — backward compatible with single borderRadius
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

        let imgSrc = ''
        // Barcode modules (drawn directly as rectangles below — no intermediate
        // image, no double resampling, same geometry as Designer / Vector PDF)
        let barcodeModules: string | null = null

        if (el.props.qrCode) {
          const fieldName = (el.props.fieldName as string) ?? 'employeeId'
          const qrText = resolveDynamicText(member, fieldName)
          const qrExtraBorder = !!el.props.qrExtraWhiteBorder
          imgSrc = await generateQRDataUrl(qrText, Math.min(el.width, el.height) * 2, qrExtraBorder)
        } else if (el.props.barcode) {
          const fieldName = (el.props.fieldName as string) ?? 'employeeId'
          const bcText = resolveDynamicText(member, fieldName)
          const format = (el.props.barcodeFormat as string) ?? 'CODE128'
          barcodeModules = await encodeBarcodeModules(bcText, format)
        } else if (el.props.dynamic) {
          const fieldName = (el.props.fieldName as string) ?? 'profileImage'
          imgSrc = resolveDynamicImageSrc(member, fieldName)
        } else {
          imgSrc = (el.props.src as string) ?? ''
        }

        // Helper: build clip path based on shape
        const applyClip = () => {
          if (isCircle || isOval) {
            ctx.beginPath()
            ctx.ellipse(
              el.x + el.width / 2, el.y + el.height / 2,
              el.width / 2, el.height / 2,
              0, 0, Math.PI * 2,
            )
            ctx.closePath()
          } else if (isPolygon) {
            polygonPath(ctx, el.x + el.width / 2, el.y + el.height / 2, el.width / 2, el.height / 2, sides)
          } else if (hasRadius) {
            roundRectIndep(ctx, el.x, el.y, el.width, el.height, rTL, rTR, rBR, rBL)
          }
        }

        // Draw border following the shape
        if (borderSize > 0) {
          ctx.strokeStyle = borderColor
          ctx.lineWidth = borderSize
          if (isCircle || isOval) {
            ctx.beginPath()
            ctx.ellipse(
              el.x + el.width / 2, el.y + el.height / 2,
              el.width / 2, el.height / 2,
              0, 0, Math.PI * 2,
            )
            ctx.stroke()
          } else if (isPolygon) {
            polygonPath(ctx, el.x + el.width / 2, el.y + el.height / 2, el.width / 2, el.height / 2, sides)
            ctx.stroke()
          } else if (hasRadius) {
            roundRectIndep(ctx, el.x, el.y, el.width, el.height, rTL, rTR, rBR, rBL)
            ctx.stroke()
          } else {
            ctx.strokeRect(el.x, el.y, el.width, el.height)
          }
        }

        // Draw image with clip — barcode always uses the full element area
        // (JsBarcode includes its own margins in the generated canvas).
        if (imgSrc) {
          const img = await loadImage(imgSrc)
          if (img) {
            ctx.save()

            // QR corner radius clipping (only when extra white border is ON)
            const qrRadius = el.props.qrCode && el.props.qrExtraWhiteBorder
              ? ((el.props.qrCornerRadius as number) ?? 0) * PX_PER_MM : 0
            if (qrRadius > 0) {
              ctx.beginPath()
              ctx.roundRect(el.x, el.y, el.width, el.height, qrRadius)
              ctx.clip()
            } else if (isCircle || isOval || isPolygon || hasRadius) {
              applyClip()
              ctx.clip()
            }
            ctx.drawImage(img, el.x, el.y, el.width, el.height)
            ctx.restore()
          }
        }

        // Barcode: white box + bars drawn straight onto the card canvas using
        // the shared geometry (proper quiet zones, module-based X-dimension).
        // Use the card's actual physical mm dimensions (matching vector-pdf-renderer).
        if (barcodeModules) {
          const cardMmW = isVertical ? (config.cardHeightMm ?? 54) : (config.cardWidthMm ?? 85.6)
          const cardMmH = isVertical ? (config.cardWidthMm ?? 85.6) : (config.cardHeightMm ?? 54)
          const boxWMm = (el.width / w) * cardMmW
          const boxHMm = (el.height / h) * cardMmH
          const geo = computeBarcodeGeometry(barcodeModules, boxWMm, boxHMm)
          const pxPerMmX = w / cardMmW
          const pxPerMmY = h / cardMmH
          ctx.save()
          if (isCircle || isOval || isPolygon || hasRadius) {
            applyClip()
            ctx.clip()
          }
          ctx.fillStyle = '#ffffff'
          ctx.fillRect(el.x, el.y, el.width, el.height)
          ctx.fillStyle = '#000000'
          const barY = el.y + geo.barTop * pxPerMmY
          const barH = geo.barHeight * pxPerMmY
          // Draw crisp, distortion-free bars on a high-DPI offscreen canvas
          // where every module is an exact integer number of pixels (4 px/module)
          // while preserving the exact shared left/right quiet zones and height.
          const totalW = Math.max(1, Math.round((boxWMm / geo.xDim) * 4))
          const totalH = Math.max(1, Math.round(el.height * 4))
          const bcCanvas = document.createElement('canvas')
          bcCanvas.width = totalW
          bcCanvas.height = totalH
          const bcCtx = bcCanvas.getContext('2d')
          if (bcCtx) {
            bcCtx.fillStyle = '#ffffff'
            bcCtx.fillRect(0, 0, totalW, totalH)
            bcCtx.fillStyle = '#000000'
            const pxPerMmOffX = totalW / boxWMm
            const pxPerMmOffY = totalH / boxHMm
            const offBarY = Math.round(geo.barTop * pxPerMmOffY)
            const offBarH = Math.round(geo.barHeight * pxPerMmOffY)
            for (const b of geo.bars) {
              bcCtx.fillRect(
                Math.round(b.x * pxPerMmOffX),
                offBarY,
                Math.max(1, Math.round(b.width * pxPerMmOffX)),
                offBarH,
              )
            }
            ctx.drawImage(bcCanvas, el.x, el.y, el.width, el.height)
          } else {
            for (const b of geo.bars) {
              ctx.fillRect(el.x + b.x * pxPerMmX, barY, b.width * pxPerMmX, barH)
            }
          }
          ctx.restore()
        }

        // The rect is flush with the barcode container's bottom edge, same width.
        if (el.props.barcode && el.props.needName) {
          const label = (el.props.fieldName as string) ?? ''
          if (label) {
            const nameBgHeightPx = BARCODE_NAME_BG_HEIGHT_MM * PX_PER_MM
            // White background rectangle — zero gap, same width as barcode container
            ctx.save()
            ctx.fillStyle = '#ffffff'
            ctx.fillRect(el.x, el.y + el.height, el.width, nameBgHeightPx)
            ctx.restore()
            // Center the label text inside the white rectangle
            ctx.save()
            ctx.fillStyle = '#000000'
            ctx.font = `${BARCODE_LABEL_FONT_SIZE_PX}px sans-serif`
            ctx.textAlign = 'center'
            ctx.textBaseline = 'middle'
            ctx.fillText(label, el.x + el.width / 2, el.y + el.height + nameBgHeightPx / 2)
            ctx.restore()
          }
        }
        break
      }

      case 'shape': {
        const shape = (el.props.shape as string) ?? 'rectangle'
        const fill = (el.props.fill as string) ?? '#3b82f6'
        const stroke = (el.props.stroke as string) ?? 'transparent'
        const strokeW = (el.props.strokeWidth as number) ?? 0
        const bR = shape === 'circle' ? Math.min(el.width, el.height) / 2
          : shape === 'rounded-rect' ? 12
            : (el.props.borderRadius as number) ?? 0

        if (shape === 'line') {
          ctx.strokeStyle = fill
          ctx.lineWidth = 2
          ctx.beginPath()
          ctx.moveTo(el.x, el.y + el.height / 2)
          ctx.lineTo(el.x + el.width, el.y + el.height / 2)
          ctx.stroke()
        } else {
          ctx.fillStyle = fill
          if (bR > 0) {
            roundRect(ctx, el.x, el.y, el.width, el.height, bR)
            ctx.fill()
          } else {
            ctx.fillRect(el.x, el.y, el.width, el.height)
          }
          if (strokeW > 0 && stroke !== 'transparent') {
            ctx.strokeStyle = stroke
            ctx.lineWidth = strokeW
            if (bR > 0) {
              roundRect(ctx, el.x, el.y, el.width, el.height, bR)
              ctx.stroke()
            } else {
              ctx.strokeRect(el.x, el.y, el.width, el.height)
            }
          }
        }
        break
      }
    }

    ctx.restore()
    ctx.globalAlpha = 1
  }

  // Portal watermark overlay
  if (isPortal) {
    drawWatermark(ctx, w, h)
  }

  return canvas
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number, y: number, w: number, h: number, r: number,
) {
  r = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + w - r, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + r)
  ctx.lineTo(x + w, y + h - r)
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h)
  ctx.lineTo(x + r, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}

/** Round rect with independent corner radii (TL, TR, BR, BL) */
function roundRectIndep(
  ctx: CanvasRenderingContext2D,
  x: number, y: number, w: number, h: number,
  tl: number, tr: number, br: number, bl: number,
) {
  tl = Math.min(tl, w / 2, h / 2)
  tr = Math.min(tr, w / 2, h / 2)
  br = Math.min(br, w / 2, h / 2)
  bl = Math.min(bl, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + tl, y)
  ctx.lineTo(x + w - tr, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + tr)
  ctx.lineTo(x + w, y + h - br)
  ctx.quadraticCurveTo(x + w, y + h, x + w - br, y + h)
  ctx.lineTo(x + bl, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - bl)
  ctx.lineTo(x, y + tl)
  ctx.quadraticCurveTo(x, y, x + tl, y)
  ctx.closePath()
}

// ---------------------------------------------------------------------------
// Image cache — avoids re-downloading the same image for every member
// ---------------------------------------------------------------------------

const _imageCache = new Map<string, HTMLImageElement | null>()
const MAX_CACHE = 200

function getCachedImage(src: string): HTMLImageElement | null | undefined {
  if (!_imageCache.has(src)) return undefined
  const val = _imageCache.get(src)
  // True LRU: refresh recency so shared design assets (backgrounds, logos, signatures) stay cached
  _imageCache.delete(src)
  _imageCache.set(src, val ?? null)
  return val
}

function setCachedImage(src: string, img: HTMLImageElement | null) {
  if (_imageCache.has(src)) {
    _imageCache.delete(src)
  } else if (_imageCache.size >= MAX_CACHE) {
    const first = _imageCache.keys().next().value
    if (first !== undefined) _imageCache.delete(first)
  }
  _imageCache.set(src, img)
}

export function clearImageCache() {
  _imageCache.clear()
}

// ---------------------------------------------------------------------------
// Watermark -- repeating diagonal "CARDForge (C)" for portal exports
// ---------------------------------------------------------------------------

function drawWatermark(ctx: CanvasRenderingContext2D, w: number, h: number) {
  ctx.save()
  ctx.globalAlpha = 0.13
  ctx.font = 'bold 14px Inter, Helvetica, Arial, sans-serif'
  ctx.fillStyle = '#888888'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'

  const text = 'CARDForge \u00A9'
  const angle = -30 * (Math.PI / 180)
  const spacingX = 120
  const spacingY = 50

  // Cover the entire card with generous overflow to handle rotation clipping
  const diag = Math.sqrt(w * w + h * h)
  const startX = -diag / 2
  const startY = -diag / 2
  const endX = w + diag / 2
  const endY = h + diag / 2

  for (let y = startY; y < endY; y += spacingY) {
    for (let x = startX; x < endX; x += spacingX) {
      ctx.save()
      ctx.translate(x, y)
      ctx.rotate(angle)
      ctx.fillText(text, 0, 0)
      ctx.restore()
    }
  }

  ctx.restore()
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface RenderedCard {
  memberId: string
  memberName: string
  frontDataUrl: string
  backDataUrl: string
  /** Smaller preview data URL for grid display */
  frontThumbUrl: string
  backThumbUrl: string
  error?: string
}

let _sharedThumbCanvas: HTMLCanvasElement | null = null

/**
 * Downscale a rendered card canvas synchronously into a compact JPEG thumbnail
 * for grid display (eliminates 2 wasted async Image decodes per card and keeps
 * grid preview thumbnails ~5-8 KB while preserving full PNG `frontDataUrl`/`backDataUrl`
 * for jsPDF and image downloads).
 */
function generateCanvasThumbnail(sourceCanvas: HTMLCanvasElement, maxHeight = 144): string {
  try {
    const srcW = sourceCanvas.width
    const srcH = sourceCanvas.height
    if (!srcW || !srcH) return ''
    const scale = Math.min(1, maxHeight / srcH)
    const dstW = Math.max(1, Math.round(srcW * scale))
    const dstH = Math.max(1, Math.round(srcH * scale))
    if (!_sharedThumbCanvas && typeof document !== 'undefined') {
      _sharedThumbCanvas = document.createElement('canvas')
    }
    if (!_sharedThumbCanvas) return ''
    _sharedThumbCanvas.width = dstW
    _sharedThumbCanvas.height = dstH
    const ctx = _sharedThumbCanvas.getContext('2d')
    if (!ctx) return ''
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, dstW, dstH)
    ctx.drawImage(sourceCanvas, 0, 0, dstW, dstH)
    return _sharedThumbCanvas.toDataURL('image/jpeg', 0.82)
  } catch {
    return ''
  }
}

const MAX_RETRIES = 2

async function renderWithRetry(
  member: Member,
  config: CardConfiguration,
  frontDoc: CardDocument,
  backDoc: CardDocument,
  isPortal = false,
): Promise<RenderedCard> {
  let lastError: Error | null = null

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const frontCanvas = await renderSide(frontDoc, config, member, isPortal)
      const backCanvas = await renderSide(backDoc, config, member, isPortal)

      const frontDataUrl = frontCanvas.toDataURL('image/png')
      const backDataUrl = backCanvas.toDataURL('image/png')
      const frontThumbUrl = generateCanvasThumbnail(frontCanvas) || frontDataUrl
      const backThumbUrl = generateCanvasThumbnail(backCanvas) || backDataUrl

      return {
        memberId: member.id,
        memberName: `${member.firstName} ${member.lastName}`.trim(),
        frontDataUrl,
        backDataUrl,
        frontThumbUrl,
        backThumbUrl,
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
      // Small delay before retry
      if (attempt < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, 200 * (attempt + 1)))
      }
    }
  }

  // All retries failed — return error card
  return {
    memberId: member.id,
    memberName: `${member.firstName} ${member.lastName}`.trim(),
    frontDataUrl: '',
    backDataUrl: '',
    frontThumbUrl: '',
    backThumbUrl: '',
    error: lastError?.message ?? 'Render failed',
  }
}

export async function renderCardForMember(
  member: Member,
  config: CardConfiguration,
  frontDoc: CardDocument,
  backDoc: CardDocument,
  isPortal = false,
): Promise<RenderedCard> {
  return renderWithRetry(member, config, frontDoc, backDoc, isPortal)
}

export interface RenderBatchResult {
  cards: RenderedCard[]
  errors: { memberId: string; memberName: string; error: string }[]
  total: number
  succeeded: number
  failed: number
}

export async function renderCardsForMembers(
  members: Member[],
  config: CardConfiguration,
  frontDoc: CardDocument,
  backDoc: CardDocument,
  onProgress?: (completed: number, total: number) => void,
  signal?: AbortSignal,
  isPortal = false,
): Promise<RenderedCard[]> {
  const results: RenderedCard[] = []
  try {
    for (let i = 0; i < members.length; i++) {
      // Check for cancellation
      if (signal?.aborted) {
        break
      }
      const card = await renderWithRetry(members[i], config, frontDoc, backDoc, isPortal)
      results.push(card)
      onProgress?.(i + 1, members.length)
      // Yield to main thread every 3 cards to avoid freezing
      if (i % 3 === 0) await new Promise((r) => setTimeout(r, 0))
    }
    return results
  } finally {
    // Release decoded per-member HTMLImageElements once batch rendering finishes
    clearImageCache()
  }
}

/** Summarize batch results for reporting */
export function summarizeBatch(cards: RenderedCard[]): RenderBatchResult {
  const errors = cards
    .filter((c) => c.error)
    .map((c) => ({ memberId: c.memberId, memberName: c.memberName, error: c.error! }))
  return {
    cards,
    errors,
    total: cards.length,
    succeeded: cards.length - errors.length,
    failed: errors.length,
  }
}

export function downloadCard(card: RenderedCard, side: 'front' | 'back' = 'front') {
  const dataUrl = side === 'front' ? card.frontDataUrl : card.backDataUrl
  if (!dataUrl) return
  const link = document.createElement('a')
  link.download = `${card.memberName.replace(/\s+/g, '_')}_${side}.png`
  link.href = dataUrl
  link.click()
}

export function downloadAllCards(cards: RenderedCard[]) {
  const validCards = cards.filter((c) => !c.error)
  validCards.forEach((card, i) => {
    setTimeout(() => {
      downloadCard(card, 'front')
      setTimeout(() => downloadCard(card, 'back'), 200)
    }, i * 500)
  })
}

