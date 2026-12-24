/** 百分比税率（如 13 表示 13%）四舍五入到 4 位 */
export function normalizeTaxRatePercent(rate: number | null | undefined): number {
  const n = Number(rate)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round(n * 10000) / 10000
}

/** 按分计算：不含税 = round(含税 / (1 + 税率), 2)，税额 = 含税 − 不含税（符号随含税金额） */
export function splitTaxInclusive(grossYuan: number, ratePercent: number): { base: number; tax: number; rate: number } {
  const rate = normalizeTaxRatePercent(ratePercent)
  const grossCents = Math.round(Number(grossYuan) * 100)
  if (rate <= 0 || grossCents === 0) {
    return { base: grossCents / 100, tax: 0, rate }
  }
  const sign = grossCents < 0 ? -1 : 1
  const baseCents = sign * Math.round(Math.abs(grossCents) / (1 + rate / 100))
  return { base: baseCents / 100, tax: (grossCents - baseCents) / 100, rate }
}

/** 按分计算：税额 = round(不含税 × 税率, 2) */
export function calcTaxFromBase(baseYuan: number, ratePercent: number): number {
  const rate = normalizeTaxRatePercent(ratePercent)
  const baseCents = Math.round(Number(baseYuan) * 100)
  if (rate <= 0 || baseCents === 0) return 0
  return (Math.sign(baseCents) * Math.round(Math.abs(baseCents) * rate / 100)) / 100
}
