export function clamp(val: number, lo: number, hi: number): number {
  return val < lo ? lo : val > hi ? hi : val
}

export function round1(val: number): number {
  return Math.round(val * 10) / 10
}

export function round2(val: number): number {
  return Math.round(val * 100) / 100
}

export function round3(val: number): number {
  return Math.round(val * 1000) / 1000
}
