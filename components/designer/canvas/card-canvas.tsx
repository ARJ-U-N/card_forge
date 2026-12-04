'use client'

import { useEffect, useRef, useState, useCallback, useMemo } from 'react'
import { cn } from '@/lib/utils'
import type {
  CanvasElement,
  CardConfiguration,
  CardDocument,
  Member,
} from '@/lib/models/types'
import { resolveDynamicText } from '@/lib/card-renderer'
import { encodeBarcodeModules, computeBarcodeGeometry, BARCODE_MIN_X_MM, type BarcodeGeometry } from '@/lib/barcode-layout'

// CR-80 defaults (pixels): 324 × 204
const DEFAULT_CARD_W = 324
const DEFAULT_CARD_H = 204

// Consistent pixels-per-mm scale factor (based on CR-80: 324px / 85.6mm)
export const PX_PER_MM = DEFAULT_CARD_W / 85.6

/** Derive canvas pixel dimensions from card config (mm → px), before orientation */
function cardPixelSize(config: CardConfiguration): { w: number; h: number } {
  const wmm = config.cardWidthMm ?? 85.6
  const hmm = config.cardHeightMm ?? 54
  return {
    w: Math.round(wmm * PX_PER_MM),
    h: Math.round(hmm * PX_PER_MM),
  }
}

/**
 * Compute the visual card dimensions in pixels, applying orientation swap.
 * This is the single source of truth for the actual canvas coordinate space.
 * Use this everywhere that needs to know the rendered card width/height.
 */
export function visualCardSize(config: CardConfiguration): { w: number; h: number } {
  const { w: baseW, h: baseH } = cardPixelSize(config)
  const isVertical = config.orientation === 'vertical'
  return {
    w: isVertical ? baseH : baseW,
    h: isVertical ? baseW : baseH,
  }
}

// ---------------------------------------------------------------------------
// CSS clip-path helpers for shape support
// ---------------------------------------------------------------------------

/** Map shape name to polygon side count, or null for non-polygon shapes */
function shapeSides(shape: string): number | null {
  const map: Record<string, number> = {
    pentagon: 5, hexagon: 6, heptagon: 7, octagon: 8,
    nonagon: 9, decagon: 10,
  }
  return map[shape] ?? null
}

/** Generate CSS polygon() clip-path for a regular N-sided polygon */
function cssPolygon(sides: number): string {
  const points: string[] = []
  const angleOffset = -Math.PI / 2
  for (let i = 0; i < sides; i++) {
    const angle = angleOffset + (2 * Math.PI * i) / sides
    const x = 50 + 50 * Math.cos(angle)
    const y = 50 + 50 * Math.sin(angle)
    points.push(`${x.toFixed(2)}% ${y.toFixed(2)}%`)
  }
  return `polygon(${points.join(', ')})`
}



// ---------------------------------------------------------------------------
// Custom font loader for design preview
// ---------------------------------------------------------------------------

const _previewLoadedFonts = new Set<string>()

function ensurePreviewFont(fontFamily: string, fontData: string) {
  if (!fontFamily || !fontData || _previewLoadedFonts.has(fontFamily)) return
  try {
    const font = new FontFace(fontFamily, `url(${fontData})`)
    font.load().then((loaded) => {
      ; (document.fonts as FontFaceSet).add(loaded)
      _previewLoadedFonts.add(fontFamily)
    }).catch(() => { })
  } catch {
    // ignore
  }
}

type DragMode = 'move' | 'resize-se' | 'resize-ne' | 'resize-sw' | 'resize-nw' | 'resize-e' | 'resize-w' | 'resize-n' | 'resize-s'

interface DragState {
  id: string
  mode: DragMode
  startMX: number
  startMY: number
  elX: number
  elY: number
  elW: number
  elH: number
  /** True when this element is a dynamic member image with circle shape */
  isCircleDynamic: boolean
  /** True when this element is a dynamic member image with rectangle shape */
  isRectDynamic: boolean
  /** True when this element is a QR code (always requires square geometry) */
  isQR: boolean
  /** Original aspect ratio (width / height) at drag start, for ratio-preserving resize */
  aspectRatio: number
}

interface Props {
  config: CardConfiguration
  document: CardDocument
  zoom: number
  selectedElementId: string | null
  onSelectElement: (id: string | null) => void
  onUpdateElement: (id: string, updates: Partial<CanvasElement>) => void
  /** Called once before a canvas drag/resize starts, to capture undo snapshot */
  onBeforeChange?: () => void
  /** Designer-only: element IDs with Max Length Text preview enabled */
  maxLengthPreviewIds?: Set<string>
  /** Designer-only: member data for Max Length Text lookup */
  members?: Member[]
  /** Whether the Width/Height linked constraint is ON (for circle dynamic images) */
  sizeLocked?: boolean
  /** True when spacebar-pan navigation is active; suppresses element interactions */
  isPanning?: boolean
  /** Designer-only: per-fieldName preview image URLs for the currently selected member */
  previewImageSources?: Record<string, string>
  /** Group selection mode active */
  groupMode?: boolean
  /** Element IDs pending group creation */
  groupPendingIds?: Set<string>
  /** Toggle an element's pending-group membership */
  onGroupPendingToggle?: (id: string) => void
  /** Currently selected group ID */
  selectedGroupId?: string | null
  /** Select/deselect a group */
  onSelectGroup?: (gId: string | null) => void
  /** Move all elements in a group by delta */
  onMoveGroup?: (gId: string, dx: number, dy: number) => void
}

export function CardCanvas({
  config,
  document: doc,
  zoom,
  selectedElementId,
  onSelectElement,
  onUpdateElement,
  onBeforeChange,
  maxLengthPreviewIds,
  members,
  sizeLocked,
  isPanning,
  previewImageSources,
  groupMode,
  groupPendingIds,
  onGroupPendingToggle,
  selectedGroupId,
  onSelectGroup,
  onMoveGroup,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<DragState | null>(null)
  const groupDragRef = useRef<{ gId: string; startMX: number; startMY: number; lastDX: number; lastDY: number } | null>(null)

  const { w: baseW, h: baseH } = cardPixelSize(config)
  const isVertical = config.orientation === 'vertical'
  const cardW = isVertical ? baseH : baseW
  const cardH = isVertical ? baseW : baseH
  const scale = zoom / 100
  // Independent horizontal and vertical safe-zone margins (px).
  // Falls back to the legacy single safeZoneMargin for backward compatibility.
  const safeZoneX = (config.safeZoneMarginX ?? config.safeZoneMargin) * PX_PER_MM
  const safeZoneY = (config.safeZoneMarginY ?? config.safeZoneMargin) * PX_PER_MM

  const sorted = [...doc.elements].sort((a, b) => a.zIndex - b.zIndex)

  // ── Drag mechanics ────────────────────────────────────────────────────
  const handleMouseDown = (e: React.MouseEvent, el: CanvasElement, mode: DragMode = 'move') => {
    if (isPanning) return // Let event bubble to workspace for pan handling
    // Group selection mode: toggle pending membership instead of dragging
    if (groupMode) {
      e.stopPropagation()
      e.preventDefault()
      onGroupPendingToggle?.(el.id)
      return
    }
    // Click on a grouped element: select the group instead
    if (el.groupId && mode === 'move') {
      e.stopPropagation()
      e.preventDefault()
      onSelectGroup?.(el.groupId)
      onSelectElement(null)
      // Start group drag
      groupDragRef.current = { gId: el.groupId, startMX: e.clientX, startMY: e.clientY, lastDX: 0, lastDY: 0 }
      return
    }
    if (el.locked) return
    e.stopPropagation()
    e.preventDefault()
    onBeforeChange?.()
    onSelectElement(el.id)
    const isCD = el.type === 'image' && !!el.props.dynamic && !el.props.qrCode && !el.props.barcode && (el.props.imageShape as string) === 'circle'
    const isRD = el.type === 'image' && !!el.props.dynamic && !el.props.qrCode && !el.props.barcode && ((el.props.imageShape as string) === 'rectangle' || !el.props.imageShape)
    const isQR = el.type === 'image' && !!el.props.qrCode
    const ar = el.height > 0 ? el.width / el.height : 1
    setDrag({ id: el.id, mode, startMX: e.clientX, startMY: e.clientY, elX: el.x, elY: el.y, elW: el.width, elH: el.height, isCircleDynamic: isCD, isRectDynamic: isRD, isQR, aspectRatio: ar })
  }

  const handleMouseMove = useCallback((e: MouseEvent) => {
    if (!drag) return
    const dx = (e.clientX - drag.startMX) / scale
    const dy = (e.clientY - drag.startMY) / scale
    // Whether to constrain to 1:1 for this drag
    // QR codes always require square geometry; circle dynamic images require it when sizeLocked
    const sq = drag.isQR || !!(sizeLocked && drag.isCircleDynamic)
    // Whether to constrain to the original aspect ratio (rectangle dynamic images)
    const ar = !!(sizeLocked && drag.isRectDynamic)
    const ratio = drag.aspectRatio // width / height at drag start

    switch (drag.mode) {
      case 'move':
        onUpdateElement(drag.id, { x: Math.round(drag.elX + dx), y: Math.round(drag.elY + dy) })
        break

      // ── Corner handles ─────────────────────────────────────────
      case 'resize-se': {
        let newW = Math.max(10, Math.round(drag.elW + dx))
        let newH = Math.max(10, Math.round(drag.elH + dy))
        if (sq) { const s = Math.max(newW, newH); newW = s; newH = s }
        else if (ar) { newW = Math.max(10, Math.round(drag.elW + dx)); newH = Math.max(10, Math.round(newW / ratio)) }
        // Top-left corner stays anchored (no x/y change)
        onUpdateElement(drag.id, { width: newW, height: newH })
        break
      }
      case 'resize-nw': {
        let newW = Math.max(10, Math.round(drag.elW - dx))
        let newH = Math.max(10, Math.round(drag.elH - dy))
        if (sq) {
          const s = Math.max(newW, newH)
          // Bottom-right corner stays anchored
          onUpdateElement(drag.id, { x: Math.round(drag.elX + drag.elW - s), y: Math.round(drag.elY + drag.elH - s), width: s, height: s })
        } else if (ar) {
          newH = Math.max(10, Math.round(newW / ratio))
          // Bottom-right corner stays anchored
          onUpdateElement(drag.id, { x: Math.round(drag.elX + drag.elW - newW), y: Math.round(drag.elY + drag.elH - newH), width: newW, height: newH })
        } else {
          onUpdateElement(drag.id, { x: Math.round(drag.elX + dx), y: Math.round(drag.elY + dy), width: newW, height: newH })
        }
        break
      }
      case 'resize-ne': {
        let newW = Math.max(10, Math.round(drag.elW + dx))
        let newH = Math.max(10, Math.round(drag.elH - dy))
        if (sq) {
          const s = Math.max(newW, newH)
          // Bottom-left corner stays anchored
          onUpdateElement(drag.id, { y: Math.round(drag.elY + drag.elH - s), width: s, height: s })
        } else if (ar) {
          newH = Math.max(10, Math.round(newW / ratio))
          // Bottom-left corner stays anchored
          onUpdateElement(drag.id, { y: Math.round(drag.elY + drag.elH - newH), width: newW, height: newH })
        } else {
          onUpdateElement(drag.id, { y: Math.round(drag.elY + dy), width: newW, height: newH })
        }
        break
      }
      case 'resize-sw': {
        let newW = Math.max(10, Math.round(drag.elW - dx))
        let newH = Math.max(10, Math.round(drag.elH + dy))
        if (sq) {
          const s = Math.max(newW, newH)
          // Top-right corner stays anchored
          onUpdateElement(drag.id, { x: Math.round(drag.elX + drag.elW - s), width: s, height: s })
        } else if (ar) {
          newH = Math.max(10, Math.round(newW / ratio))
          // Top-right corner stays anchored
          onUpdateElement(drag.id, { x: Math.round(drag.elX + drag.elW - newW), width: newW, height: newH })
        } else {
          onUpdateElement(drag.id, { x: Math.round(drag.elX + dx), width: newW, height: newH })
        }
        break
      }

      // ── Side handles ────────────────────────────────────────────
      case 'resize-e': {
        const newW = Math.max(10, Math.round(drag.elW + dx))
        onUpdateElement(drag.id, sq ? { width: newW, height: newW } : ar ? { width: newW, height: Math.max(10, Math.round(newW / ratio)) } : { width: newW })
        break
      }
      case 'resize-s': {
        const newH = Math.max(10, Math.round(drag.elH + dy))
        onUpdateElement(drag.id, sq ? { width: newH, height: newH } : ar ? { width: Math.max(10, Math.round(newH * ratio)), height: newH } : { height: newH })
        break
      }
      case 'resize-w': {
        const newW = Math.max(10, Math.round(drag.elW - dx))
        if (sq) {
          onUpdateElement(drag.id, { x: Math.round(drag.elX + drag.elW - newW), width: newW, height: newW })
        } else if (ar) {
          onUpdateElement(drag.id, { x: Math.round(drag.elX + drag.elW - newW), width: newW, height: Math.max(10, Math.round(newW / ratio)) })
        } else {
          onUpdateElement(drag.id, { x: Math.round(drag.elX + dx), width: newW })
        }
        break
      }
      case 'resize-n': {
        const newH = Math.max(10, Math.round(drag.elH - dy))
        if (sq) {
          onUpdateElement(drag.id, { y: Math.round(drag.elY + drag.elH - newH), width: newH, height: newH })
        } else if (ar) {
          const newW = Math.max(10, Math.round(newH * ratio))
          onUpdateElement(drag.id, { y: Math.round(drag.elY + drag.elH - newH), width: newW, height: newH })
        } else {
          onUpdateElement(drag.id, { y: Math.round(drag.elY + dy), height: newH })
        }
        break
      }
    }
  }, [drag, scale, sizeLocked, onUpdateElement])

  const handleMouseUp = useCallback(() => setDrag(null), [])

  useEffect(() => {
    if (!drag) return
    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }
  }, [drag, handleMouseMove, handleMouseUp])

  // ── Group drag effect ──────────────────────────────────────────────────
  useEffect(() => {
    const handleGroupMouseMove = (e: MouseEvent) => {
      const gd = groupDragRef.current
      if (!gd) return
      const dx = (e.clientX - gd.startMX) / scale
      const dy = (e.clientY - gd.startMY) / scale
      const ddx = dx - gd.lastDX
      const ddy = dy - gd.lastDY
      if (Math.abs(ddx) > 0.5 || Math.abs(ddy) > 0.5) {
        onMoveGroup?.(gd.gId, Math.round(ddx), Math.round(ddy))
        gd.lastDX = dx
        gd.lastDY = dy
      }
    }
    const handleGroupMouseUp = () => {
      groupDragRef.current = null
    }
    window.addEventListener('mousemove', handleGroupMouseMove)
    window.addEventListener('mouseup', handleGroupMouseUp)
    return () => {
      window.removeEventListener('mousemove', handleGroupMouseMove)
      window.removeEventListener('mouseup', handleGroupMouseUp)
    }
  }, [scale, onMoveGroup])

  // ── Resize handles ────────────────────────────────────────────────────
  const ResizeHandles = ({ el }: { el: CanvasElement }) => {
    if (el.locked) return null
    const handleSize = 7
    const half = handleSize / 2
    const handles: { mode: DragMode; style: React.CSSProperties; cursor: string }[] = [
      { mode: 'resize-nw', style: { top: -half, left: -half }, cursor: 'nw-resize' },
      { mode: 'resize-ne', style: { top: -half, right: -half }, cursor: 'ne-resize' },
      { mode: 'resize-sw', style: { bottom: -half, left: -half }, cursor: 'sw-resize' },
      { mode: 'resize-se', style: { bottom: -half, right: -half }, cursor: 'se-resize' },
      { mode: 'resize-n', style: { top: -half, left: '50%', marginLeft: -half }, cursor: 'n-resize' },
      { mode: 'resize-s', style: { bottom: -half, left: '50%', marginLeft: -half }, cursor: 's-resize' },
      { mode: 'resize-w', style: { top: '50%', left: -half, marginTop: -half }, cursor: 'w-resize' },
      { mode: 'resize-e', style: { top: '50%', right: -half, marginTop: -half }, cursor: 'e-resize' },
    ]
    return (
      <>
        {handles.map((h) => (
          <div
            key={h.mode}
            className="absolute z-50 rounded-sm bg-primary border border-white shadow-sm"
            style={{ ...h.style, width: handleSize, height: handleSize, cursor: isPanning ? 'inherit' : h.cursor, position: 'absolute' }}
            onMouseDown={(e) => handleMouseDown(e, el, h.mode)}
          />
        ))}
      </>
    )
  }

  // Load custom fonts for any text/field elements that use them
  for (const item of sorted) {
    if ((item.type === 'text' || item.type === 'field') && item.props.customFontData) {
      ensurePreviewFont(item.props.fontFamily as string, item.props.customFontData as string)
    }
  }

  // ── Max Length Text: compute longest value per field (Designer-only) ──
  const maxLengthValues = useMemo(() => {
    const map = new Map<string, string>()
    if (!members || members.length === 0) return map
    // Collect all field names that are currently enabled
    const enabledFields = new Set<string>()
    for (const el of doc.elements) {
      if (el.type === 'field' && maxLengthPreviewIds?.has(el.id) && el.props.fieldName) {
        enabledFields.add(el.props.fieldName as string)
      }
    }
    for (const fieldName of enabledFields) {
      let longest = ''
      for (const m of members) {
        // Use the same resolver as production rendering
        const val = resolveDynamicText(m, fieldName)
        // Skip unresolved placeholders like "{fieldName}"
        if (val && !val.startsWith('{') && val.length > longest.length) longest = val
      }
      if (longest) map.set(fieldName, longest)
    }
    return map
  }, [members, doc.elements, maxLengthPreviewIds])

  // ── Barcode preview values: use real member data (longest value = densest
  //    barcode) so the preview matches generated output. Designer-only.
  const barcodePreviewValues = useMemo(() => {
    const map = new Map<string, string>()
    if (!members || members.length === 0) return map
    for (const el of doc.elements) {
      if (el.type !== 'image' || !el.props.barcode) continue
      const fieldName = (el.props.fieldName as string) ?? 'employeeId'
      if (map.has(fieldName)) continue
      let longest = ''
      for (const m of members) {
        const val = resolveDynamicText(m, fieldName)
        if (val && !val.startsWith('{') && val.length > longest.length) longest = val
      }
      if (longest) map.set(fieldName, longest)
    }
    return map
  }, [members, doc.elements])

  // ── Element renderers ─────────────────────────────────────────────────
  const renderElement = (el: CanvasElement) => {
    if (!el.visible) return null
    const isSelected = selectedElementId === el.id
    const opacity = (el.props.opacity as number) ?? 1
    const isGroupPending = groupMode && groupPendingIds?.has(el.id)
    const isInSelectedGroup = !!selectedGroupId && el.groupId === selectedGroupId

    const wrapperStyle: React.CSSProperties = {
      position: 'absolute',
      left: el.x, top: el.y,
      width: el.width, height: el.height,
      transform: el.rotation ? `rotate(${el.rotation}deg)` : undefined,
      cursor: isPanning ? 'inherit' : el.locked ? 'default' : 'move',
      zIndex: el.zIndex,
      opacity,
    }

    const borderSize = (el.props.borderSize as number) ?? 0
    const borderColor = (el.props.borderColor as string) ?? '#000'
    const borderRadius = (el.props.borderRadius as number) ?? 0

    switch (el.type) {
      case 'text':
        return (
          <div key={el.id} style={wrapperStyle} onMouseDown={(e) => handleMouseDown(e, el)}
            className={cn(
              'select-none overflow-hidden',
              isSelected && 'ring-1 ring-primary',
              isGroupPending && 'ring-2 ring-green-500',
              isInSelectedGroup && 'ring-1 ring-primary/50',
              config.textBoundaries && (isSelected ? 'border border-transparent' : 'border border-dashed border-muted-foreground/20'),
            )}>
            <span style={{
              fontSize: (el.props.fontSize as number) ?? 14,
              fontWeight: (el.props.fontWeight as string) ?? 'normal',
              fontStyle: (el.props.fontStyle as string) ?? 'normal',
              color: (el.props.color as string) ?? '#000',
              fontFamily: (el.props.fontFamily as string) ?? 'Inter, sans-serif',
              textAlign: (el.props.textAlign as CanvasRenderingContext2D['textAlign']) ?? 'left',
              whiteSpace: 'pre-wrap', lineHeight: 1.3, display: 'block', width: '100%',
            }}>
              {(el.props.text as string) ?? ''}
            </span>
            {isSelected && <ResizeHandles el={el} />}
          </div>
        )

      case 'field': {
        const fieldName = (el.props.fieldName as string) ?? ''
        const isMaxLen = maxLengthPreviewIds?.has(el.id) ?? false
        const maxVal = isMaxLen ? maxLengthValues.get(fieldName) : undefined

        // Max Length Text just changes which text is displayed.
        // Dimensions are always the actual el.width / el.height.

        return (
          <div key={el.id} style={wrapperStyle} onMouseDown={(e) => handleMouseDown(e, el)}
            className={cn(
              'select-none',
              maxVal ? 'overflow-visible' : 'overflow-hidden',
              isSelected && 'ring-1 ring-primary',
              isGroupPending && 'ring-2 ring-green-500',
              isInSelectedGroup && 'ring-1 ring-primary/50',
              config.textBoundaries && (isSelected ? 'border border-transparent' : 'border border-dashed border-blue-400/30'),
              maxVal && (isSelected ? 'border border-transparent' : 'border border-dashed border-amber-400/50'),
            )}>
            <span style={{
              fontSize: (el.props.fontSize as number) ?? 14,
              fontWeight: (el.props.fontWeight as string) ?? 'normal',
              fontStyle: (el.props.fontStyle as string) ?? 'normal',
              color: (el.props.color as string) ?? '#000',
              fontFamily: (el.props.fontFamily as string) ?? 'Inter, sans-serif',
              textAlign: (el.props.textAlign as CanvasRenderingContext2D['textAlign']) ?? 'left',
              whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.3, display: 'block', width: '100%',
            }}>
              {maxVal ? (
                <>{(el.props.label as string) ?? ''}<span className="bg-amber-100/70 rounded px-0.5">{maxVal}</span></>
              ) : (
                <>{(el.props.label as string) ?? ''}<span className="bg-blue-100/50 text-blue-700 rounded px-0.5">{`{${fieldName}}`}</span></>
              )}
            </span>
            {isSelected && <ResizeHandles el={el} />}
          </div>
        )
      }

      case 'image': {
        const isQR = !!el.props.qrCode
        const isBarcode = !!el.props.barcode
        const isDynamic = !!el.props.dynamic
        const dynamicFieldName = isDynamic && !isQR && !isBarcode ? (el.props.fieldName as string) ?? '' : ''
        const previewSrc = dynamicFieldName ? previewImageSources?.[dynamicFieldName] : undefined

        // Independent corner radii (backward compatible)
        const legacyR = (borderRadius as number)
        const rTL = (el.props.borderRadiusTL as number) ?? legacyR
        const rTR = (el.props.borderRadiusTR as number) ?? legacyR
        const rBR = (el.props.borderRadiusBR as number) ?? legacyR
        const rBL = (el.props.borderRadiusBL as number) ?? legacyR

        // Shape support
        const imageShape = (el.props.imageShape as string) ?? 'rectangle'
        const sides = shapeSides(imageShape)
        const isCircle = imageShape === 'circle'
        const isOval = imageShape === 'oval'
        const isPolygon = sides !== null



        // Border styling for non-polygon shapes
        const borderCss: React.CSSProperties = {}
        if (isCircle || isOval) {
          borderCss.borderRadius = '50%'
          if (borderSize > 0) {
            borderCss.border = `${borderSize}px solid ${borderColor}`
          }
        } else if (isPolygon) {
          // For polygons we cannot use CSS border, so we use an SVG overlay
          if (borderSize > 0) {
            // handled below
          }
        } else {
          // Rectangle
          borderCss.borderRadius = `${rTL}px ${rTR}px ${rBR}px ${rBL}px`
          if (borderSize > 0) {
            borderCss.border = `${borderSize}px solid ${borderColor}`
          }
        }

        return (
          <div key={el.id} style={{
            ...wrapperStyle,
            ...(!isPolygon ? borderCss : {}),
            ...(isPolygon ? { clipPath: cssPolygon(sides!) } : {}),
          }}
            className={cn(
              'select-none',
              (isBarcode && !!el.props.needName) ? 'overflow-visible' : 'overflow-hidden',
              isSelected && 'ring-1 ring-primary',
              isGroupPending && 'ring-2 ring-green-500',
              isInSelectedGroup && 'ring-1 ring-primary/50',
            )}
            onMouseDown={(e) => handleMouseDown(e, el)}>

            {isQR ? (
              <QRPreview fieldName={(el.props.fieldName as string) ?? 'employeeId'} width={el.width} height={el.height}
                extraBorder={!!el.props.qrExtraWhiteBorder} cornerRadius={(el.props.qrCornerRadius as number) ?? 0} />
            ) : isBarcode ? (
              <BarcodePreview
                fieldName={(el.props.fieldName as string) ?? 'employeeId'}
                value={barcodePreviewValues.get((el.props.fieldName as string) ?? 'employeeId')}
                format={(el.props.barcodeFormat as string) ?? 'CODE128'}
                width={el.width} height={el.height}
                boxWMm={(el.width / cardW) * (isVertical ? (config.cardHeightMm ?? 54) : (config.cardWidthMm ?? 85.6))}
                boxHMm={(el.height / cardH) * (isVertical ? (config.cardWidthMm ?? 85.6) : (config.cardHeightMm ?? 54))}
                needName={!!el.props.needName}
              />
            ) : previewSrc ? (
              <img src={previewSrc} alt="" className="size-full object-cover" draggable={false}
                style={isPolygon ? {} : (isCircle || isOval) ? { borderRadius: '50%' } : {}} />
            ) : el.props.src && !el.props.placeholder ? (
              <img src={el.props.src as string} alt="" className="size-full object-cover" draggable={false}
                style={isPolygon ? {} : (isCircle || isOval) ? { borderRadius: '50%' } : {}} />
            ) : (
              <div className="flex size-full flex-col items-center justify-center gap-0.5 bg-muted/60 border border-dashed border-muted-foreground/30">
                {isDynamic ? (
                  <>
                    <span className="text-[8px] uppercase text-muted-foreground/70 font-medium">
                      {el.props.fieldName === 'profileImage' ? '📷' : el.props.fieldName === 'signature' ? '✍️' : '🏢'}
                    </span>
                    <span className="text-[8px] text-muted-foreground truncate px-1">
                      {`{${el.props.fieldName}}`}
                    </span>
                  </>
                ) : (
                  <svg className="size-5 text-muted-foreground/40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <rect x="3" y="3" width="18" height="18" rx="2" />
                    <circle cx="8.5" cy="8.5" r="1.5" />
                    <path d="m21 15-5-5L5 21" />
                  </svg>
                )}
              </div>
            )}
            {/* Polygon border overlay */}
            {isPolygon && borderSize > 0 && (
              <svg className="absolute inset-0 size-full pointer-events-none" viewBox={`0 0 ${el.width} ${el.height}`} preserveAspectRatio="none">
                <polygon
                  points={Array.from({ length: sides! }, (_, i) => {
                    const angle = -Math.PI / 2 + (2 * Math.PI * i) / sides!
                    return `${el.width / 2 + (el.width / 2) * Math.cos(angle)},${el.height / 2 + (el.height / 2) * Math.sin(angle)}`
                  }).join(' ')}
                  fill="none"
                  stroke={borderColor}
                  strokeWidth={borderSize}
                />
              </svg>
            )}
            {isSelected && <ResizeHandles el={el} />}
          </div>
        )
      }

      case 'shape': {
        const shape = el.props.shape as string
        const fill = (el.props.fill as string) ?? '#3b82f6'
        const stroke = (el.props.stroke as string) ?? 'transparent'
        const strokeW = (el.props.strokeWidth as number) ?? 0
        const bR = shape === 'circle' ? '50%' : shape === 'rounded-rect' ? 12 : borderRadius
        const isLine = shape === 'line'

        return (
          <div key={el.id} style={{
            ...wrapperStyle,
            backgroundColor: isLine ? 'transparent' : fill,
            borderRadius: bR,
            border: strokeW > 0 ? `${strokeW}px solid ${stroke}` : undefined,
            height: isLine ? 2 : el.height,
            borderBottom: isLine ? `2px solid ${fill}` : undefined,
          }}
            className={cn('select-none', isSelected && 'ring-1 ring-primary', isGroupPending && 'ring-2 ring-green-500', isInSelectedGroup && 'ring-1 ring-primary/50')}
            onMouseDown={(e) => handleMouseDown(e, el)}>
            {isSelected && <ResizeHandles el={el} />}
          </div>
        )
      }

      default:
        return null
    }
  }

  return (
    <div className="flex flex-col items-center gap-3">
      {/* Top ruler */}
      <div className="flex items-end" style={{ width: cardW * scale, paddingLeft: 24 }}>
        <div className="flex-1 flex justify-between text-[8px] text-muted-foreground font-mono">
          {Array.from({ length: 7 }, (_, i) => Math.round((cardW * i) / 6)).map((v) => (
            <span key={v}>{v}</span>
          ))}
        </div>
      </div>

      <div className="flex gap-1">
        {/* Left ruler */}
        <div className="flex flex-col justify-between text-[8px] text-muted-foreground font-mono w-5 py-1" style={{ height: cardH * scale }}>
          {Array.from({ length: 5 }, (_, i) => Math.round((cardH * i) / 4)).map((v) => (
            <span key={v} className="text-right">{v}</span>
          ))}
        </div>

        {/* Card surface */}
        <div
          ref={containerRef}
          className="relative overflow-hidden rounded-lg shadow-xl ring-1 ring-black/10"
          style={{
            width: cardW * scale,
            height: cardH * scale,
            background: doc.background || config.frontBackground,
          }}
          onClick={(e) => { if (!isPanning && e.target === e.currentTarget) { onSelectElement(null); onSelectGroup?.(null) } }}
        >
          <div className="absolute inset-0 origin-top-left" style={{ transform: `scale(${scale})`, width: cardW, height: cardH }}>
            {/* Slot punch */}
            {config.slotPunch !== 'none' && (
              <div className="absolute left-1/2 -translate-x-1/2 bg-black/8 border border-dashed border-muted-foreground/20 pointer-events-none"
                style={{ top: 4, width: config.slotPunch === 'long' ? 24 : 16, height: 8, borderRadius: 4 }} />
            )}

            {/* Elements */}
            {sorted.map(renderElement)}

            {/* Safe zone — rendered AFTER elements so it stays on top */}
            {(safeZoneX > 0 || safeZoneY > 0) && (
              <div className="absolute border border-dashed border-red-400/50 pointer-events-none"
                style={{ top: safeZoneY, left: safeZoneX, width: cardW - safeZoneX * 2, height: cardH - safeZoneY * 2, zIndex: 9999 }} />
            )}

            {/* Group bounding box overlay — inside scaled div, same coordinate space as elements */}
            {selectedGroupId && (() => {
              const groupEls = doc.elements.filter((e) => e.groupId === selectedGroupId)
              if (groupEls.length === 0) return null
              let gMinX = Infinity, gMinY = Infinity, gMaxX = -Infinity, gMaxY = -Infinity
              for (const ge of groupEls) {
                gMinX = Math.min(gMinX, ge.x)
                gMinY = Math.min(gMinY, ge.y)
                gMaxX = Math.max(gMaxX, ge.x + ge.width)
                gMaxY = Math.max(gMaxY, ge.y + ge.height)
              }
              return (
                <div
                  className="absolute pointer-events-none border-2 border-dashed border-primary/60 rounded"
                  style={{
                    left: gMinX,
                    top: gMinY,
                    width: gMaxX - gMinX,
                    height: gMaxY - gMinY,
                    zIndex: 9998,
                  }}
                />
              )
            })()}
          </div>
        </div>
      </div>

      {/* Info bar */}
      <div className="flex items-center gap-2 text-[9px] text-muted-foreground font-mono">
        <span>{cardW}×{cardH}px</span>
        <span className="capitalize">{config.orientation}</span>
        <span>{config.material === '30mil-pvc' ? '30 Mil PVC' : 'Adhesive PVC'}</span>
        {selectedElementId && (
          <>
            <span>·</span>
            <span className="text-primary">
              {(() => {
                const sel = doc.elements.find((e) => e.id === selectedElementId)
                return sel ? `${sel.type} @ ${sel.x},${sel.y}` : ''
              })()}
            </span>
          </>
        )}
      </div>
    </div>
  )
}

// ── QR Code Preview ────────────────────────────────────────────────────
function QRPreview({ fieldName, width, height, extraBorder, cornerRadius }: {
  fieldName: string; width: number; height: number; extraBorder: boolean; cornerRadius: number
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  // Extra border padding in px (5% of QR dimension)
  const extraPad = extraBorder ? Math.round(Math.min(width, height) * 0.05) : 0
  // Corner radius: convert mm to px (PX_PER_MM ≈ 3.785)
  const radiusPx = extraBorder && cornerRadius > 0 ? Math.round(cornerRadius * PX_PER_MM) : 0

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    import('qrcode').then((QRCode) => {
      // Render QR to a temporary canvas with no library margin,
      // then composite onto the main one with our own padding
      const qrSize = Math.min(width, height) - extraPad * 2
      const tmpCanvas = document.createElement('canvas')
      QRCode.toCanvas(tmpCanvas, `{${fieldName}}`, {
        width: Math.max(qrSize, 20),
        margin: 0,
        color: { dark: '#000000', light: '#ffffff' },
      }).then(() => {
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')
        if (!ctx) return

        // Draw white background (rounded if needed)
        ctx.fillStyle = '#ffffff'
        if (radiusPx > 0) {
          ctx.beginPath()
          ctx.roundRect(0, 0, width, height, radiusPx)
          ctx.fill()
          // Clip QR modules to the rounded boundary
          ctx.save()
          ctx.beginPath()
          ctx.roundRect(0, 0, width, height, radiusPx)
          ctx.clip()
        } else {
          ctx.fillRect(0, 0, width, height)
        }

        // Draw QR centered
        ctx.drawImage(tmpCanvas, extraPad, extraPad, qrSize, qrSize)

        if (radiusPx > 0) {
          ctx.restore()
        }
      }).catch(() => {
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.fillStyle = '#f3f4f6'
          ctx.fillRect(0, 0, width, height)
          ctx.fillStyle = '#9ca3af'
          ctx.font = '8px sans-serif'
          ctx.textAlign = 'center'
          ctx.fillText('QR', width / 2, height / 2 + 3)
        }
      })
    })
  }, [fieldName, width, height, extraPad, radiusPx])

  return (
    <canvas ref={canvasRef} className="size-full object-contain"
      style={radiusPx > 0 ? { borderRadius: radiusPx } : undefined} />
  )
}

// ── Barcode Preview ────────────────────────────────────────────────────
function BarcodePreview({ fieldName, value, format, width, height, boxWMm, boxHMm, needName }: { fieldName: string; value?: string; format: string; width: number; height: number; boxWMm: number; boxHMm: number; needName: boolean }) {
  const [geo, setGeo] = useState<BarcodeGeometry | null>(null)
  const text = value || `{${fieldName}}`

  useEffect(() => {
    let cancelled = false
    encodeBarcodeModules(text, format).then((modules) => {
      if (cancelled) return
      // Exact same physical mm box as Normal PDF and Vector PDF
      setGeo(modules ? computeBarcodeGeometry(modules, boxWMm, boxHMm) : null)
    })
    return () => { cancelled = true }
  }, [text, format, boxWMm, boxHMm])

  const pxPerMmX = boxWMm > 0 ? width / boxWMm : PX_PER_MM
  const pxPerMmY = boxHMm > 0 ? height / boxHMm : PX_PER_MM

  return (
    <div className="relative flex size-full flex-col items-center bg-white">
      <svg className="size-full" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
        {geo && geo.bars.map((b, i) => (
          <rect key={i}
            x={b.x * pxPerMmX} y={geo.barTop * pxPerMmY}
            width={b.width * pxPerMmX} height={geo.barHeight * pxPerMmY}
            fill="#000000" />
        ))}
      </svg>
      {geo?.tooDense && (
        <div
          className="absolute right-0.5 top-0.5 rounded bg-amber-500 px-1 text-[7px] font-medium leading-tight text-white pointer-events-none"
          title={`Barcode bars are ${geo.xDim.toFixed(3)} mm wide (recommended ≥ ${BARCODE_MIN_X_MM} mm). Widen this barcode element for reliable scanning.`}
        >
          Too dense
        </div>
      )}
      {needName && (
        <div className="absolute top-full left-0 w-full bg-white text-center text-[8px] leading-tight text-black truncate px-1 py-0.5">
          {fieldName}
        </div>
      )}
    </div>
  )
}
