import { useEffect, useRef, useState } from 'react'
import CropBox from './CropBox'
import {
  CARD_ASPECT,
  autoStraighten,
  canvasToBlob,
  composeCardA4,
  detectCardRect,
  drawBase,
  loadImage,
  rotateCrop90,
  type CardCrop,
  type CardCrops,
} from '../lib/imaging'

type Props = {
  frontSrc: string
  backSrc: string
  initialCrops?: CardCrops | null
  title?: string
  onCancel: () => void
  onApply: (blob: Blob, crops: CardCrops) => Promise<void> | void
}

type SideProps = {
  label: string
  img: HTMLImageElement
  crop: CardCrop
  onChange: (crop: CardCrop) => void
}

function CardSide({ label, img, crop, onChange }: SideProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [dims, setDims] = useState({ w: 1, h: 1 })

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const base = drawBase(img, crop.rotate, crop.angle, false, false, 520)
    canvas.width = base.width
    canvas.height = base.height
    ctx.drawImage(base, 0, 0)
    setDims({ w: base.width, h: base.height })
  }, [img, crop.rotate, crop.angle])

  function rotate() {
    onChange({ ...rotateCrop90(crop), rotate: (crop.rotate + 90) % 360, angle: 0 })
  }

  function straighten() {
    const next = autoStraighten(img, {
      rotate: crop.rotate,
      angle: 0,
      flipH: false,
      flipV: false,
      crop: null,
      brightness: 0,
      contrast: 0,
    })
    onChange({ ...crop, angle: next.angle })
  }

  function detect() {
    const rect = detectCardRect(img)
    onChange({ ...rect, rotate: 0, angle: 0 })
  }

  return (
    <div className="card-side">
      <div className="tool-row">
        <b>{label}</b>
        <button className="btn secondary small-btn" type="button" onClick={rotate}>
          Rotate
        </button>
        <button className="btn secondary small-btn" type="button" onClick={straighten}>
          Straighten
        </button>
        <button className="btn secondary small-btn" type="button" onClick={detect}>
          Auto detect
        </button>
      </div>
      <div className="crop-wrap" style={{ aspectRatio: `${dims.w} / ${dims.h}` }}>
        <canvas ref={canvasRef} className="editor-canvas" />
        <CropBox
          rect={crop}
          aspect={CARD_ASPECT}
          imageW={dims.w}
          imageH={dims.h}
          onChange={(rect) => onChange({ ...crop, ...rect })}
        />
      </div>
    </div>
  )
}

export default function CardEditor({ frontSrc, backSrc, initialCrops, title, onCancel, onApply }: Props) {
  const [frontImg, setFrontImg] = useState<HTMLImageElement | null>(null)
  const [backImg, setBackImg] = useState<HTMLImageElement | null>(null)
  const [crops, setCrops] = useState<CardCrops | null>(initialCrops ?? null)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const previewRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    let alive = true
    Promise.all([loadImage(frontSrc), loadImage(backSrc)])
      .then(([f, b]) => {
        if (!alive) return
        setFrontImg(f)
        setBackImg(b)
      })
      .catch((e: unknown) => {
        if (alive) setLoadError(e instanceof Error ? e.message : 'Could not load the card photos.')
      })
    return () => {
      alive = false
    }
  }, [frontSrc, backSrc])

  // Detect the card box as soon as both photos are ready.
  useEffect(() => {
    if (!frontImg || !backImg || crops) return
    const front = detectCardRect(frontImg)
    const back = detectCardRect(backImg)
    setCrops({
      front: { ...front, rotate: 0, angle: 0 },
      back: { ...back, rotate: 0, angle: 0 },
    })
  }, [frontImg, backImg, crops])

  // Show the A4 card page preview.
  useEffect(() => {
    if (!frontImg || !backImg || !crops || !previewRef.current) return
    const full = composeCardA4(frontImg, crops.front, backImg, crops.back)
    const canvas = previewRef.current
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const scale = 420 / full.width
    canvas.width = 420
    canvas.height = Math.round(full.height * scale)
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(full, 0, 0, canvas.width, canvas.height)
  }, [frontImg, backImg, crops])

  async function apply() {
    if (!frontImg || !backImg || !crops || busy) return
    setBusy(true)
    setError('')
    try {
      const full = composeCardA4(frontImg, crops.front, backImg, crops.back)
      const blob = await canvasToBlob(full, 'image/jpeg', 0.92)
      await onApply(blob, crops)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not make the card page.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-back" role="dialog" aria-modal="true" aria-label={title || 'ID card'}>
      <div className="modal-card">
        <div className="modal-head">
          <h2>{title || 'ID card print mode'}</h2>
          <button className="btn secondary small-btn" type="button" onClick={onCancel} disabled={busy}>
            Close
          </button>
        </div>
        {loadError && <p className="alert error">{loadError}</p>}
        {error && <p className="alert error">{error}</p>}
        {frontImg && backImg && crops && (
          <>
            <div className="card-sides">
              <CardSide
                label="Front"
                img={frontImg}
                crop={crops.front}
                onChange={(next) => setCrops({ ...crops, front: next })}
              />
              <CardSide
                label="Back"
                img={backImg}
                crop={crops.back}
                onChange={(next) => setCrops({ ...crops, back: next })}
              />
            </div>
            <p className="small muted">
              Drag each crop box to the card edge. Both sides go on one A4 page at real size (85.6 x 54 mm) with cut marks.
            </p>
            <div className="card-preview-wrap">
              <canvas ref={previewRef} className="card-preview" />
            </div>
          </>
        )}
        <div className="row" style={{ justifyContent: 'flex-end', marginTop: 10 }}>
          <button className="btn secondary" type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className="btn" type="button" onClick={apply} disabled={!frontImg || !backImg || !crops || busy}>
            {busy ? 'Saving...' : 'Use card page'}
          </button>
        </div>
      </div>
    </div>
  )
}
