import { BadRequestException, Injectable } from '@nestjs/common'
import { In } from 'typeorm'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { Account } from '../../entities/account.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { Receipt } from '../../entities/receipt.entity'
import { Partner } from '../../entities/partner.entity'
import { Payroll, ExpenseClaim, Loan } from '../../entities/hr.entity'
import { FixedExpense, FixedExpenseLog } from '../../entities/fixed-expense.entity'
import { BalanceDirection, ReceiptStatus, VoucherSource, VoucherStatus } from '../../common/enums'
import { toCents, fromCents } from '../../common/utils/money.util'
import {
  addPeriod,
  currentPeriod,
  periodEndDate,
  periodStartDate,
  periodToYear,
} from '../../common/utils/date.util'
import { BooksService } from '../books/books.service'
import { AuxValueService } from '../auxiliary/aux-value.service'
import { ReportItemMap } from '../../entities/report-item-map.entity'
import {
  CASH_FLOW_CATEGORY_KEYS,
  CASH_FLOW_CATEGORY_TITLES,
  CASH_FLOW_ITEM_CATALOG,
  getCashFlowItem,
  isPrefixMatch,
  isValidAccountCodePrefix,
  type CashFlowCategory,
  type CashFlowDirection,
  type CashFlowItemDef,
} from '../../common/report/report-item-map.catalog'
import { ReportsService } from './reports.service'
import type { ReportQueryDto } from './dto/report.dto'

/** 现金流量三大分类 */
type CashCategoryKey = 'operating' | 'investing' | 'financing'

/** 旧口径兜底分类：仅用于未映射/方向不一致的对方科目，同时产生「分类异常」提示，正式分类以 fin_report_item_map 配置为准 */
const LEGACY_INVESTING_PREFIXES = ['1511', '1601', '1604', '1701', '1501', '1101', '1521', '1512', '1602', '1603']
const LEGACY_FINANCING_CODES = ['2001', '2501', '4001', '4002', '4101', '2232', '2231']

/** 兜底归入的「其他」项目 */
const FALLBACK_ITEMS: Record<CashCategoryKey, Record<CashFlowDirection, string>> = {
  operating: { inflow: 'other_operating_inflow', outflow: 'other_operating_outflow' },
  investing: { inflow: 'other_investing_inflow', outflow: 'other_investing_outflow' },
  financing: { inflow: 'other_financing_inflow', outflow: 'other_financing_outflow' },
}

/** 间接法调节表涉及的一级科目编码 */
const INVENTORY_CODES = ['1401', '1402', '1403', '1404', '1405', '1407', '1408', '1411', '4001', '4002', '4101']
const OPERATING_RECEIVABLE_CODES = ['1121', '1122', '1123', '1221']
const OPERATING_PAYABLE_CODES = ['2201', '2202', '2203', '2211', '2221', '2241', '2242', '2401']


/** 费用分析涉及的损益类费用科目一级编码 */
const EXPENSE_CODES = ['6401', '6301', '6601', '6602', '6603', '6701', '6801']

interface CategoryAgg {
  key: CashCategoryKey
  title: string
  inflow: number
  outflow: number
}

const emptyCategory = (key: CashCategoryKey, title: string): CategoryAgg => ({
  key,
  title,
  inflow: 0,
  outflow: 0,
})

interface CashFlowMappingRule {
  id: string
  itemCode: string
  accountCodePrefix: string
  item: CashFlowItemDef
}

interface DirectItemAgg {
  itemCode: string
  title: string
  category: CashFlowCategory
  direction: CashFlowDirection
  amountCents: number
  count: number
}

/** 现金流量表「分类异常」条目 */
interface CashFlowAnomaly {
  type: 'cash_account_mapped' | 'unmapped_account' | 'direction_mismatch' | 'voucher_imbalanced' | 'balance_mismatch' | 'reconciliation_mismatch' | 'net_profit_mismatch'
  severity: 'warn' | 'error'
  message: string
  voucherId?: string
  voucherNo?: string | number
  period?: number
  accountCode?: string
  accountName?: string
  amount?: number
  direction?: string
}

@Injectable()
export class AnalysisService {
  constructor(
    @InjectCompanyRepo(Account) private readonly accountRepo: CompanyScopedRepository<Account>,
    @InjectCompanyRepo(Voucher) private readonly voucherRepo: CompanyScopedRepository<Voucher>,
    @InjectCompanyRepo(VoucherEntry) private readonly entryRepo: CompanyScopedRepository<VoucherEntry>,
    @InjectCompanyRepo(Receipt) private readonly receiptRepo: CompanyScopedRepository<Receipt>,
    @InjectCompanyRepo(Partner) private readonly partnerRepo: CompanyScopedRepository<Partner>,
    @InjectCompanyRepo(Payroll) private readonly payrollRepo: CompanyScopedRepository<Payroll>,
    @InjectCompanyRepo(ExpenseClaim)
    private readonly expenseClaimRepo: CompanyScopedRepository<ExpenseClaim>,
    @InjectCompanyRepo(Loan) private readonly loanRepo: CompanyScopedRepository<Loan>,
    @InjectCompanyRepo(FixedExpense)
    private readonly fixedExpenseRepo: CompanyScopedRepository<FixedExpense>,
    @InjectCompanyRepo(FixedExpenseLog)
    private readonly fixedExpenseLogRepo: CompanyScopedRepository<FixedExpenseLog>,
    @InjectCompanyRepo(ReportItemMap)
    private readonly mapRepo: CompanyScopedRepository<ReportItemMap>,
    private readonly booksService: BooksService,
    private readonly reportsService: ReportsService,
    private readonly auxValue: AuxValueService,
  ) {}

  // ==================== P18.1 票据台账 ====================

  async receiptLedger(query: ReportQueryDto): Promise<any> {
    const endPeriod = query.endPeriod ?? currentPeriod()
    const startPeriod = query.startPeriod ?? endPeriod
    if (startPeriod > endPeriod) {
      return this.throwPeriodError()
    }
    const endOfEnd = periodEndDate(endPeriod)
    const startOfStart = periodStartDate(startPeriod)

    const qb = this.receiptRepo
      .createQueryBuilder('r')
      .where('r.status NOT IN (:...excluded)', {
        excluded: [ReceiptStatus.DUPLICATE, ReceiptStatus.FAILED],
      })
      .andWhere('(r.issueDate IS NULL OR r.issueDate >= :startDate)', { startDate: startOfStart })
      .andWhere('r.issueDate <= :endDate', { endDate: endOfEnd })

    if (query.receiptType) {
      qb.andWhere('r.receiptType = :receiptType', { receiptType: query.receiptType })
    }
    if (query.keyword) {
      qb.andWhere('(r.fileName LIKE :kw OR r.sellerName LIKE :kw OR r.buyerName LIKE :kw)', {
        kw: `%${query.keyword}%`,
      })
    }
    const rows = await qb.orderBy('r.issueDate', 'ASC').addOrderBy('r.createdAt', 'ASC').getMany()
    /** 按票据类型分组汇总 */
    const byType = new Map<
      string,
      { type: string; typeName: string; count: number; amount: number; taxAmount: number }
    >()
    let amount = 0
    let taxAmount = 0
    for (const r of rows) {
      const key = r.receiptType || 'unknown'
      const g = byType.get(key) ?? {
        type: key,
        typeName: r.receiptTypeName || '未识别',
        count: 0,
        amount: 0,
        taxAmount: 0,
      }
      g.count += 1
      g.amount = fromCents(toCents(g.amount) + toCents(r.amount ?? 0))
      g.taxAmount = fromCents(toCents(g.taxAmount) + toCents(r.taxAmount ?? 0))
      byType.set(key, g)
      amount = fromCents(toCents(amount) + toCents(r.amount ?? 0))
      taxAmount = fromCents(toCents(taxAmount) + toCents(r.taxAmount ?? 0))
    }
    return {
      title: '票据台账',
      period: { startPeriod, endPeriod },
      startDate: startOfStart,
      endDate: endOfEnd,
      summary: {
        count: rows.length,
        amount,
        taxAmount,
        byType: Array.from(byType.values()).sort((a, b) => b.amount - a.amount),
      },
      rows: rows.map((r) => ({
        id: r.id,
        fileName: r.fileName,
        receiptType: r.receiptType,
        receiptTypeName: r.receiptTypeName,
        issueDate: r.issueDate,
        amount: r.amount,
        taxAmount: r.taxAmount,
        invoiceNo: r.invoiceNo,
        sellerName: r.sellerName,
        buyerName: r.buyerName,
        status: r.status,
        statusLabel: this.receiptStatusLabel(r.status),
        voucherId: r.voucherId,
        confirmedAt: r.confirmedAt,
        rejectedAt: r.rejectedAt,
      })),
    }
  }

  // ==================== P18.2 现金流量表（RP-04 项目映射 / RP-06 直接法拆分与间接法调节） ====================
  async cashFlow(query: ReportQueryDto): Promise<any> {
    const endPeriod = query.endPeriod ?? currentPeriod()
    const startPeriod = query.startPeriod ?? endPeriod
    if (startPeriod > endPeriod) {
      return this.throwPeriodError()
    }
    const fiscalYear = query.fiscalYear ?? periodToYear(endPeriod)
    const includeUnapproved = query.includeUnapproved ?? false

    const accounts = await this.accountRepo.find()
    const accountMap = new Map(accounts.map((a) => [a.id, a]))
    const parentMap = new Map<string, string | null>()
    const codeMap = new Map<string, Account>()
    for (const a of accounts) {
      parentMap.set(a.id, a.parentId)
      if (!codeMap.has(a.code)) codeMap.set(a.code, a)
    }

    /** 科目自身或其祖先是否为现金/银行科目 */
    const isCashAccount = (accountId: string): boolean => {
      let cursor: string | null = accountId
      const guard = new Set<string>()
      while (cursor && !guard.has(cursor)) {
        guard.add(cursor)
        const acc = accountMap.get(cursor)
        if (!acc) return false
        if (acc.isCash || acc.isBank) return true
        cursor = parentMap.get(cursor) ?? null
      }
      return false
    }

    /** 旧口径分类：仅在科目未映射或方向不一致时兜底归类，并写入「分类异常」 */
    const legacyClassify = (code: string): CashCategoryKey => {
      for (const prefix of LEGACY_INVESTING_PREFIXES) {
        if (code.startsWith(prefix)) return 'investing'
      }
      for (const codeOf of LEGACY_FINANCING_CODES) {
        if (code.startsWith(codeOf)) return 'financing'
      }
      return 'operating'
    }

    const anomalies: CashFlowAnomaly[] = []

    // RP-04：现金流量项目 ↔ 科目配置映射（按科目前缀长度倒序优先匹配）
    const rawMaps = await this.mapRepo.find({ where: { reportCode: 'cash-flow' } })
    const rules: CashFlowMappingRule[] = []
    for (const m of rawMaps) {
      const item = getCashFlowItem(m.itemCode)
      if (!item || !isValidAccountCodePrefix(m.accountCodePrefix)) continue
      rules.push({
        id: m.id,
        itemCode: m.itemCode,
        accountCodePrefix: m.accountCodePrefix,
        item,
      })
    }
    rules.sort((a, b) => b.accountCodePrefix.length - a.accountCodePrefix.length)

    // 分类异常：现金/银行科目不应映射进现金流量项目（现金科目本身不参与）
    const flagCashMapped = new Set<string>()
    for (const rule of rules) {
      for (const a of accounts) {
        if (!isCashAccount(a.id)) continue
        if (!isPrefixMatch(a.code, rule.accountCodePrefix)) continue
        const key = rule.id + '|' + a.id
        if (flagCashMapped.has(key)) continue
        flagCashMapped.add(key)
        anomalies.push({
          type: 'cash_account_mapped',
          severity: 'warn',
          accountCode: a.code,
          accountName: a.name,
          message: `现金/银行科目 ${a.code} ${a.name} 被映射到“${rule.item.title}”；现金科目本身不参与现金流量项目，请调整映射。`,
        })
      }
    }

    const itemAgg = new Map<string, DirectItemAgg>()
    for (const def of CASH_FLOW_ITEM_CATALOG) {
      itemAgg.set(def.itemCode, {
        itemCode: def.itemCode,
        title: def.title,
        category: def.category,
        direction: def.direction,
        amountCents: 0,
        count: 0,
      })
    }
    const addToItem = (itemCode: string, absCents: number): void => {
      const agg = itemAgg.get(itemCode)
      if (!agg) return
      agg.amountCents += absCents
      agg.count += 1
    }

    // 已记账凭证（未审核凭证仅在 includeUnapproved 时纳入），排除结转凭证
    const voucherQb = this.voucherRepo
      .createQueryBuilder('v')
      .where('v.period >= :startPeriod AND v.period <= :endPeriod', { startPeriod, endPeriod })
      .andWhere('(v.sourceType IS NULL OR v.sourceType != :closing)', { closing: VoucherSource.CLOSING })
      .andWhere('v.deleted_at IS NULL')
    if (!includeUnapproved) {
      voucherQb.andWhere('v.status = :status', { status: VoucherStatus.POSTED })
    } else {
      voucherQb.andWhere('v.status IN (:...statuses)', {
        statuses: [VoucherStatus.POSTED, VoucherStatus.APPROVED, VoucherStatus.DRAFT],
      })
    }
    const vouchers = await voucherQb.orderBy('v.voucherDate', 'ASC').addOrderBy('v.voucherNo', 'ASC').getMany()

    const detail: any[] = []
    if (vouchers.length) {
      const entries = await this.entryRepo
        .createQueryBuilder('e')
        .where('e.voucherId IN (:...ids)', { ids: vouchers.map((v) => v.id) })
        .orderBy('e.sort', 'ASC')
        .getMany()

      const byVoucher = new Map<string, VoucherEntry[]>()
      for (const e of entries) {
        const arr = byVoucher.get(e.voucherId) ?? []
        arr.push(e)
        byVoucher.set(e.voucherId, arr)
      }

      for (const v of vouchers) {
        const es = byVoucher.get(v.id) ?? []
        if (!es.length) continue
        const balanceCents = es.reduce((acc, e) => acc + toCents(e.debit) - toCents(e.credit), 0)
        const voucherLabel = `${v.word || ''}${v.voucherNo || ''}`
        if (balanceCents !== 0) {
          anomalies.push({
            type: 'voucher_imbalanced',
            severity: 'error',
            voucherId: v.id,
            voucherNo: v.voucherNo,
            period: v.period,
            amount: fromCents(Math.abs(balanceCents)),
            message: `凭证 ${voucherLabel} 借贷不平衡（差额 ${fromCents(Math.abs(balanceCents))} 元），已跳过其现金流量分类。`,
          })
          continue
        }
        const cashEntries = es.filter((e) => isCashAccount(e.accountId))
        if (!cashEntries.length) continue
        const cashMoved = cashEntries.some((e) => toCents(e.debit) !== 0 || toCents(e.credit) !== 0)
        if (!cashMoved) continue

        // 逐条对方（非现金）分录按「现金流量净额 = 贷方 − 借方」归类
        const voucherItems: {
          direction: CashFlowDirection
          category: CashFlowCategory
          itemCode: string
          itemTitle: string
          cents: number
        }[] = []
        for (const e of es) {
          if (isCashAccount(e.accountId)) continue
          const flowCents = toCents(e.credit) - toCents(e.debit)
          if (flowCents === 0) continue
          const direction: CashFlowDirection = flowCents > 0 ? 'inflow' : 'outflow'
          const absCents = Math.abs(flowCents)
          const code = e.accountCode || ''
          const acc = accountMap.get(e.accountId) ?? codeMap.get(code)
          const accName = e.accountName || acc?.name || code
          const matchedRules = rules.filter((r) => isPrefixMatch(code, r.accountCodePrefix))
          let chosen = matchedRules.find((r) => r.item.direction === direction)
          if (!chosen) {
            const legacy = legacyClassify(code)
            const fallbackCode = FALLBACK_ITEMS[legacy][direction]
            const fallbackItem = getCashFlowItem(fallbackCode)
            if (!fallbackItem) continue
            if (matchedRules.length > 0) {
              const titles = Array.from(new Set(matchedRules.map((r) => r.item.title))).join('、')
              anomalies.push({
                type: 'direction_mismatch',
                severity: 'warn',
                voucherId: v.id,
                voucherNo: v.voucherNo,
                period: v.period,
                accountCode: code,
                accountName: accName,
                amount: fromCents(absCents),
                direction,
                message: `凭证 ${voucherLabel} 科目 ${code} ${accName} 的现金${direction === 'inflow' ? '流入' : '流出'}方向与已映射项目（${titles}）不一致，已兜底归入“${fallbackItem.title}”。`,
              })
            } else {
              anomalies.push({
                type: 'unmapped_account',
                severity: 'warn',
                voucherId: v.id,
                voucherNo: v.voucherNo,
                period: v.period,
                accountCode: code,
                accountName: accName,
                amount: fromCents(absCents),
                direction,
                message: `凭证 ${voucherLabel} 科目 ${code} ${accName} 未配置现金流量项目映射，已兜底归入“${fallbackItem.title}”。`,
              })
            }
            chosen = {
              id: fallbackCode,
              itemCode: fallbackCode,
              accountCodePrefix: '',
              item: fallbackItem,
            }
          }
          addToItem(chosen.itemCode, absCents)
          voucherItems.push({
            direction,
            category: chosen.item.category,
            itemCode: chosen.item.itemCode,
            itemTitle: chosen.item.title,
            cents: absCents,
          })
        }

        // 明细行：以现金侧分录呈现，并关联同方向的现金流项目
        for (const e of cashEntries) {
          const debit = toCents(e.debit)
          const credit = toCents(e.credit)
          const cashFlowCents = debit - credit
          if (cashFlowCents === 0) continue
          const direction: CashFlowDirection = cashFlowCents > 0 ? 'inflow' : 'outflow'
          const linked = voucherItems.find((it) => it.direction === direction)
          detail.push({
            voucherId: v.id,
            period: v.period,
            voucherDate: v.voucherDate,
            word: v.word,
            voucherNo: v.voucherNo,
            summary: e.summary,
            accountName: e.accountName,
            direction,
            amount: fromCents(Math.abs(cashFlowCents)),
            category: linked?.category ?? null,
            itemCode: linked?.itemCode ?? null,
            itemTitle: linked?.itemTitle ?? null,
          })
        }
      }
    }

    // 期初/期末现金余额（含所有现金与银行科目）
    const closingState = await this.booksService.getClosingBalancesByCategory(endPeriod, fiscalYear, includeUnapproved)
    const closing = this.cashBalance(closingState.balances, accounts)
    // 期初口径按「期初期间所在会计年度」取数（RP-05）：
    // 跨年查询时若沿用期末年度，会把上年发生额重复计入期初。
    const openingPeriod = addPeriod(startPeriod, -1)
    const openingState = await this.booksService.getClosingBalancesByCategory(
      openingPeriod,
      periodToYear(openingPeriod),
      includeUnapproved,
    )
    const opening = this.cashBalance(openingState.balances, accounts)

    // 直接法：按准则项目汇总，并按三大活动小计
    const directItems = CASH_FLOW_ITEM_CATALOG.map((def) => {
      const agg = itemAgg.get(def.itemCode)
      return {
        itemCode: def.itemCode,
        title: def.title,
        category: def.category,
        categoryTitle: CASH_FLOW_CATEGORY_TITLES[def.category],
        direction: def.direction,
        amount: fromCents(agg?.amountCents ?? 0),
        count: agg?.count ?? 0,
      }
    })

    const categoryCents: Record<CashCategoryKey, { inflowCents: number; outflowCents: number }> = {
      operating: { inflowCents: 0, outflowCents: 0 },
      investing: { inflowCents: 0, outflowCents: 0 },
      financing: { inflowCents: 0, outflowCents: 0 },
    }
    for (const def of CASH_FLOW_ITEM_CATALOG) {
      const agg = itemAgg.get(def.itemCode)
      if (!agg) continue
      if (def.direction === 'inflow') {
        categoryCents[def.category].inflowCents += agg.amountCents
      } else {
        categoryCents[def.category].outflowCents += agg.amountCents
      }
    }
    const list = CASH_FLOW_CATEGORY_KEYS.map((key) => {
      const c = categoryCents[key]
      return {
        key,
        title: CASH_FLOW_CATEGORY_TITLES[key],
        inflow: fromCents(c.inflowCents),
        outflow: fromCents(c.outflowCents),
        net: fromCents(c.inflowCents - c.outflowCents),
      }
    })
    const directSections = CASH_FLOW_CATEGORY_KEYS.map((key) => {
      const c = categoryCents[key]
      return {
        key,
        title: CASH_FLOW_CATEGORY_TITLES[key],
        inflow: fromCents(c.inflowCents),
        outflow: fromCents(c.outflowCents),
        net: fromCents(c.inflowCents - c.outflowCents),
        items: directItems.filter((it) => it.category === key),
      }
    })

    const netIncrease = fromCents(toCents(closing) - toCents(opening))
    // 分累加，避免反复 toCents 把已累加的「分」再放大 100 倍
    const sumNetCents = list.reduce((acc, c) => acc + toCents(c.net), 0)
    const sumNet = fromCents(sumNetCents)
    const balanced = sumNetCents === toCents(netIncrease)
    const balanceDifference = fromCents(Math.abs(sumNetCents - toCents(netIncrease)))
    if (!balanced) {
      anomalies.push({
        type: 'balance_mismatch',
        severity: 'error',
        amount: balanceDifference,
        message: `直接法现金净增加额 ${sumNet} 与期初/期末现金余额变动 ${netIncrease} 不一致，差额 ${balanceDifference} 元，请检查是否存在现金科目余额未纳入、期初现金设置或未记账凭证。`,
      })
    }

    // RP-06：间接法调节表（以净利润为起点，调节至经营活动现金流量净额）
    const pl = await this.reportsService.profitLoss({ startPeriod, endPeriod, fiscalYear, includeUnapproved })
    const netProfit: number = pl.currentPeriod.totals.netProfit
    const periodAmounts = await this.booksService.getPeriodAmounts(startPeriod, endPeriod, includeUnapproved, true)
    /** 指定一级科目（含下级）在期间的贷方净发生额（贷 − 借），单位元 */
    const ledgerOf = (codes: string[]): number => {
      let cents = 0
      for (const a of accounts) {
        if (a.level !== 1) continue
        if (!codes.includes(a.code.split('.')[0])) continue
        const s = periodAmounts.get(a.id)
        if (!s) continue
        cents += toCents(s.credit) - toCents(s.debit)
      }
      return fromCents(cents)
    }
    /** 资产负债类科目期末余额（按一级科目编码含下级汇总），单位元；side=debit 取借方余额，credit 取贷方余额 */
    const signedBalance = <T extends { closeDebit: number; closeCredit: number }>(
      balances: Map<string, T>,
      codes: string[],
      side: 'debit' | 'credit',
    ): number => {
      let cents = 0
      for (const a of accounts) {
        if (!a.isLeaf) continue
        if (!codes.includes(a.code.split('.')[0])) continue
        const set = balances.get(a.id)
        if (!set) continue
        cents += side === 'debit' ? set.closeDebit - set.closeCredit : set.closeCredit - set.closeDebit
      }
      return fromCents(cents)
    }
    const negate = (v: number): number => fromCents(-toCents(v))

    let ledgerProfitCents = 0
    for (const a of accounts) {
      if (a.level !== 1 || a.category !== 'profit') continue
      const s = periodAmounts.get(a.id)
      if (!s) continue
      ledgerProfitCents += toCents(s.credit) - toCents(s.debit)
    }
    const ledgerNetProfit = fromCents(ledgerProfitCents)

    const adjustments: { key: string; title: string; amount: number; note: string }[] = [
      { key: 'assetImpairment', title: '资产减值准备', amount: ledgerOf(['6702', '6703']), note: '信用/资产减值损失加回' },
      { key: 'depreciation', title: '固定资产折旧', amount: ledgerOf(['1602']), note: '累计折旧科目贷方净发生额' },
      { key: 'intangibleAmortization', title: '无形资产摊销', amount: ledgerOf(['1702']), note: '累计摊销科目贷方净发生额' },
      { key: 'longTermPrepaidAmortization', title: '长期待摊费用摊销', amount: ledgerOf(['1801']), note: '长期待摊费用科目贷方净发生额' },
      { key: 'disposalLoss', title: '处置固定资产、无形资产和其他长期资产的损失（减：收益）', amount: negate(ledgerOf(['6115'])), note: '资产处置损益科目反向调节' },
      { key: 'financialExpense', title: '财务费用（减：收益）', amount: negate(ledgerOf(['6701'])), note: '财务费用科目反向调节' },
      { key: 'investmentLoss', title: '投资损失（减：收益）', amount: negate(ledgerOf(['6111'])), note: '投资收益科目反向调节' },
      {
        key: 'inventoryDecrease',
        title: '存货的减少（减：增加）',
        amount: fromCents(
          toCents(signedBalance(openingState.balances, INVENTORY_CODES, 'debit')) -
            toCents(signedBalance(closingState.balances, INVENTORY_CODES, 'debit')),
        ),
        note: '存货期初借方余额 − 期末借方余额',
      },
      {
        key: 'receivableDecrease',
        title: '经营性应收项目的减少（减：增加）',
        amount: fromCents(
          toCents(signedBalance(openingState.balances, OPERATING_RECEIVABLE_CODES, 'debit')) -
            toCents(signedBalance(closingState.balances, OPERATING_RECEIVABLE_CODES, 'debit')),
        ),
        note: '应收票据/应收账款/预付款项等期初 − 期末',
      },
      {
        key: 'payableIncrease',
        title: '经营性应付项目的增加（减：减少）',
        amount: fromCents(
          toCents(signedBalance(closingState.balances, OPERATING_PAYABLE_CODES, 'credit')) -
            toCents(signedBalance(openingState.balances, OPERATING_PAYABLE_CODES, 'credit')),
        ),
        note: '应付票据/应付账款/应付职工薪酬/应交税费等期末 − 期初',
      },
    ]
    const adjustCents = adjustments.reduce((acc, a) => acc + toCents(a.amount), 0)
    const indirectNet = fromCents(toCents(netProfit) + adjustCents)

    const operatingCategory = list.find((c) => c.key === 'operating')
    const directOperatingNet = operatingCategory?.net ?? 0
    const reconciliationDiffCents = toCents(directOperatingNet) - toCents(indirectNet)
    const reconciled = reconciliationDiffCents === 0
    if (!reconciled) {
      anomalies.push({
        type: 'reconciliation_mismatch',
        severity: 'error',
        amount: fromCents(Math.abs(reconciliationDiffCents)),
        message: `直接法经营活动现金流量净额 ${directOperatingNet} 与间接法调节后净额 ${indirectNet} 不一致，差额 ${fromCents(Math.abs(reconciliationDiffCents))} 元，请检查现金流量项目映射与间接法调节项。`,
      })
    }
    const profitDiffCents = toCents(ledgerNetProfit) - toCents(netProfit)
    const netProfitMatched = profitDiffCents === 0
    if (!netProfitMatched) {
      anomalies.push({
        type: 'net_profit_mismatch',
        severity: 'error',
        amount: fromCents(Math.abs(profitDiffCents)),
        message: `利润表净利润 ${netProfit} 与损益类科目账面发生额 ${ledgerNetProfit} 不一致，差额 ${fromCents(Math.abs(profitDiffCents))} 元，请检查损益类科目是否已全部映射。`,
      })
    }

    return {
      title: '现金流量表',
      unit: '元',
      period: { startPeriod, endPeriod },
      startDate: periodStartDate(startPeriod),
      endDate: periodEndDate(endPeriod),
      openingBalance: opening,
      closingBalance: closing,
      netIncrease,
      categories: list,
      directItems,
      directSections,
      indirect: {
        netProfit,
        adjustments: adjustments.map((a) => ({ key: a.key, title: a.title, amount: a.amount, note: a.note })),
        total: indirectNet,
        directOperatingNet,
        difference: fromCents(Math.abs(reconciliationDiffCents)),
        reconciled,
        ledgerNetProfit,
        netProfitMatched,
      },
      reconciliation: {
        reconciled,
        directOperatingNet,
        indirectNet,
        difference: fromCents(Math.abs(reconciliationDiffCents)),
        netProfitMatched,
        ledgerNetProfit,
        tableNetProfit: netProfit,
        differenceProfit: fromCents(Math.abs(profitDiffCents)),
      },
      balanced,
      difference: balanceDifference,
      anomalies,
      anomalyCount: anomalies.length,
      anomalyErrors: anomalies.filter((a) => a.severity === 'error').length,
      mappingCount: rules.length,
      detail,
    }
  }

  // ==================== P18.3 费用结构分析 ====================

  async expenseAnalysis(query: ReportQueryDto): Promise<any> {
    const endPeriod = query.endPeriod ?? currentPeriod()
    const startPeriod = query.startPeriod ?? endPeriod
    if (startPeriod > endPeriod) {
      return this.throwPeriodError()
    }
    const includeUnapproved = query.includeUnapproved ?? false

    const accounts = await this.accountRepo.find()
    const levelOne = new Map<string, { code: string; name: string }>()
    for (const a of accounts) {
      if (a.level === 1) levelOne.set(a.code, { code: a.code, name: a.name })
    }

    const voucherQb = this.voucherRepo
      .createQueryBuilder('v')
      .where('v.period >= :startPeriod AND v.period <= :endPeriod', { startPeriod, endPeriod })
    if (!includeUnapproved) {
      voucherQb.andWhere('v.status = :status', { status: VoucherStatus.POSTED })
    } else {
      voucherQb.andWhere('v.status IN (:...statuses)', {
        statuses: [VoucherStatus.POSTED, VoucherStatus.APPROVED, VoucherStatus.DRAFT],
      })
    }
    const vouchers = await voucherQb.orderBy('v.voucherDate', 'ASC').addOrderBy('v.voucherNo', 'ASC').getMany()
    const voucherMap = new Map(vouchers.map((v) => [v.id, v]))

    const whereParts = EXPENSE_CODES.map((c) => `e.accountCode LIKE '${c}%'`).join(' OR ')
    const rawEntries = vouchers.length
      ? await this.entryRepo
          .createQueryBuilder('e')
          .where(`e.voucherId IN (:...ids) AND (${whereParts})`, { ids: vouchers.map((v) => v.id) })
          .getMany()
      : []
    const entries = await this.auxValue.readEntries(rawEntries as any[])

    const byAccount = new Map<string, { code: string; name: string; amount: number }>()
    const byPartner = new Map<string, { partnerId: string | null; partnerName: string; amount: number }>()
    let total = 0
    const rows: any[] = []

    for (const e of entries) {
      const voucher = voucherMap.get(e.voucherId)
      if (!voucher) continue
      const amount = fromCents(toCents(e.debit) - toCents(e.credit))
      if (amount <= 0) continue
      total = fromCents(toCents(total) + toCents(amount))

      const code = e.accountCode.slice(0, 4)
      const a = levelOne.get(code) ?? { code, name: e.accountName }
      const g = byAccount.get(code) ?? { code, name: a.name, amount: 0 }
      g.amount = fromCents(toCents(g.amount) + toCents(amount))
      byAccount.set(code, g)

      const partnerRef = (e as any).aux?.partner ?? null
      const partnerId: string | null = partnerRef?.valueId ?? (e as any).partnerId ?? null
      const key = partnerId ?? ''
      const p = byPartner.get(key) ?? { partnerId, partnerName: '', amount: 0 }
      p.amount = fromCents(toCents(p.amount) + toCents(amount))
      byPartner.set(key, p)

      rows.push({
        voucherId: voucher.id,
        period: voucher.period,
        voucherDate: voucher.voucherDate,
        word: voucher.word,
        voucherNo: voucher.voucherNo,
        summary: e.summary,
        accountCode: e.accountCode,
        accountName: e.accountName,
        amount,
        partnerId,
      })
    }

    // 交易对手名称
    const partnerIds = Array.from(byPartner.values())
      .map((p) => p.partnerId)
      .filter(Boolean) as string[]
    const partnerNameMap = new Map<string, string>()
    for (const e of entries) {
      const ref = (e as any).aux?.partner
      if (ref?.valueId && ref?.valueName) partnerNameMap.set(ref.valueId, ref.valueName)
    }
    const missingPartnerIds = partnerIds.filter((id) => !partnerNameMap.has(id))
    if (missingPartnerIds.length) {
      const resolved = await this.auxValue.batchResolveNames('partner', missingPartnerIds)
      for (const [id, name] of resolved) partnerNameMap.set(id, name)
    }

    const percent = (v: number): number => {
      if (total <= 0) return 0
      return Math.round((v / total) * 10000) / 100
    }

    return {
      title: '费用结构分析',
      period: { startPeriod, endPeriod },
      startDate: periodStartDate(startPeriod),
      endDate: periodEndDate(endPeriod),
      total,
      byAccount: Array.from(byAccount.values())
        .map((g) => ({ ...g, percent: percent(g.amount) }))
        .sort((a, b) => b.amount - a.amount),
      byPartner: Array.from(byPartner.values())
        .map((g) => ({
          ...g,
          partnerName: g.partnerId ? partnerNameMap.get(g.partnerId) ?? '未知往来单位' : '未指定',
          percent: percent(g.amount),
        }))
        .sort((a, b) => b.amount - a.amount),
      rows: rows.map((r) => ({
        ...r,
        partnerName: r.partnerId ? partnerNameMap.get(r.partnerId) ?? null : null,
      })),
    }
  }

  // ==================== P18.4 一键月结 ====================

  async monthlyClose(query: ReportQueryDto): Promise<any> {
    const endPeriod = query.endPeriod ?? currentPeriod()
    const fiscalYear = query.fiscalYear ?? periodToYear(endPeriod)

    const [pendingReceipts, unapprovedVouchers, openPayrolls, unapprovedExpenseClaims] = await Promise.all([
      this.receiptRepo
        .createQueryBuilder('r')
        .where('r.status IN (:...statuses)', {
          statuses: [ReceiptStatus.PARSED, ReceiptStatus.DRAFTED],
        })
        .getCount(),
      this.voucherRepo.count({ where: { status: VoucherStatus.DRAFT } }),
      this.payrollRepo
        .createQueryBuilder('p')
        .where("p.status != 'paid'")
        .getCount(),
      this.expenseClaimRepo.count({ where: { status: 'draft' } }),
    ])

    const checks: Record<string, number> = {
      pendingReceipts,
      unapprovedVouchers,
      openPayrolls,
      unapprovedExpenseClaims,
    }
    const issues: string[] = []

    // 固定费用：截至结账期间应生成而未生成的项（期间 202610 -> '2026-10'）
    const untilPeriod = `${Math.floor(endPeriod / 100)}-${String(endPeriod % 100).padStart(2, '0')}`
    const fixedPending = await this.pendingFixedExpense(untilPeriod)
    checks.pendingFixedExpenses = fixedPending.count
    checks.pendingFixedExpenseAmount = fixedPending.totalAmount
    if (fixedPending.count > 0) {
      issues.push(
        `尚有 ${fixedPending.count} 期固定费用未生成（预计合计 ${fixedPending.totalAmount} 元，可在「固定费用」页一键生成）`,
      )
    }

    if (pendingReceipts > 0) {
      issues.push(`尚有 ${pendingReceipts} 个文件未确认入账（语音助手）`)
    }
    if (unapprovedVouchers > 0) {
      issues.push(`尚有 ${unapprovedVouchers} 张凭证未审核`)
    }
    if (openPayrolls > 0) {
      issues.push(`尚有 ${openPayrolls} 张工资单未发放`)
    }
    if (unapprovedExpenseClaims > 0) {
      issues.push(`尚有 ${unapprovedExpenseClaims} 张报销单未审核`)
    }

    // 报表包：资产负债表 + 利润表 + 现金流量简表 + 票据台账汇总
    const [balanceSheet, profitLoss, cashFlow, receiptLedger] = await Promise.all([
      this.reportsService.balanceSheet({ endPeriod, fiscalYear }),
      this.reportsService.profitLoss({ endPeriod, startPeriod: endPeriod, fiscalYear }),
      this.cashFlow({ endPeriod, startPeriod: endPeriod, fiscalYear }),
      this.receiptLedger({ endPeriod, startPeriod: endPeriod, fiscalYear }),
    ])

    return {
      title: '一键月结',
      period: endPeriod,
      endDate: periodEndDate(endPeriod),
      checks,
      issues,
      ready: issues.length === 0,
      report: {
        balanceSheet: {
          totalAssets: balanceSheet.totals.totalAssets,
          totalLiabilities: balanceSheet.totals.totalLiabilities,
          totalEquity: balanceSheet.totals.totalEquity,
          balanced: balanceSheet.balanced,
        },
        profitLoss: {
          operatingRevenue: profitLoss.currentPeriod.totals.operatingRevenue,
          operatingProfit: profitLoss.currentPeriod.totals.operatingProfit,
          netProfit: profitLoss.currentPeriod.totals.netProfit,
        },
        cashFlow: {
          openingBalance: cashFlow.openingBalance,
          closingBalance: cashFlow.closingBalance,
          netIncrease: cashFlow.netIncrease,
          categories: cashFlow.categories,
          balanced: cashFlow.balanced,
        },
        receiptSummary: {
          count: receiptLedger.summary.count,
          amount: receiptLedger.summary.amount,
          taxAmount: receiptLedger.summary.taxAmount,
          byType: receiptLedger.summary.byType,
        },
      },
    }
  }

  // ==================== P18.5 经营看板 ====================

  async overview(query: ReportQueryDto): Promise<any> {
    const endPeriod = query.endPeriod ?? currentPeriod()
    const fiscalYear = query.fiscalYear ?? periodToYear(endPeriod)

    const { balances, accounts } = await this.booksService.getClosingBalancesByCategory(endPeriod, fiscalYear, false)
    const byCode = new Map(accounts.map((a) => [a.code, a]))
    const netOf = (code: string): number => {
      const account = byCode.get(code)
      if (!account) return 0
      const set = balances.get(account.id)
      if (!set) return 0
      // balances 内部金额单位是「分」
      const periodNet = set.periodDebit - set.periodCredit
      return fromCents(account.direction === BalanceDirection.DEBIT ? periodNet : -periodNet)
    }
    const closingOf = (code: string): number => {
      const account = byCode.get(code)
      if (!account) return 0
      const set = balances.get(account.id)
      if (!set) return 0
      return fromCents(
        account.direction === BalanceDirection.DEBIT
          ? set.closeDebit - set.closeCredit
          : set.closeCredit - set.closeDebit,
      )
    }

    const income = fromCents(toCents(netOf('6001')) + toCents(netOf('6051')))
    const expense = fromCents(EXPENSE_CODES.reduce<number>((acc, code) => acc + toCents(netOf(code)), 0))

    // 税负：应交税费（2221）本期借方=实缴、贷方=计提（科目为 credit 方向）
    const taxAccount = byCode.get('2221')
    let taxPaidAmount = 0
    let taxAccruedAmount = 0
    if (taxAccount) {
      const set = balances.get(taxAccount.id)
      if (set) {
        taxPaidAmount = fromCents(Math.max(set.periodDebit - set.periodCredit, 0))
        taxAccruedAmount = fromCents(Math.max(set.periodCredit - set.periodDebit, 0))
      }
    }

    const [pendingReceipts, monthVoucherCount] = await Promise.all([
      this.receiptRepo
        .createQueryBuilder('r')
        .where('r.status IN (:...statuses)', {
          statuses: [ReceiptStatus.PARSED, ReceiptStatus.DRAFTED],
        })
        .getCount(),
      this.voucherRepo
        .createQueryBuilder('v')
        .where('v.period = :period', { period: endPeriod })
        .getCount(),
    ])

    const cashBalance = fromCents(
      accounts
        .filter((a) => a.isCash || a.isBank)
        .reduce<number>((acc, a) => {
          const set = balances.get(a.id)
          if (!set) return acc
          return acc + (set.closeDebit - set.closeCredit)
        }, 0),
    )

    return {
      period: endPeriod,
      month: {
        income,
        expense: fromCents(expense),
        netProfit: fromCents(toCents(income) - toCents(expense)),
        taxPaid: taxPaidAmount,
        taxAccrued: taxAccruedAmount,
      },
      balance: {
        cash: cashBalance,
        receivable: closingOf('1122'),
        payable: closingOf('2202'),
      },
      pendingReceipts,
      monthVoucherCount,
    }
  }

  // ==================== 内部 ====================

  /**
   * 数据驾驶舱：面向老板/财务负责人的核心指标一屏总览。
   *
   * - 经营成果：本年累计收入 / 营业成本 / 费用 / 净利润 / 毛利 / 实缴税额（排除结转凭证，口径与利润表一致）
   * - 趋势：近 12 个月收入与支出，供前端绘图
   * - 资金：期末现金及银行各账户余额分布
   * - 往来：应收 / 应付期末余额，TOP5 客户与供应商
   * - 员工：未还借款总额与明细
   * - 待办：待确认票据 / 待审核凭证 / 未发放工资 / 待审核报销单
   */
  async cockpit(query: ReportQueryDto): Promise<any> {
    const endPeriod = query.endPeriod ?? currentPeriod()
    const fiscalYear = query.fiscalYear ?? periodToYear(endPeriod)
    const yearAccounts = await this.accountRepo.find()

    // ---- 1. 本年累计（复用利润表口径：排除期末结转） ----
    const yearMap = await this.booksService.getYearToDateAmounts(endPeriod, fiscalYear, false)
    const yearOf = (code: string): { debit: number; credit: number } => {
      const account = yearAccounts.find((a) => a.code === code)
      return yearMap.get(account?.id ?? '') ?? { debit: 0, credit: 0 }
    }
    const yearIncome = fromCents(
      toCents(yearOf('6001').credit - yearOf('6001').debit) + toCents(yearOf('6051').credit - yearOf('6051').debit),
    )
    const yearCost = fromCents(Math.max(yearOf('6401').debit - yearOf('6401').credit, 0))
    // 费用按净额合计（与利润表口径一致，贷方余额如利息收入冲减费用）
    const yearExpense = fromCents(
      EXPENSE_CODES.reduce<number>((acc, code) => acc + toCents(yearOf(code).debit - yearOf(code).credit), 0),
    )
    const yearTax = yearOf('2221')

    // 本年费用构成（一级科目，降序）。yearMap 金额单位已是元，直接使用
    const expenseStructure = EXPENSE_CODES.map((code) => {
      const account = yearAccounts.find((a) => a.code === code)
      const { debit, credit } = yearOf(code)
      return {
        code,
        name: account?.name ?? code,
        amount: fromCents(Math.max(toCents(debit - credit), 0)),
      }
    })
      .filter((e) => e.amount > 0)
      .sort((a, b) => b.amount - a.amount)

    // ---- 2. 近 12 个月趋势 ----
    const trendStart = this.shiftPeriod(endPeriod, -11)
    const trend = await this.trendSeries(trendStart, endPeriod)

    // ---- 3. 期末余额快照 ----
    const { balances, accounts } = await this.booksService.getClosingBalancesByCategory(endPeriod, fiscalYear, false)
    const closingOf = (code: string): number => {
      const account = accounts.find((a) => a.code === code)
      if (!account) return 0
      const set = balances.get(account.id)
      if (!set) return 0
      return fromCents(
        account.direction === BalanceDirection.DEBIT
          ? set.closeDebit - set.closeCredit
          : set.closeCredit - set.closeDebit,
      )
    }
    const cashAccounts = accounts
      .filter((a) => a.isCash || a.isBank)
      .map((a) => {
        const set = balances.get(a.id)
        const balance = set ? fromCents(set.closeDebit - set.closeCredit) : 0
        return { code: a.code, name: a.name, balance }
      })
      .filter((a) => a.balance !== 0)
      .sort((a, b) => b.balance - a.balance)
    const cashTotal = fromCents(cashAccounts.reduce<number>((acc, a) => acc + toCents(a.balance), 0))

    // ---- 4. 应收 / 应付 TOP5（明细账按往来单位分组） ----
    const [arTop, apTop] = await Promise.all([
      this.topPartners('1122', endPeriod, fiscalYear),
      this.topPartners('2202', endPeriod, fiscalYear),
    ])

    // ---- 5. 员工借款未还 ----
    const loans = await this.loanRepo
      .createQueryBuilder('l')
      .where("l.status = 'approved'")
      .getMany()
    const loanRows = loans
      .map((l) => ({
        employeeName: l.employeeName,
        outstanding: fromCents(toCents(l.amount) - toCents(l.repaidAmount ?? 0)),
      }))
      .filter((l) => l.outstanding > 0)
      .sort((a, b) => b.outstanding - a.outstanding)
    const loanTotal = fromCents(loanRows.reduce<number>((acc, l) => acc + toCents(l.outstanding), 0))

    // ---- 6. 待办 ----
    const [pendingReceipts, draftVouchers, openPayrolls, draftClaims] = await Promise.all([
      this.receiptRepo
        .createQueryBuilder('r')
        .where('r.status IN (:...statuses)', { statuses: [ReceiptStatus.PARSED, ReceiptStatus.DRAFTED] })
        .getCount(),
      this.voucherRepo.count({ where: { status: VoucherStatus.DRAFT } }),
      this.payrollRepo.createQueryBuilder('p').where("p.status != 'paid'").getCount(),
      this.expenseClaimRepo
        .createQueryBuilder('c')
        .where("c.status = 'draft'")
        .select('c.totalAmount', 'totalAmount')
        .getRawMany(),
    ])
    const draftClaimAmount = fromCents(
      (draftClaims as any[]).reduce<number>((acc, c) => acc + toCents(Number(c.totalAmount ?? 0)), 0),
    )

    const last = trend[trend.length - 1]
    return {
      period: endPeriod,
      year: {
        income: yearIncome,
        cost: yearCost,
        grossProfit: fromCents(toCents(yearIncome) - toCents(yearCost)),
        expense: yearExpense,
        netProfit: fromCents(toCents(yearIncome) - toCents(yearExpense)),
        taxPaid: fromCents(Math.max(yearTax.debit - yearTax.credit, 0)),
        taxAccrued: fromCents(Math.max(yearTax.credit - yearTax.debit, 0)),
      },
      expenseStructure,
      month: last
        ? { period: last.period, income: last.income, expense: last.expense, netProfit: last.net }
        : { period: endPeriod, income: 0, expense: 0, netProfit: 0 },
      trend,
      balance: {
        cash: cashTotal,
        cashAccounts,
        receivable: closingOf('1122'),
        payable: closingOf('2202'),
        otherReceivable: closingOf('1221'),
      },
      arTop,
      apTop,
      employeeLoans: { total: loanTotal, count: loanRows.length, rows: loanRows.slice(0, 5) },
      todos: {
        pendingReceipts,
        draftVouchers,
        openPayrolls,
        draftExpenseClaims: (draftClaims as any[]).length,
        draftExpenseClaimAmount: draftClaimAmount,
      },
    }
  }

  /** 近 N 个月收入/支出序列（已入账、排除结转凭证） */
  private async trendSeries(
    startPeriod: number,
    endPeriod: number,
  ): Promise<Array<{ period: number; income: number; expense: number; net: number }>> {
    const vouchers = await this.voucherRepo
      .createQueryBuilder('v')
      .select(['v.id', 'v.period'])
      .where('v.period >= :startPeriod AND v.period <= :endPeriod', { startPeriod, endPeriod })
      .andWhere('v.status = :status', { status: VoucherStatus.POSTED })
      .andWhere('v.sourceType != :closing', { closing: VoucherSource.CLOSING })
      .getMany()
    const series = new Map<number, { incomeCents: number; expenseCents: number }>()
    if (vouchers.length) {
      const voucherPeriod = new Map(vouchers.map((v) => [v.id, v.period]))
      const entries = await this.entryRepo
        .createQueryBuilder('e')
        .where('e.voucherId IN (:...ids)', { ids: vouchers.map((v) => v.id) })
        .getMany()
      for (const e of entries) {
        const period = voucherPeriod.get(e.voucherId)
        if (!period) continue
        const code = e.accountCode.slice(0, 4)
        if (code !== '6001' && code !== '6051' && !(EXPENSE_CODES as string[]).includes(code)) continue
        const bucket = series.get(period) ?? { incomeCents: 0, expenseCents: 0 }
        const delta = code === '6001' || code === '6051' ? toCents(e.credit) - toCents(e.debit) : toCents(e.debit) - toCents(e.credit)
        if (code === '6001' || code === '6051') {
          bucket.incomeCents += delta
        } else {
          bucket.expenseCents += delta
        }
        series.set(period, bucket)
      }
    }
    const list: Array<{ period: number; income: number; expense: number; net: number }> = []
    let cursor = startPeriod
    for (let i = 0; i < 12 && cursor <= endPeriod; i++) {
      const bucket = series.get(cursor)
      const income = fromCents(Math.max(bucket?.incomeCents ?? 0, 0))
      const expense = fromCents(Math.max(bucket?.expenseCents ?? 0, 0))
      list.push({ period: cursor, income, expense, net: fromCents(toCents(income) - toCents(expense)) })
      cursor = this.shiftPeriod(cursor, 1)
    }
    return list
  }

  /** 按科目编码取明细账期末余额 TOP5 往来单位 */
  private async topPartners(
    code: string,
    endPeriod: number,
    fiscalYear: number,
  ): Promise<Array<{ partnerName: string; balance: number }>> {
    try {
      const account = await this.accountRepo.findOne({ where: { code } })
      if (!account) return []
      const result = await this.booksService.subLedger({ accountId: account.id, endPeriod, fiscalYear })
      return ((result.groups ?? []) as any[])
        .filter((g) => g.partnerId && (g.closingDebit > 0 || g.closingCredit > 0))
        .map((g) => ({
          partnerName: g.partnerName ?? '未知往来单位',
          balance: fromCents(Math.abs(toCents(g.closingDebit) - toCents(g.closingCredit))),
        }))
        .sort((a, b) => b.balance - a.balance)
        .slice(0, 5)
    } catch {
      return []
    }
  }

  /** 期间平移（正数向后，负数向前），跨年自动进退位 */
  private shiftPeriod(period: number, n: number): number {
    const y = Math.floor(period / 100)
    const m = period % 100
    const total = y * 12 + (m - 1) + n
    return Math.floor(total / 12) * 100 + (total % 12) + 1
  }

  /**
   * 固定费用待生成汇总。
   *
   * 报表只读取固定费用数据，不依赖固定费用插件是否安装，避免内核报表模块
   * 与插件服务形成运行时依赖。
   */
  private async pendingFixedExpense(untilPeriod: string): Promise<{
    count: number
    totalAmount: number
  }> {
    const templates = await this.fixedExpenseRepo.find({ where: { status: 1 } })
    const logs = await this.fixedExpenseLogRepo.find()
    const done = new Set(logs.map((l) => `${l.templateId}:${l.period}`))

    let count = 0
    let totalAmount = 0
    for (const template of templates) {
      const periods = this.pendingPeriodsOf(template, untilPeriod).filter(
        (p) => !done.has(`${template.id}:${p}`),
      )
      count += periods.length
      totalAmount += Number(template.amount) * periods.length
    }

    return { count, totalAmount: Math.round(totalAmount * 100) / 100 }
  }

  private pendingPeriodsOf(template: FixedExpense, untilPeriod: string): string[] {
    const start = String(template.startDate).slice(0, 7)
    const end = template.endDate ? String(template.endDate).slice(0, 7) : null
    if (template.frequency === 'once') {
      const inRange =
        this.comparePeriod(start, untilPeriod) <= 0 &&
        (!end || this.comparePeriod(start, end) <= 0)
      return inRange ? [start] : []
    }

    const periods: string[] = []
    let cursor = start
    for (let i = 0; i < 600 && this.comparePeriod(cursor, untilPeriod) <= 0; i++) {
      if (!end || this.comparePeriod(cursor, end) <= 0) periods.push(cursor)
      cursor = this.addPeriod(cursor, this.frequencyStep(template.frequency))
    }
    return periods
  }

  private frequencyStep(frequency: string): number {
    if (frequency === 'quarterly') return 3
    if (frequency === 'yearly') return 12
    return 1
  }

  private addPeriod(period: string, n: number): string {
    const [y, m] = period.split('-').map(Number)
    const total = y * 12 + (m - 1) + n
    return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`
  }

  private comparePeriod(a: string, b: string): number {
    return a === b ? 0 : a < b ? -1 : 1
  }

  private cashBalance(
    balances: Map<string, { closeDebit: number; closeCredit: number }>,
    accounts: Account[],
  ): number {
    // balances 为 computeBalances 原样返回，内部金额单位是「分」
    return fromCents(
      accounts
        .filter((a) => a.isCash || a.isBank)
        .reduce<number>((acc, a) => {
          const set = balances.get(a.id)
          if (!set) return acc
          return acc + (set.closeDebit - set.closeCredit)
        }, 0),
    )
  }

  private receiptStatusLabel(status: string): string {
    const map: Record<string, string> = {
      parsed: '已解析',
      drafted: '草稿',
      confirmed: '已确认',
      rejected: '已驳回',
      duplicate: '重复',
      failed: '失败',
    }
    return map[status] ?? status
  }

  private throwPeriodError(): never {
    throw new BadRequestException('起始期间不能大于结束期间')
  }
}
