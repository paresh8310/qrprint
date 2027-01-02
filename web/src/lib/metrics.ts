type Timing = { name: string; ms: number }

const MAX_SAMPLES = 500
const samples: Timing[] = []

// Store the last API call times so the admin page can show P50 and P95.
export function recordTiming(name: string, ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return
  samples.push({ name, ms })
  if (samples.length > MAX_SAMPLES) samples.shift()
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[index] * 10) / 10
}

export function timingSummary(): { count: number; p50: number; p95: number; max: number } {
  const values = samples.map((s) => s.ms)
  return {
    count: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: values.length ? Math.round(Math.max(...values) * 10) / 10 : 0,
  }
}
