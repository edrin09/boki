import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { Account } from '../../entities/account.entity'
import { ReportItemMap } from '../../entities/report-item-map.entity'
import { ReportIssue } from '../../entities/report-issue.entity'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { getCompanyContext } from '../../common/company/company-context'
import { BalanceDirection } from '../../common/enums'
import { toCents, fromCents } from '../../common/utils/money.util'
import {
  currentPeriod,
  periodToYear,
  periodEndDate,
  periodStartDate,
} from '../../common/utils/date.util'
import { BooksService } from '../books/books.service'
import {
  PROFIT_ITEM_CATALOG,
  CASH_FLOW_ITEM_CATALOG,
  isValidAccountCodePrefix,
  isValidReportItem,
  isPrefixMatch,
  seedDefaultReportItemMaps,
} from '../../common/report/report-item-map.catalog'
import type { ReportQueryDto, ReportItemMapDto } from './dto/report.dto'

interface ReportLine {
  code: string
  name: string
  level: number
  accountId: string
  amount: number
}

interface ReportSection {
  key: string
  title: string
  minus?: boolean
  plus?: boolean
  lines: ReportLine[]
  subtotal: number
}

export interface ReportOperator {
  id?: string
  nickname?: string
}

@Injectable()
export class ReportsService {
  constructor(
    @InjectCompanyRepo(Account) private readonly accountRepo: CompanyScopedRepository<Account>,
    private readonly booksService: BooksService,
    @InjectCompanyRepo(ReportItemMap) private readonly mapRepo: CompanyScopedRepository<ReportItemMap>,
    @InjectCompanyRepo(ReportIssue) private readonly issueRepo: CompanyScopedRepository<ReportIssue>,
  ) {}


  // ==================== 资产负债表 ====================

  /**
   * 资产负债表（时点表）
   */
  async balanceSheet(query: ReportQueryDto): Promise<any> {
    const endPeriod = query.endPeriod ?? currentPeriod()
    const fiscalYear = query.fiscalYear ?? periodToYear(endPeriod)
    const includeUnapproved = query.includeUnapproved ?? false

    const { balances, accounts } = await this.booksService.getClosingBalancesByCategory(
      endPeriod,
      fiscalYear,
      includeUnapproved,
    )

    /**
     * 资产负债表口径的期末净额（分）：
     * 资产类一律「借 − 贷」（累计折旧/累计摊销/坏账准备等备抵科目以负数抵减资产），
     * 负债与权益类一律「贷 − 借」；不能按科目自身 direction 取正，
     * 否则贷方余额的资产备抵科目（如 1602 累计折旧）会被当成正资产加进资产总计，
     * 导致资产 = 负债 + 所有者权益不平。
     */
    const signedClosing = (account: Account): number => {
      const set = balances.get(account.id)
      if (!set) return 0
      if (account.category === 'asset') return set.closeDebit - set.closeCredit
      if (account.category === 'liability' || account.category === 'equity') {
        return set.closeCredit - set.closeDebit
      }
      return account.direction === BalanceDirection.DEBIT
        ? set.closeDebit - set.closeCredit
        : set.closeCredit - set.closeDebit
    }

    /**
     * 损益类科目按「贷方为正」符号化后的期末净额（分）。
     * 不能用 signedClosing：那里按科目自身方向取正，费用类（借方科目）会得到正数，
     * 而「本年利润」必须是 收入 − 费用，费用为正会把利润算大、导致资产负债表不平。
     */
    const profitClosing = (account: Account): number => {
      const set = balances.get(account.id)
      if (!set) return 0
      return set.closeCredit - set.closeDebit
    }

    /** 报表行：一级 + 二级，过滤零金额的二级科目 */
    const buildLines = (category: string): ReportLine[] =>
      accounts
        .filter((a) => a.category === category && a.level <= 2)
        .map((a) => ({ account: a, cents: signedClosing(a) }))
        .filter(({ account, cents }) => cents !== 0 || account.level === 1)
        .map(({ account, cents }) => ({
          code: account.code,
          name: account.name,
          level: account.level,
          accountId: account.id,
          amount: fromCents(cents),
        }))

    /** 合计只统计一级科目，避免父子重复 */
    const totalOf = (category: string): number => {
      let sum = 0
      for (const a of accounts) {
        if (a.level === 1 && a.category === category) {
          sum += signedClosing(a)
        }
      }
      return fromCents(sum)
    }

    const assets = buildLines('asset')
    const liabilities = buildLines('liability')
    const equity = buildLines('equity')

    /**
     * 本年利润（未结转）= 损益类科目净额，作为权益的临时科目参与平衡。
     * 注意：3102「本年利润」本身是一级权益科目，已经通过 buildLines/totalOf('equity') 计入，
     * 这里不能再把 3102 余额加一次，否则期末结转凭证入账后会重复计算、资产负债表不平。
     */
    const PROFIT_ACCOUNT_CODE = '3102'
    const UNDISTRIBUTED_CODE = '3103.01'
    const profitAccount = accounts.find((a) => a.code === PROFIT_ACCOUNT_CODE) ?? null
    const unclosedProfitCents = accounts
      .filter((a) => a.level === 1 && a.category === 'profit')
      .reduce((acc, a) => acc + profitClosing(a), 0)

    // 本期净利润 = 损益类本期发生净额（收入 − 费用）
    const periodAmounts = await this.booksService.getPeriodAmounts(
      endPeriod,
      endPeriod,
      includeUnapproved,
      true,
    )
    // net 已经是「贷方为正」口径（收入正、费用负），不能再按科目自身方向翻转，
    // 否则费用类科目会被当成正数加进净利润。
    const periodNetProfitCents = accounts
      .filter((a) => a.level === 1 && a.category === 'profit')
      .reduce((acc, a) => {
        const agg = periodAmounts.get(a.id)
        if (!agg) return acc
        return acc + (toCents(agg.credit) - toCents(agg.debit))
      }, 0)

    // 年初未分配利润 = 会计年度首月的期初余额（3103.01，缺省回退 3103）
    const yearStartPeriod = fiscalYear * 100 + 1
    const yearStartResult = await this.booksService.getClosingBalancesByCategory(
      yearStartPeriod,
      fiscalYear,
      includeUnapproved,
    )
    const undistributedAccount =
      yearStartResult.accounts.find((a) => a.code === UNDISTRIBUTED_CODE) ??
      yearStartResult.accounts.find((a) => a.code === '3103') ??
      null
    const yearStartSet = undistributedAccount ? yearStartResult.balances.get(undistributedAccount.id) : null
    const beginningUndistributedCents = yearStartSet
      ? (undistributedAccount!.direction === BalanceDirection.DEBIT
          ? yearStartSet.openDebit - yearStartSet.openCredit
          : yearStartSet.openCredit - yearStartSet.openDebit)
      : 0

    if (unclosedProfitCents !== 0) {
      equity.push({
        code: PROFIT_ACCOUNT_CODE,
        name: '本年利润（未结转）',
        level: 1,
        accountId: profitAccount?.id ?? '',
        amount: fromCents(unclosedProfitCents),
      })
    }

    const totalAssets = totalOf('asset')
    const totalLiabilities = totalOf('liability')
    const totalEquity = fromCents(
      toCents(totalOf('equity')) + toCents(fromCents(unclosedProfitCents)),
    )
    const totalLiabilityEquity = fromCents(toCents(totalLiabilities) + toCents(totalEquity))
    const differenceCents = toCents(totalAssets) - toCents(totalLiabilityEquity)
    const difference = fromCents(Math.abs(differenceCents))

    /** 差额科目：仅在真正不平（balanced=false）时列出，作为排查线索 */
    const differenceAccounts = differenceCents === 0
      ? []
      : accounts
      .filter((a) => a.level === 1 && a.category === 'profit' && profitClosing(a) !== 0)
      .map((a) => ({
        code: a.code,
        name: a.name,
        category: a.category,
        amount: fromCents(profitClosing(a)),
      }))

    return {
      title: '资产负债表',
      unit: '元',
      period: endPeriod,
      date: periodEndDate(endPeriod),
      sections: [
        { key: 'asset', title: '资产', lines: assets, total: totalAssets },
        { key: 'liability', title: '负债', lines: liabilities, total: totalLiabilities },
        { key: 'equity', title: '所有者权益', lines: equity, total: totalEquity },
      ],
      totals: {
        totalAssets,
        totalLiabilities,
        totalEquity,
        totalLiabilityEquity,
        unclosedProfit: fromCents(unclosedProfitCents),
        currentNetProfit: fromCents(periodNetProfitCents),
        beginningUndistributedProfit: fromCents(beginningUndistributedCents),
      },
      balanced: toCents(difference) === 0,
      difference,
      differenceAccounts,
      note:
        toCents(difference) === 0
          ? '资产 = 负债 + 所有者权益，本年利润（未结转）已按损益类净额计入权益。'
          : '存在平衡差额，差额科目见 differenceAccounts（通常为尚未结转的损益类科目）。',
    }
  }

  // ==================== 报表项目映射维护（RP-03/RP-04） ====================

  private async loadMaps(reportCode: string): Promise<ReportItemMap[]> {
    return this.mapRepo.find({ where: { reportCode }, order: { createdAt: 'ASC' } })
  }

  async listItemMaps(reportCode?: string): Promise<any> {
    const all = await this.mapRepo.find({
      order: { reportCode: 'ASC', itemCode: 'ASC', accountCodePrefix: 'ASC' },
    })
    const mappings = (reportCode ? all.filter((m) => m.reportCode === reportCode) : all).map((m) => ({
      id: m.id,
      reportCode: m.reportCode,
      itemCode: m.itemCode,
      accountCodePrefix: m.accountCodePrefix,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    }))
    return {
      profitItems: PROFIT_ITEM_CATALOG,
      cashFlowItems: CASH_FLOW_ITEM_CATALOG,
      mappings,
    }
  }

  async createItemMap(dto: ReportItemMapDto): Promise<any> {
    const reportCode = (dto.reportCode ?? '').trim()
    const itemCode = (dto.itemCode ?? '').trim()
    const accountCodePrefix = (dto.accountCodePrefix ?? '').trim()
    if (!isValidReportItem(reportCode, itemCode)) {
      throw new BadRequestException('报表项目编码不合法：' + itemCode)
    }
    if (!isValidAccountCodePrefix(accountCodePrefix)) {
      throw new BadRequestException('科目编码前缀不合法：' + accountCodePrefix)
    }
    const exists = await this.mapRepo.findOne({
      where: { reportCode, itemCode, accountCodePrefix },
    })
    if (exists) throw new BadRequestException('该映射已存在')
    const saved = await this.mapRepo.save(
      this.mapRepo.create({ reportCode, itemCode, accountCodePrefix }),
    )
    return {
      id: saved.id,
      reportCode: saved.reportCode,
      itemCode: saved.itemCode,
      accountCodePrefix: saved.accountCodePrefix,
    }
  }

  async deleteItemMap(id: string): Promise<any> {
    const row = await this.mapRepo.findOne({ where: { id } })
    if (!row) throw new NotFoundException('映射不存在')
    await this.mapRepo.remove(row)
    return { id, deleted: true }
  }

  async resetItemMaps(reportCode: string): Promise<any> {
    if (reportCode !== 'profit-loss' && reportCode !== 'cash-flow') {
      throw new BadRequestException('报表编码不合法：' + reportCode)
    }
    const companyId = getCompanyContext()?.companyId ?? ''
    if (!companyId) throw new BadRequestException('缺少公司上下文')
    await this.mapRepo.delete({ reportCode } as any)
    const added = await seedDefaultReportItemMaps(this.mapRepo.manager, companyId)
    return { reportCode, added }
  }

  // ==================== 利润表 ====================

  /**
   * 利润表（期间报表，含本期与本年累计）
   * RP-03：项目金额来自 fin_report_item_map 配置映射；未覆盖的一级损益科目单列「未映射科目」。
   */
  async profitLoss(query: ReportQueryDto): Promise<any> {
    const endPeriod = query.endPeriod ?? currentPeriod()
    const startPeriod = query.startPeriod ?? endPeriod
    const fiscalYear = query.fiscalYear ?? periodToYear(endPeriod)
    const includeUnapproved = query.includeUnapproved ?? false

    const accounts = await this.accountRepo.find({ order: { code: 'ASC' } })
    const accountByCode = new Map(accounts.map((a) => [a.code, a]))

    const maps = (await this.loadMaps('profit-loss'))
      .filter((m) => isValidReportItem(m.reportCode, m.itemCode) && isValidAccountCodePrefix(m.accountCodePrefix))
      .sort((a, b) => b.accountCodePrefix.length - a.accountCodePrefix.length)
    const profitL1 = accounts.filter((a) => a.level === 1 && a.category === 'profit')
    const assignment = new Map<string, string>()
    for (const a of profitL1) {
      const hit = maps.find((m) => isPrefixMatch(a.code, m.accountCodePrefix))
      if (hit) assignment.set(a.code, hit.itemCode)
    }
    const unmapped = profitL1.filter((a) => !assignment.has(a.code))

    /** 本年累计发生额净额（按科目余额方向符号化） */
    const ytdAmounts = await this.booksService.getYearToDateAmounts(
      endPeriod,
      fiscalYear,
      includeUnapproved,
    )
    const ytdOf = (code: string): number => {
      const account = accountByCode.get(code)
      if (!account) return 0
      const agg = ytdAmounts.get(account.id)
      if (!agg) return 0
      return fromCents(
        account.direction === BalanceDirection.CREDIT
          ? toCents(agg.credit) - toCents(agg.debit)
          : toCents(agg.debit) - toCents(agg.credit),
      )
    }

    /** 本期发生额净额 */
    const currentOf = await this.currentPeriodAmounts(
      startPeriod,
      endPeriod,
      accounts,
      includeUnapproved,
    )

    const buildSections = (lookup: (code: string) => number): ReportSection[] => {
      const sections: ReportSection[] = PROFIT_ITEM_CATALOG.map((item) => {
        const itemAccounts = profitL1.filter((a) => assignment.get(a.code) === item.itemCode)
        const lines = itemAccounts.map((a) => ({
          code: a.code,
          name: a.name,
          level: 1,
          accountId: a.id,
          amount: lookup(a.code),
        }))
        return {
          key: item.itemCode,
          title: item.title,
          minus: item.sign === 'minus' ? true : undefined,
          plus: item.sign === 'plus' ? true : undefined,
          lines,
          subtotal: fromCents(lines.reduce((acc, l) => acc + toCents(l.amount), 0)),
        }
      })
      if (unmapped.length) {
        const lines = unmapped.map((a) => ({
          code: a.code,
          name: a.name,
          level: 1,
          accountId: a.id,
          amount: lookup(a.code),
        }))
        sections.push({
          key: 'unmapped',
          title: '未映射科目',
          minus: true,
          lines,
          subtotal: fromCents(lines.reduce((acc, l) => acc + toCents(l.amount), 0)),
        })
      }
      return sections
    }

    const totalsOf = (lookup: (code: string) => number): Record<string, number> => {
      const itemTotal = (itemCode: string): number => {
        const codes = profitL1.filter((a) => assignment.get(a.code) === itemCode).map((a) => a.code)
        return fromCents(codes.reduce((acc, c) => acc + toCents(lookup(c)), 0))
      }
      const operatingRevenue = itemTotal('revenue')
      const operatingCost = itemTotal('operatingCost')
      const taxAndSurcharge = itemTotal('taxAndSurcharge')
      const sellingExpense = itemTotal('sellingExpense')
      const adminExpense = itemTotal('adminExpense')
      const rdExpense = itemTotal('rdExpense')
      const financialExpense = itemTotal('financialExpense')
      const otherIncome = itemTotal('otherIncome')
      const investmentIncome = itemTotal('investmentIncome')
      const assetDisposalIncome = itemTotal('assetDisposalIncome')
      const creditImpairmentLoss = itemTotal('creditImpairmentLoss')
      const assetImpairmentLoss = itemTotal('assetImpairmentLoss')
      const nonOperatingIncome = itemTotal('nonOperatingIncome')
      const nonOperatingExpense = itemTotal('nonOperatingExpense')
      const incomeTax = itemTotal('incomeTax')

      const operatingProfit = fromCents(
        toCents(operatingRevenue) +
          toCents(otherIncome) +
          toCents(investmentIncome) +
          toCents(assetDisposalIncome) -
          toCents(operatingCost) -
          toCents(taxAndSurcharge) -
          toCents(sellingExpense) -
          toCents(adminExpense) -
          toCents(rdExpense) -
          toCents(financialExpense) -
          toCents(creditImpairmentLoss) -
          toCents(assetImpairmentLoss),
      )
      const totalProfit = fromCents(
        toCents(operatingProfit) + toCents(nonOperatingIncome) - toCents(nonOperatingExpense),
      )
      const netProfit = fromCents(toCents(totalProfit) - toCents(incomeTax))

      return {
        operatingRevenue,
        operatingCost,
        taxAndSurcharge,
        sellingExpense,
        adminExpense,
        rdExpense,
        financialExpense,
        otherIncome,
        investmentIncome,
        assetDisposalIncome,
        creditImpairmentLoss,
        assetImpairmentLoss,
        operatingProfit,
        nonOperatingIncome,
        nonOperatingExpense,
        totalProfit,
        incomeTax,
        netProfit,
      }
    }

    /** 上年同期：同月区间整体前移一年 */
    const priorStartPeriod = (periodToYear(startPeriod) - 1) * 100 + (startPeriod % 100)
    const priorEndPeriod = (periodToYear(endPeriod) - 1) * 100 + (endPeriod % 100)
    const priorYtdAmounts = await this.booksService.getYearToDateAmounts(
      priorEndPeriod,
      periodToYear(priorEndPeriod),
      includeUnapproved,
    )
    const priorYtdOf = (code: string): number => {
      const account = accountByCode.get(code)
      if (!account) return 0
      const agg = priorYtdAmounts.get(account.id)
      if (!agg) return 0
      return fromCents(
        account.direction === BalanceDirection.CREDIT
          ? toCents(agg.credit) - toCents(agg.debit)
          : toCents(agg.debit) - toCents(agg.credit),
      )
    }
    const priorPeriodOf = await this.currentPeriodAmounts(
      priorStartPeriod,
      priorEndPeriod,
      accounts,
      includeUnapproved,
    )

    /** 分层后的列：本期 / 上年同期 / 本年累计 / 上年累计 */
    const columns = {
      current: totalsOf(currentOf),
      priorSamePeriod: totalsOf(priorPeriodOf),
      yearToDate: totalsOf(ytdOf),
      priorYearToDate: totalsOf(priorYtdOf),
    }

    /** 准则分层：营业收入 → 营业利润 → 利润总额 → 净利润 */
    const layers: Array<{ key: string; title: string; strong?: boolean }> = [
      { key: 'operatingRevenue', title: '一、营业收入' },
      { key: 'operatingCost', title: '减：营业成本' },
      { key: 'taxAndSurcharge', title: '减：税金及附加' },
      { key: 'sellingExpense', title: '减：销售费用' },
      { key: 'adminExpense', title: '减：管理费用' },
      { key: 'rdExpense', title: '减：研发费用' },
      { key: 'financialExpense', title: '减：财务费用' },
      { key: 'otherIncome', title: '加：其他收益' },
      { key: 'investmentIncome', title: '加：投资收益' },
      { key: 'assetDisposalIncome', title: '加：资产处置收益' },
      { key: 'creditImpairmentLoss', title: '减：信用减值损失' },
      { key: 'assetImpairmentLoss', title: '减：资产减值损失' },
      { key: 'operatingProfit', title: '二、营业利润', strong: true },
      { key: 'nonOperatingIncome', title: '加：营业外收入' },
      { key: 'nonOperatingExpense', title: '减：营业外支出' },
      { key: 'totalProfit', title: '三、利润总额', strong: true },
      { key: 'incomeTax', title: '减：所得税费用' },
      { key: 'netProfit', title: '四、净利润', strong: true },
    ]

    const issueRow = await this.issueRepo.findOne({
      where: { reportCode: 'profit-loss', period: endPeriod },
    })
    const unmappedAccounts = unmapped.map((a) => ({
      code: a.code,
      name: a.name,
      accountId: a.id,
      current: currentOf(a.code),
      yearToDate: ytdOf(a.code),
      priorSamePeriod: priorPeriodOf(a.code),
      priorYearToDate: priorYtdOf(a.code),
    }))

    return {
      title: '利润表',
      unit: '元',
      period: { startPeriod, endPeriod, fiscalYear },
      startDate: periodStartDate(startPeriod),
      endDate: periodEndDate(endPeriod),
      columns: ['current', 'priorSamePeriod', 'yearToDate', 'priorYearToDate'],
      columnTitles: ['本期金额', '上年同期', '本年累计', '上年累计'],
      sections: buildSections(ytdOf),
      layerRows: layers.map((layer) => ({
        key: layer.key,
        title: layer.title,
        strong: layer.strong ?? false,
        current: columns.current[layer.key] ?? 0,
        priorSamePeriod: columns.priorSamePeriod[layer.key] ?? 0,
        yearToDate: columns.yearToDate[layer.key] ?? 0,
        priorYearToDate: columns.priorYearToDate[layer.key] ?? 0,
      })),
      yearToDate: { totals: columns.yearToDate },
      currentPeriod: { totals: columns.current },
      priorSamePeriod: { totals: columns.priorSamePeriod },
      priorYearToDate: { totals: columns.priorYearToDate },
      unmappedAccounts,
      unmappedCodes: unmapped.map((a) => a.code),
      hasUnmapped: unmapped.length > 0,
      canIssue: unmapped.length === 0,
      issue: {
        issued: !!issueRow,
        period: endPeriod,
        issuedAt: issueRow?.issuedAt ?? null,
        issuedByName: issueRow?.issuedByName ?? null,
      },
    }
  }

  /** RP-03 利润表出表登记：存在未映射一级损益科目时拒绝并列出科目 */
  async issueProfitLoss(query: ReportQueryDto, operator?: ReportOperator): Promise<any> {
    const endPeriod = query.endPeriod ?? currentPeriod()
    const report = await this.profitLoss({ ...query, endPeriod })
    if (report.hasUnmapped) {
      throw new BadRequestException(
        '存在未映射的损益类一级科目：' + report.unmappedCodes.join('、') + '，请先维护报表项目映射后再出表',
      )
    }
    let row = await this.issueRepo.findOne({
      where: { reportCode: 'profit-loss', period: endPeriod },
    })
    if (!row) {
      row = await this.issueRepo.save(
        this.issueRepo.create({
          reportCode: 'profit-loss',
          period: endPeriod,
          issuedAt: new Date(),
          issuedBy: operator?.id ?? null,
          issuedByName: operator?.nickname ?? null,
        }),
      )
    }
    return {
      issued: true,
      reportCode: 'profit-loss',
      period: endPeriod,
      issuedAt: row.issuedAt,
      issuedByName: row.issuedByName,
    }
  }

  /** RP-03 撤销出表登记 */
  async revokeProfitLossIssue(period: number): Promise<any> {
    const row = await this.issueRepo.findOne({
      where: { reportCode: 'profit-loss', period },
    })
    if (row) await this.issueRepo.remove(row)
    return { issued: false, reportCode: 'profit-loss', period }
  }

  // ==================== 内部 ====================


  /**
   * 计算期间内各科目的发生额净额。
   * 直接取期间内的凭证分录，并排除期末结转凭证；
   * 不能再拿两个期末余额相减，否则已结转期间的损益类科目会全部变成 0。
   */
  private async currentPeriodAmounts(
    startPeriod: number,
    endPeriod: number,
    accounts: Account[],
    includeUnapproved: boolean,
  ): Promise<(code: string) => number> {
    const amounts = await this.booksService.getPeriodAmounts(
      startPeriod,
      endPeriod,
      includeUnapproved,
      true,
    )
    const accountByCode = new Map(accounts.map((a) => [a.code, a]))
    return (code: string): number => {
      const account = accountByCode.get(code)
      if (!account) return 0
      const agg = amounts.get(account.id)
      if (!agg) return 0
      const sign = account.direction === BalanceDirection.DEBIT ? 1 : -1
      return fromCents(sign * (toCents(agg.debit) - toCents(agg.credit)))
    }
  }
}
