import { useCallback, useEffect, useRef, useState } from 'react'
import CropBox from './CropBox'
import {
  CARD_ASPECT,
  autoEnhance,
  autoStraighten,
  canvasToBlob,
  drawBase,
  drawEdited,
  fullRect,
  loadImage,
  rotateCrop90,
  type CropRect,
  type ImageEdits,
} from '../lib/imaging'

type Props = {
  src: string
  title?: string
  onCancel: () => void
  onApply: (blob: Blob, edits: ImageEdits) => Promise<void> | void
}

const ASPECTS: Array<{ label: string; value: number | null }> = [
  { label: 'Free', value: null },
  { label: 'ID card', value: CARD_ASPECT },
  { label: 'A4', value: 210 / 297 },
  { label: 'Square', value: 1 },
  { label: '4:3', value: 4 / 3 },
]

export default function ImageEditor({ src, title, onCancel, onApply }: Props) {
  const [img, setImg] = useState<HTMLImageElement | null>(null)
  const [loadError, setLoadError] = useState('')
  const [edits, setEdits] = useState<ImageEdits>({
    rotate: 0,
    angle: 0,
    flipH: false,
    flipV: false,
    crop: null,
    brightness: 0,
    contrast: 0,
  })
  const [aspect, setAspect] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [baseDims, setBaseDims] = useState({ w: 1, h: 1 })

  useEffect(() => {
    let alive = true
    loadImage(src)
      .then((loaded) => {
        if (alive) setImg(loaded)
      })
      .catch((e: unknown) => {
        if (alive) setLoadError(e instanceof Error ? e.message : 'Could not load the image.')
      })
    return () => {
      alive = false
    }
  }, [src])

  // Draw the preview with rotate, flip and straighten only. Tone is applied with CSS
  // so the brightness and contrast sliders stay smooth.
  useEffect(() => {
    if (!img || !canvasRef.current) return
    const canvas = canvasRef.current
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const preview = drawBase(img, edits.rotate, edits.angle, edits.flipH, edits.flipV, 720)
    canvas.width = preview.width
    canvas.height = preview.height
    ctx.drawImage(preview, 0, 0)
    setBaseDims({ w: preview.width, h: preview.height })
  }, [img, edits.rotate, edits.angle, edits.flipH, edits.flipV])

  const setCrop = useCallback((rect: CropRect) => {
    setEdits((prev) => ({ ...prev, crop: rect }))
  }, [])

  function chooseAspect(value: number | null) {
    setAspect(value)
    if (!img) return
    if (value === null) {
      // Free crop: start from the whole image so the box can be moved and resized.
      setCrop(fullRect())
      return
    }
    const dims = drawBase(img, edits.rotate, edits.angle, edits.flipH, edits.flipV, 720)
    let w = 0.9
    let h = (w * dims.width) / (value * dims.height)
    if (h > 0.9) {
      h = 0.9
      w = (h * value * dims.height) / dims.width
    }
    w = Math.min(w, 0.9)
    h = Math.min(h, 0.9)
    setCrop({ x: (1 - w) / 2, y: (1 - h) / 2, w, h })
  }

  function rotate90() {
    if (!img) return
    setEdits((prev) => ({
      ...prev,
      rotate: (prev.rotate + 90) % 360,
      crop: prev.crop ? rotateCrop90(prev.crop) : prev.crop,
    }))
  }

  async function onApplyClick() {
    if (!img || busy) return
    setBusy(true)
    setError('')
    try {
      const canvas = drawEdited(img, edits, 2400)
      const blob = await canvasToBlob(canvas, 'image/jpeg', 0.9)
      await onApply(blob, edits)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save the image.')
    } finally {
      setBusy(false)
    }
  }

  const crop = edits.crop

  return (
    <div className="modal-back" role="dialog" aria-modal="true" aria-label={title || 'Edit image'}>
      <div className="modal-card">
        <div className="modal-head">
          <h2>{title || 'Edit image'}</h2>
          <button className="btn secondary small-btn" type="button" onClick={onCancel} disabled={busy}>
            Close
          </button>
        </div>
        {loadError && <p className="alert error">{loadError}</p>}
        {error && <p className="alert error">{error}</p>}
        {img && (
          <>
            <div className="editor-stage">
              <div className="crop-wrap">
                <canvas
                  ref={canvasRef}
                  className="editor-canvas"
                  style={{ filter: `brightness(${1 + edits.brightness / 100}) contrast(${1 + edits.contrast / 100})` }}
                />
                {crop && (
                  <CropBox
                    rect={crop}
                    aspect={aspect}
                    imageW={baseDims.w}
                    imageH={baseDims.h}
                    onChange={setCrop}
                  />
                )}
              </div>
            </div>
            <div className="editor-tools">
              <div className="tool-row">
                <button className="btn secondary small-btn" type="button" onClick={rotate90}>
                  Rotate right
                </button>
                <button
                  className="btn secondary small-btn"
                  type="button"
                  onClick={() => setEdits((p) => ({ ...p, flipH: !p.flipH }))}
                >
                  Flip across
                </button>
                <button
                  className="btn secondary small-btn"
                  type="button"
                  onClick={() => setEdits((p) => ({ ...p, flipV: !p.flipV }))}
                >
                  Flip up/down
                </button>
                <button
                  className="btn secondary small-btn"
                  type="button"
                  onClick={() => setEdits((p) => autoEnhance(img, p))}
                >
                  Auto enhance
                </button>
                <button
                  className="btn secondary small-btn"
                  type="button"
                  onClick={() => setEdits((p) => autoStraighten(img, p))}
                >
                  Straighten
                </button>
              </div>
              <div className="tool-row">
                <span className="small muted">Crop:</span>
                {ASPECTS.map((item) => (
                  <button
                    key={item.label}
                    className={`btn small-btn ${aspect === item.value ? '' : 'secondary'}`}
                    type="button"
                    onClick={() => chooseAspect(item.value)}
                  >
                    {item.label}
                  </button>
                ))}
                <button
                  className="btn secondary small-btn"
                  type="button"
                  onClick={() => {
                    setAspect(null)
                    setEdits((p) => ({ ...p, crop: null }))
                  }}
                >
                  No crop
                </button>
              </div>
              <label className="slider-row">
                <span>Brightness</span>
                <input
                  type="range"
                  min="-100"
                  max="100"
                  value={edits.brightness}
                  onChange={(e) => {
                    const v = Number(e.currentTarget.value)
                    setEdits((p) => ({ ...p, brightness: v }))
                  }}
                />
                <b>{edits.brightness}</b>
              </label>
              <label className="slider-row">
                <span>Contrast</span>
                <input
                  type="range"
                  min="-100"
                  max="100"
                  value={edits.contrast}
                  onChange={(e) => {
                    const v = Number(e.currentTarget.value)
                    setEdits((p) => ({ ...p, contrast: v }))
                  }}
                />
                <b>{edits.contrast}</b>
              </label>
              <p className="small muted">Drag the crop box or its corners. The original upload is always kept.</p>
            </div>
          </>
        )}
        <div className="row" style={{ justifyContent: 'flex-end', marginTop: 10 }}>
          <button className="btn secondary" type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className="btn" type="button" onClick={onApplyClick} disabled={!img || busy}>
            {busy ? 'Saving...' : 'Use edited image'}
          </button>
        </div>
      </div>
    </div>
  )
}
