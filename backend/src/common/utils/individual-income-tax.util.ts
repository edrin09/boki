import { fromCents, toCents } from './money.util'

/** 居民个人工资薪金累计预扣预缴税率表（年度累计应纳税所得额） */
export interface IitBracket {
  /** 累计应纳税所得额上限（含），最后一级为 Infinity */
  limit: number
  rate: number
  quickDeduction: number
}

export const CUMULATIVE_IIT_BRACKETS: IitBracket[] = [
  { limit: 36000, rate: 0.03, quickDeduction: 0 },
  { limit: 144000, rate: 0.1, quickDeduction: 2520 },
  { limit: 300000, rate: 0.2, quickDeduction: 16920 },
  { limit: 420000, rate: 0.25, quickDeduction: 31920 },
  { limit: 660000, rate: 0.3, quickDeduction: 52920 },
  { limit: 960000, rate: 0.35, quickDeduction: 85920 },
  { limit: Infinity, rate: 0.45, quickDeduction: 181920 },
]

/** 按累计应纳税所得额计算累计应预扣税额（元，保留两位小数）；所得额 <= 0 时为 0 */
export function calcCumulativeTax(cumTaxableIncomeYuan: number): number {
  const taxableCents = Math.max(0, toCents(cumTaxableIncomeYuan))
  if (taxableCents <= 0) return 0
  const taxable = fromCents(taxableCents)
  const bracket =
    CUMULATIVE_IIT_BRACKETS.find((b) => taxable <= b.limit) ??
    CUMULATIVE_IIT_BRACKETS[CUMULATIVE_IIT_BRACKETS.length - 1]
  return fromCents(Math.max(0, Math.round((taxable * bracket.rate - bracket.quickDeduction) * 100)))
}

/** 本月应预扣税额 = max(0, 累计应纳税额 - 累计已预扣税额) */
export function calcCurrentWithholding(cumTaxYuan: number, cumTaxPaidYuan: number): number {
  return fromCents(Math.max(0, toCents(cumTaxYuan) - toCents(cumTaxPaidYuan)))
}
