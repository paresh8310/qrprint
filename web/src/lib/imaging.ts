// Free canvas-based image tools for QRPrint.
// No paid service or external library is used.

export type CropRect = { x: number; y: number; w: number; h: number }

export type ImageEdits = {
  rotate: number // 0, 90, 180, 270
  angle: number // small straighten angle in degrees
  flipH: boolean
  flipV: boolean
  crop: CropRect | null // normalized box on the rotated/flipped image
  brightness: number // -100 to 100
  contrast: number // -100 to 100
}

export type CardCrop = CropRect & {
  rotate: number
  angle: number
}

export type CardCrops = { front: CardCrop; back: CardCrop }

export const CARD_ASPECT = 85.6 / 54
export const CARD_MM = { w: 85.6, h: 54 }

export const DEFAULT_EDITS: ImageEdits = {
  rotate: 0,
  angle: 0,
  flipH: false,
  flipV: false,
  crop: null,
  brightness: 0,
  contrast: 0,
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function fullRect(): CropRect {
  return { x: 0, y: 0, w: 1, h: 1 }
}

export function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('Could not load the image.'))
    img.src = src
  })
}

function baseSize(img: HTMLImageElement, rotate: number): { w: number; h: number } {
  const r = ((rotate % 360) + 360) % 360
  return r === 90 || r === 270 ? { w: img.naturalHeight, h: img.naturalWidth } : { w: img.naturalWidth, h: img.naturalHeight }
}

// Draw the image after rotate, flip and small straighten. Keeps the full frame.
export function drawBase(
  img: HTMLImageElement,
  rotate: number,
  angle: number,
  flipH: boolean,
  flipV: boolean,
  maxDim: number,
): HTMLCanvasElement {
  const { w, h } = baseSize(img, rotate)
  const rad = (angle * Math.PI) / 180
  const bw = Math.abs(w * Math.cos(rad)) + Math.abs(h * Math.sin(rad))
  const bh = Math.abs(w * Math.sin(rad)) + Math.abs(h * Math.cos(rad))
  const scale = Math.min(1, maxDim / Math.max(bw, bh))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(bw * scale))
  canvas.height = Math.max(1, Math.round(bh * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Could not draw the image.')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.translate(canvas.width / 2, canvas.height / 2)
  ctx.scale(scale, scale)
  ctx.rotate(rad)
  ctx.rotate((rotate * Math.PI) / 180)
  ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1)
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2)
  return canvas
}

function cropCanvas(source: HTMLCanvasElement, rect: CropRect | null): HTMLCanvasElement {
  if (!rect) return source
  const sx = clamp(rect.x, 0, 1) * source.width
  const sy = clamp(rect.y, 0, 1) * source.height
  const sw = Math.max(1, clamp(rect.w, 0.01, 1 - clamp(rect.x, 0, 1)) * source.width)
  const sh = Math.max(1, clamp(rect.h, 0.01, 1 - clamp(rect.y, 0, 1)) * source.height)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(sw))
  canvas.height = Math.max(1, Math.round(sh))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Could not crop the image.')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height)
  return canvas
}

function applyTone(canvas: HTMLCanvasElement, brightness: number, contrast: number): void {
  if (brightness === 0 && contrast === 0) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const pixels = data.data
  const b = brightness * 2.55
  const c = 1 + contrast / 100
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = clamp((pixels[i] - 128) * c + 128 + b, 0, 255)
    pixels[i + 1] = clamp((pixels[i + 1] - 128) * c + 128 + b, 0, 255)
    pixels[i + 2] = clamp((pixels[i + 2] - 128) * c + 128 + b, 0, 255)
  }
  ctx.putImageData(data, 0, 0)
}

// Render the edited image to a canvas. maxDim caps the output size.
export function drawEdited(img: HTMLImageElement, edits: ImageEdits, maxDim = 2400): HTMLCanvasElement {
  const base = drawBase(img, edits.rotate, edits.angle, edits.flipH, edits.flipV, maxDim * 2)
  const cropped = cropCanvas(base, edits.crop)
  let out = cropped
  if (Math.max(cropped.width, cropped.height) > maxDim) {
    const scale = maxDim / Math.max(cropped.width, cropped.height)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(cropped.width * scale))
    canvas.height = Math.max(1, Math.round(cropped.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Could not draw the image.')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(cropped, 0, 0, canvas.width, canvas.height)
    out = canvas
  }
  applyTone(out, edits.brightness, edits.contrast)
  return out
}

export function canvasToBlob(canvas: HTMLCanvasElement, type = 'image/jpeg', quality = 0.9): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob)
        else reject(new Error('Could not save the image.'))
      },
      type,
      quality,
    )
  })
}

// Estimate brightness and contrast that make an image look clearer.
export function autoEnhance(img: HTMLImageElement, edits: ImageEdits): ImageEdits {
  const base = { ...edits, brightness: 0, contrast: 0 }
  const canvas = drawEdited(img, base, 240)
  const ctx = canvas.getContext('2d')
  if (!ctx) return edits
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
  let sum = 0
  let sumSq = 0
  let n = 0
  for (let i = 0; i < data.length; i += 16) {
    const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]
    sum += luma
    sumSq += luma * luma
    n += 1
  }
  if (n === 0) return edits
  const mean = sum / n
  const std = Math.sqrt(Math.max(0, sumSq / n - mean * mean))
  const factor = clamp(62 / Math.max(std, 12), 0.85, 2.2)
  const contrast = Math.round(clamp((factor - 1) * 100, -50, 100))
  const newMean = (mean - 128) * factor + 128
  const brightness = Math.round(clamp((128 - newMean) / 2.55, -60, 60))
  return { ...edits, brightness, contrast }
}

// Find the small angle that best lines up text and edges.
export function autoStraighten(img: HTMLImageElement, edits: ImageEdits): ImageEdits {
  const size = 200
  const base = drawBase(img, edits.rotate, 0, edits.flipH, edits.flipV, size)
  const canvas = document.createElement('canvas')
  canvas.width = base.width
  canvas.height = base.height
  const scoreAt = (angle: number): number => {
    const ctx = canvas.getContext('2d')
    if (!ctx) return 0
    ctx.save()
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.translate(canvas.width / 2, canvas.height / 2)
    ctx.rotate((angle * Math.PI) / 180)
    ctx.drawImage(base, -base.width / 2, -base.height / 2)
    ctx.restore()
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    let total = 0
    let totalSq = 0
    for (let y = 0; y < canvas.height; y++) {
      let row = 0
      for (let x = 0; x < canvas.width; x++) {
        const i = (y * canvas.width + x) * 4
        row += 255 - (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2])
      }
      total += row
      totalSq += row * row
    }
    const count = canvas.width * canvas.height
    const mean = total / count
    return totalSq / canvas.height - (mean * mean * canvas.width) / canvas.height
  }
  let best = 0
  let bestScore = -1
  for (let a = -8; a <= 8; a += 1) {
    const score = scoreAt(a)
    if (score > bestScore) {
      bestScore = score
      best = a
    }
  }
  for (let a = best - 0.75; a <= best + 0.75; a += 0.25) {
    const score = scoreAt(a)
    if (score > bestScore) {
      bestScore = score
      best = a
    }
  }
  return { ...edits, angle: Math.round(best * 4) / 4 }
}

// Rotate a normalized crop box when the image turns 90 degrees clockwise.
export function rotateCrop90(rect: CropRect): CropRect {
  return { x: 1 - (rect.y + rect.h), y: rect.x, w: rect.h, h: rect.w }
}

function centeredCardRect(pixelW: number, pixelH: number): CropRect {
  let w = 0.86
  let h = (w * pixelW) / (CARD_ASPECT * pixelH)
  if (h > 0.86) {
    h = 0.86
    w = (h * CARD_ASPECT * pixelH) / pixelW
  }
  return { x: (1 - w) / 2, y: (1 - h) / 2, w, h }
}

// Guess the card area from the photo background. Returns a normalized box.
export function detectCardRect(img: HTMLImageElement): CropRect {
  const maxDim = 360
  const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight))
  const w = Math.max(1, Math.round(img.naturalWidth * scale))
  const h = Math.max(1, Math.round(img.naturalHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return centeredCardRect(img.naturalWidth, img.naturalHeight)
  ctx.drawImage(img, 0, 0, w, h)
  const data = ctx.getImageData(0, 0, w, h).data
  let br = 0
  let bg = 0
  let bb = 0
  let bn = 0
  const border = Math.max(1, Math.round(Math.min(w, h) * 0.03))
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x >= border && x < w - border && y >= border && y < h - border) continue
      const i = (y * w + x) * 4
      br += data[i]
      bg += data[i + 1]
      bb += data[i + 2]
      bn += 1
    }
  }
  br /= Math.max(1, bn)
  bg /= Math.max(1, bn)
  bb /= Math.max(1, bn)

  let minX = w
  let minY = h
  let maxX = -1
  let maxY = -1
  let count = 0
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const diff = Math.abs(data[i] - br) + Math.abs(data[i + 1] - bg) + Math.abs(data[i + 2] - bb)
      if (diff > 55) {
        count += 1
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  const area = (maxX - minX + 1) * (maxY - minY + 1)
  if (maxX < 0 || count < w * h * 0.02 || area < w * h * 0.05 || area > w * h * 0.97) {
    return centeredCardRect(img.naturalWidth, img.naturalHeight)
  }
  const pad = 0.01
  const x0 = clamp(minX / w - pad, 0, 1)
  const y0 = clamp(minY / h - pad, 0, 1)
  const x1 = clamp((maxX + 1) / w + pad, 0, 1)
  const y1 = clamp((maxY + 1) / h + pad, 0, 1)
  return { x: x0, y: y0, w: Math.max(0.05, x1 - x0), h: Math.max(0.05, y1 - y0) }
}

function drawCardSide(
  img: HTMLImageElement,
  crop: CardCrop,
  targetW: number,
  targetH: number,
): HTMLCanvasElement {
  const base = drawBase(img, crop.rotate, crop.angle, false, false, 2400)
  const cropped = cropCanvas(base, { x: crop.x, y: crop.y, w: crop.w, h: crop.h })
  const canvas = document.createElement('canvas')
  canvas.width = targetW
  canvas.height = targetH
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Could not draw the card.')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  // Fit the card fully inside the target box.
  const scale = Math.min(targetW / cropped.width, targetH / cropped.height)
  const dw = cropped.width * scale
  const dh = cropped.height * scale
  ctx.drawImage(cropped, (targetW - dw) / 2, (targetH - dh) / 2, dw, dh)
  return canvas
}

export const A4_PX = { w: 1240, h: 1754 } // A4 at 150 dpi
export const CARD_PX = {
  w: Math.round((CARD_MM.w / 25.4) * 150), // 506 px
  h: Math.round((CARD_MM.h / 25.4) * 150), // 319 px
}

// Lay front and back on one A4 page at real card size, with cut marks.
export function composeCardA4(frontImg: HTMLImageElement, frontCrop: CardCrop, backImg: HTMLImageElement, backCrop: CardCrop): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = A4_PX.w
  canvas.height = A4_PX.h
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Could not draw the card page.')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const cw = CARD_PX.w
  const ch = CARD_PX.h
  const x = Math.round((A4_PX.w - cw) / 2)
  const ys = [500, 920]
  const sides = [
    drawCardSide(frontImg, frontCrop, cw, ch),
    drawCardSide(backImg, backCrop, cw, ch),
  ]
  const mark = 26
  ctx.strokeStyle = '#111111'
  ctx.lineWidth = 2
  ys.forEach((y, index) => {
    ctx.drawImage(sides[index], x, y, cw, ch)
    // Cut outline (dashed) and corner crop marks.
    ctx.setLineDash([8, 6])
    ctx.strokeRect(x, y, cw, ch)
    ctx.setLineDash([])
    const corners: Array<[number, number, number, number]> = [
      [x, y, -1, -1],
      [x + cw, y, 1, -1],
      [x, y + ch, -1, 1],
      [x + cw, y + ch, 1, 1],
    ]
    for (const [cx, cy, dx, dy] of corners) {
      ctx.beginPath()
      ctx.moveTo(cx + dx * mark, cy)
      ctx.lineTo(cx, cy)
      ctx.lineTo(cx, cy + dy * mark)
      ctx.stroke()
    }
  })
  ctx.fillStyle = '#333333'
  ctx.font = '20px system-ui, sans-serif'
  ctx.textAlign = 'center'
  ctx.fillText('ID card at real size 85.6 x 54 mm. Cut on the dashed line.', A4_PX.w / 2, 430)
  return canvas
}

// Parse a page range like '1-3' or '1-2,5' into page numbers. Empty or 'all' means all pages.
export function parsePageRange(range: string, total: number): number[] | null {
  const value = range.trim().toLowerCase()
  if (total < 1) return []
  if (!value || value === 'all') {
    return Array.from({ length: total }, (_, i) => i + 1)
  }
  if (value.length > 200 || !/^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$/.test(value)) return null
  const seen = new Set<number>()
  for (const part of value.split(',')) {
    let a: number
    let b: number
    if (part.includes('-')) {
      const [left, right] = part.split('-')
      a = Number(left)
      b = Number(right)
    } else {
      a = Number(part)
      b = a
    }
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a || b > total) return null
    for (let i = a; i <= b; i++) seen.add(i)
  }
  return seen.size ? [...seen].sort((x, y) => x - y) : null
}
