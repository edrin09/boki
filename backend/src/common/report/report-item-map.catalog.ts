import type { EntityManager } from 'typeorm'
import { ReportItemMap } from '../../entities/report-item-map.entity'

export type ReportCode = 'profit-loss' | 'cash-flow'
export type CashFlowCategory = 'operating' | 'investing' | 'financing'
export type CashFlowDirection = 'inflow' | 'outflow'

export interface ProfitItemDef {
  itemCode: string
  title: string
  /** plus 加项 / minus 减项 / neutral 小计或收入项（仅展示，不计入净额符号） */
  sign: 'plus' | 'minus' | 'neutral'
}

export interface CashFlowItemDef {
  itemCode: string
  title: string
  category: CashFlowCategory
  direction: CashFlowDirection
}

/** 利润表项目清单（RP-03：按项目配置科目映射，未映射的一级损益科目单列拦截出表） */
export const PROFIT_ITEM_CATALOG: ProfitItemDef[] = [
  { itemCode: 'revenue', title: '一、营业收入', sign: 'neutral' },
  { itemCode: 'operatingCost', title: '减：营业成本', sign: 'minus' },
  { itemCode: 'taxAndSurcharge', title: '减：税金及附加', sign: 'minus' },
  { itemCode: 'sellingExpense', title: '减：销售费用', sign: 'minus' },
  { itemCode: 'adminExpense', title: '减：管理费用', sign: 'minus' },
  { itemCode: 'rdExpense', title: '减：研发费用', sign: 'minus' },
  { itemCode: 'financialExpense', title: '减：财务费用', sign: 'minus' },
  { itemCode: 'otherIncome', title: '加：其他收益', sign: 'plus' },
  { itemCode: 'investmentIncome', title: '加：投资收益', sign: 'plus' },
  { itemCode: 'assetDisposalIncome', title: '加：资产处置收益', sign: 'plus' },
  { itemCode: 'creditImpairmentLoss', title: '减：信用减值损失', sign: 'minus' },
  { itemCode: 'assetImpairmentLoss', title: '减：资产减值损失', sign: 'minus' },
  { itemCode: 'nonOperatingIncome', title: '加：营业外收入', sign: 'plus' },
  { itemCode: 'nonOperatingExpense', title: '减：营业外支出', sign: 'minus' },
  { itemCode: 'incomeTax', title: '减：所得税费用', sign: 'minus' },
]

/** 现金流量表项目清单（RP-04/RP-06 直接法项目） */
export const CASH_FLOW_ITEM_CATALOG: CashFlowItemDef[] = [
  // 经营活动
  { itemCode: 'sales_cash', title: '销售商品、提供劳务收到的现金', category: 'operating', direction: 'inflow' },
  { itemCode: 'tax_refund', title: '收到的税费返还', category: 'operating', direction: 'inflow' },
  { itemCode: 'other_operating_inflow', title: '收到其他与经营活动有关的现金', category: 'operating', direction: 'inflow' },
  { itemCode: 'purchase_pay', title: '购买商品、接受劳务支付的现金', category: 'operating', direction: 'outflow' },
  { itemCode: 'employee_pay', title: '支付给职工以及为职工支付的现金', category: 'operating', direction: 'outflow' },
  { itemCode: 'tax_pay', title: '支付的各项税费', category: 'operating', direction: 'outflow' },
  { itemCode: 'other_operating_outflow', title: '支付其他与经营活动有关的现金', category: 'operating', direction: 'outflow' },
  // 投资活动
  { itemCode: 'recover_investment', title: '收回投资收到的现金', category: 'investing', direction: 'inflow' },
  { itemCode: 'investment_income_cash', title: '取得投资收益收到的现金', category: 'investing', direction: 'inflow' },
  { itemCode: 'disposal_assets', title: '处置固定资产、无形资产和其他长期资产收回的现金净额', category: 'investing', direction: 'inflow' },
  { itemCode: 'other_investing_inflow', title: '收到其他与投资活动有关的现金', category: 'investing', direction: 'inflow' },
  { itemCode: 'purchase_assets', title: '购建固定资产、无形资产和其他长期资产支付的现金', category: 'investing', direction: 'outflow' },
  { itemCode: 'investment_pay', title: '投资支付的现金', category: 'investing', direction: 'outflow' },
  { itemCode: 'other_investing_outflow', title: '支付其他与投资活动有关的现金', category: 'investing', direction: 'outflow' },
  // 筹资活动
  { itemCode: 'borrow_in', title: '取得借款收到的现金', category: 'financing', direction: 'inflow' },
  { itemCode: 'capital_in', title: '吸收投资收到的现金', category: 'financing', direction: 'inflow' },
  { itemCode: 'other_financing_inflow', title: '收到其他与筹资活动有关的现金', category: 'financing', direction: 'inflow' },
  { itemCode: 'repay_debt', title: '偿还债务支付的现金', category: 'financing', direction: 'outflow' },
  { itemCode: 'dividend_interest', title: '分配股利、利润或偿付利息支付的现金', category: 'financing', direction: 'outflow' },
  { itemCode: 'other_financing_outflow', title: '支付其他与筹资活动有关的现金', category: 'financing', direction: 'outflow' },
]

export const CASH_FLOW_CATEGORY_TITLES: Record<CashFlowCategory, string> = {
  operating: '经营活动',
  investing: '投资活动',
  financing: '筹资活动',
}

export const CASH_FLOW_CATEGORY_KEYS: CashFlowCategory[] = ['operating', 'investing', 'financing']

export interface ReportItemMapDefault {
  reportCode: ReportCode
  itemCode: string
  accountCodePrefix: string
}

const pl = (itemCode: string, prefixes: string[]): ReportItemMapDefault[] =>
  prefixes.map((accountCodePrefix) => ({ reportCode: 'profit-loss', itemCode, accountCodePrefix }))
const cf = (itemCode: string, prefixes: string[]): ReportItemMapDefault[] =>
  prefixes.map((accountCodePrefix) => ({ reportCode: 'cash-flow', itemCode, accountCodePrefix }))

/**
 * 默认映射（按新准则口径）
 * - 成本类 4001/4002/4101 归经营活动（购买商品、接受劳务支付的现金）；
 * - 3001/3002/2701/2711/2231/2232/3101 归筹资活动；
 * - 1101/1601/1606/1701/1702/1801 归投资活动。
 */
export const REPORT_ITEM_DEFAULTS: ReportItemMapDefault[] = [
  ...pl('revenue', ['6001', '6051']),
  ...pl('operatingCost', ['6401']),
  ...pl('taxAndSurcharge', ['6301']),
  ...pl('sellingExpense', ['6601']),
  ...pl('adminExpense', ['6602']),
  ...pl('rdExpense', ['6603']),
  ...pl('financialExpense', ['6701']),
  ...pl('otherIncome', ['6117']),
  ...pl('investmentIncome', ['6111']),
  ...pl('assetDisposalIncome', ['6115']),
  ...pl('creditImpairmentLoss', ['6702']),
  ...pl('assetImpairmentLoss', ['6703']),
  ...pl('nonOperatingIncome', ['6201']),
  ...pl('nonOperatingExpense', ['6801']),
  ...pl('incomeTax', ['6901']),
  // ===== 经营活动 =====
  ...cf('sales_cash', ['6001', '6051', '1121', '1122', '2203']),
  ...cf('tax_refund', ['2221']),
  ...cf('other_operating_inflow', ['6201', '2241', '2242', '1221']),
  ...cf('purchase_pay', ['6401', '4001', '4002', '4101', '1401', '1402', '1403', '1404', '1405', '1407', '1408', '1411', '2201', '2202', '1123']),
  ...cf('employee_pay', ['2211']),
  ...cf('tax_pay', ['2221', '6301', '6901']),
  ...cf('other_operating_outflow', ['6601', '6602', '6603', '6801', '1221']),
  // ===== 投资活动 =====
  ...cf('recover_investment', ['1101']),
  ...cf('investment_income_cash', ['1131', '1132', '6111']),
  ...cf('disposal_assets', ['1601', '1602', '1603', '1606', '1701', '1702', '1801', '6115']),
  ...cf('purchase_assets', ['1601', '1603', '1606', '1701', '1702', '1801']),
  ...cf('investment_pay', ['1101']),
  // ===== 筹资活动 =====（3001/3002/2701/2711/2231/2232/3101 归筹资）
  ...cf('borrow_in', ['2001', '2501', '2701']),
  ...cf('capital_in', ['3001', '3002', '3101']),
  ...cf('other_financing_inflow', ['2711', '2231', '2232']),
  ...cf('repay_debt', ['2001', '2501', '2701', '2711']),
  ...cf('dividend_interest', ['2231', '2232', '6701']),
  ...cf('other_financing_outflow', ['3001', '3002', '3101']),
]

/** 科目编码前缀：4 位一级编码，可带 . 分级（如 6701.01） */
export function isValidAccountCodePrefix(prefix: string): boolean {
  return /^\d{4}(\.[0-9]{1,4})*$/.test(prefix)
}

export function getProfitItem(itemCode: string): ProfitItemDef | undefined {
  return PROFIT_ITEM_CATALOG.find((i) => i.itemCode === itemCode)
}

export function getCashFlowItem(itemCode: string): CashFlowItemDef | undefined {
  return CASH_FLOW_ITEM_CATALOG.find((i) => i.itemCode === itemCode)
}

export function isValidReportItem(reportCode: string, itemCode: string): boolean {
  if (reportCode === 'profit-loss') return !!getProfitItem(itemCode)
  if (reportCode === 'cash-flow') return !!getCashFlowItem(itemCode)
  return false
}

export function isPrefixMatch(accountCode: string, prefix: string): boolean {
  return accountCode === prefix || accountCode.startsWith(prefix + '.') || accountCode.startsWith(prefix)
}

/** 为指定公司补齐默认映射（幂等，仅插入缺失项） */
export async function seedDefaultReportItemMaps(manager: EntityManager, companyId: string): Promise<number> {
  const repo = manager.getRepository(ReportItemMap)
  const existing = await repo.find({ where: { companyId } })
  const seen = new Set(existing.map((r) => r.reportCode + '|' + r.itemCode + '|' + r.accountCodePrefix))
  const toInsert: Partial<ReportItemMap>[] = []
  for (const d of REPORT_ITEM_DEFAULTS) {
    const key = d.reportCode + '|' + d.itemCode + '|' + d.accountCodePrefix
    if (seen.has(key)) continue
    seen.add(key)
    toInsert.push({ companyId, reportCode: d.reportCode, itemCode: d.itemCode, accountCodePrefix: d.accountCodePrefix })
  }
  if (toInsert.length) await repo.save(repo.create(toInsert))
  return toInsert.length
}
