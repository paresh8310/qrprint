import { useRef, type PointerEvent as ReactPointerEvent } from 'react'
import type { CropRect } from '../lib/imaging'

type DragMode = 'move' | 'nw' | 'ne' | 'sw' | 'se'

type Props = {
  rect: CropRect
  aspect: number | null // pixel width / pixel height, null = free
  imageW: number
  imageH: number
  onChange: (rect: CropRect) => void
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

// Touch-friendly crop box. The parent must be position: relative and match the image size.
import { memo } from 'react'

function CropBoxImpl({ rect, aspect, imageW, imageH, onChange }: Props) {
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const drag = useRef<{ mode: DragMode; x: number; y: number; rect: CropRect } | null>(null)

  function start(mode: DragMode, e: ReactPointerEvent) {
    e.preventDefault()
    e.stopPropagation()
    const el = overlayRef.current
    if (!el) return
    el.setPointerCapture(e.pointerId)
    drag.current = { mode, x: e.clientX, y: e.clientY, rect: { ...rect } }
  }

  function move(e: ReactPointerEvent) {
    const state = drag.current
    const el = overlayRef.current
    if (!state || !el) return
    const dx = (e.clientX - state.x) / Math.max(1, el.clientWidth)
    const dy = (e.clientY - state.y) / Math.max(1, el.clientHeight)
    const start = state.rect
    const min = 0.05
    let x = start.x
    let y = start.y
    let w = start.w
    let h = start.h

    if (state.mode === 'move') {
      x = clamp(start.x + dx, 0, 1 - start.w)
      y = clamp(start.y + dy, 0, 1 - start.h)
    } else {
      const right = start.x + start.w
      const bottom = start.y + start.h
      const west = state.mode === 'nw' || state.mode === 'sw'
      const north = state.mode === 'nw' || state.mode === 'ne'
      if (west) {
        x = clamp(start.x + dx, 0, right - min)
        w = right - x
      } else {
        w = clamp(start.w + dx, min, 1 - start.x)
      }
      if (north) {
        y = clamp(start.y + dy, 0, bottom - min)
        h = bottom - y
      } else {
        h = clamp(start.h + dy, min, 1 - start.y)
      }
      if (aspect) {
        // Keep the pixel aspect ratio. Anchor the opposite corner.
        const targetH = (w * imageW) / (aspect * imageH)
        if (targetH <= 1 - y) {
          h = Math.max(min * 0.5, targetH)
        } else {
          h = 1 - y
          w = Math.max(min * 0.5, (h * aspect * imageH) / imageW)
        }
        if (west) x = clamp(right - w, 0, 1 - w)
        if (north) y = clamp(bottom - h, 0, 1 - h)
        w = clamp(w, min * 0.5, 1 - x)
        h = clamp(h, min * 0.5, 1 - y)
      }
    }
    onChange({ x, y, w, h })
  }

  function end(e: ReactPointerEvent) {
    drag.current = null
    overlayRef.current?.releasePointerCapture(e.pointerId)
  }

  const handles: Array<[DragMode, string]> = [
    ['nw', 'tl'],
    ['ne', 'tr'],
    ['sw', 'bl'],
    ['se', 'br'],
  ]

  return (
    <div className="crop-overlay" ref={overlayRef} onPointerMove={move} onPointerUp={end} onPointerCancel={end}>
      <div
        className="crop-box"
        style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.w * 100}%`, height: `${rect.h * 100}%` }}
        onPointerDown={(e) => start('move', e)}
      >
        {handles.map(([mode, cls]) => (
          <span
            key={mode}
            className={`crop-handle ${cls}`}
            onPointerDown={(e) => start(mode, e)}
          />
        ))}
      </div>
    </div>
  )
}

export default memo(CropBoxImpl)
