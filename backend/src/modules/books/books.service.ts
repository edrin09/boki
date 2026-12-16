import { Injectable } from '@nestjs/common'
import { BadRequestException, NotFoundException } from '@nestjs/common'
import { Account } from '../../entities/account.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { InitialBalance } from '../../entities/initial-balance.entity'
import { Partner } from '../../entities/partner.entity'
import { Department } from '../../entities/department.entity'
import { Project } from '../../entities/project.entity'
import { Employee } from '../../entities/hr.entity'
import { AccountCategory, BalanceDirection, VoucherSource, VoucherStatus } from '../../common/enums'
import { toCents, fromCents } from '../../common/utils/money.util'
import { currentPeriod, periodToYear, yearStartDate } from '../../common/utils/date.util'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import type { BooksQueryDto, LedgerQueryDto } from './dto/books.dto'
import {
  AmountSet,
  BalanceEntryRow,
  aggregateBalances,
  aggregatePeriodAmounts,
  applyEntryToRunning,
  categoryTotalsFromBalances,
  computeRunningBalance,
  describeRunning,
  emptyAmount,
  signedCategoryTotalsFromBalances,
  splitBalanceColumns,
  toPeriodAmounts,
} from './balance-core'

/** 对外暴露的余额字段 */
export interface SerializedAmounts {
  openingDebit: number
  openingCredit: number
  openingBalance: number
  openingDirection: BalanceDirection
  periodDebit: number
  periodCredit: number
  closingDebit: number
  closingCredit: number
  closingBalance: number
  closingDirection: BalanceDirection
}

/** 分录 + 所属凭证的合并行（SQL 层 JOIN 后产出） */
interface EntryWithVoucher {
  id: string
  voucherId: string
  summary: string
  accountId: string
  accountCode: string
  accountName: string
  partnerId: string | null
  departmentId: string | null
  projectId: string | null
  employeeId: string | null
  debit: number | string
  credit: number | string
  sort: number
  period: number
  voucherDate: string
  word: string
  voucherNo: number
  status: string
}

/** 取数范围 */
export interface BalanceRange {
  startPeriod?: number
  endPeriod?: number
  fiscalYear?: number
}

/** 取数选项 */
export interface BalanceOptions {
  includeUnapproved?: boolean
  excludeClosing?: boolean
  accountId?: string
}

const TOTAL_KEYS = ['openingDebit', 'openingCredit', 'periodDebit', 'periodCredit', 'closingDebit', 'closingCredit'] as const

@Injectable()
export class BooksService {
  constructor(
    @InjectCompanyRepo(Account) private readonly accountRepo: CompanyScopedRepository<Account>,
    @InjectCompanyRepo(Voucher) private readonly voucherRepo: CompanyScopedRepository<Voucher>,
    @InjectCompanyRepo(VoucherEntry) private readonly entryRepo: CompanyScopedRepository<VoucherEntry>,
    @InjectCompanyRepo(InitialBalance)
    private readonly initialBalanceRepo: CompanyScopedRepository<InitialBalance>,
    @InjectCompanyRepo(Partner) private readonly partnerRepo: CompanyScopedRepository<Partner>,
    @InjectCompanyRepo(Department) private readonly deptRepo: CompanyScopedRepository<Department>,
    @InjectCompanyRepo(Project) private readonly projectRepo: CompanyScopedRepository<Project>,
    @InjectCompanyRepo(Employee) private readonly employeeRepo: CompanyScopedRepository<Employee>,
  ) {}

  // ==================== 公共计算内核 ====================

  /**
   * 统一取数入口（BK-09）：期初余额 + 凭证分录 → 科目六槽金额集合。
   * 纯计算由 balance-core 承担，本方法只负责按账套取数。
   * 期初口径（BK-04）：以「起始期间所在会计年度年初」为基准，
   * 该基准到 startPeriod 之前的发生额并入期初，保证跨年区间 = 分段累加。
   */
  async getBalances(
    range: BalanceRange = {},
    options: BalanceOptions = {},
  ): Promise<{
    balances: Map<string, AmountSet>
    accounts: Account[]
    startPeriod: number
    endPeriod: number
    fiscalYear: number
  }> {
    const endPeriod = range.endPeriod ?? currentPeriod()
    const startPeriod = range.startPeriod ?? endPeriod

    if (startPeriod > endPeriod) {
      throw new BadRequestException('起始期间不能大于结束期间')
    }

    // fiscalYear 与 yearStart 口径一致化：年初不得晚于起始期间
    let fiscalYear = range.fiscalYear ?? periodToYear(startPeriod)
    if (fiscalYear * 100 + 1 > startPeriod) fiscalYear = periodToYear(startPeriod)
    const yearStart = fiscalYear * 100 + 1

    const accounts = await this.accountRepo.find({ order: { code: 'ASC' } })

    const initialRows = await this.initialBalanceRepo.find({ where: { fiscalYear } })

    const entries = await this.loadEntriesWithVoucher({
      accountId: options.accountId,
      fromPeriod: yearStart,
      toPeriod: endPeriod,
      includeUnapproved: options.includeUnapproved,
      excludeClosing: options.excludeClosing,
    })

    const balances = aggregateBalances(
      accounts.map((a) => ({ id: a.id, parentId: a.parentId, direction: a.direction })),
      initialRows.map((r) => ({ accountId: r.accountId, direction: r.direction, amount: r.amount })),
      entries as BalanceEntryRow[],
      startPeriod,
    )

    return { balances, accounts, startPeriod, endPeriod, fiscalYear }
  }

  /** 兼容旧调用点：余额表/总账/试算平衡共用 */
  async computeBalances(query: BooksQueryDto): Promise<{
    balances: Map<string, AmountSet>
    accounts: Account[]
    startPeriod: number
    endPeriod: number
    fiscalYear: number
  }> {
    return this.getBalances(query, { includeUnapproved: query.includeUnapproved })
  }

  /**
   * SQL 层 JOIN 凭证表取分录（BK-06）：期间条件下推到 WHERE，
   * 排序为 voucherDate → word → voucherNo → sort，保证跨凭证时间线正确。
   */
  private async loadEntriesWithVoucher(params: {
    accountId?: string
    fromPeriod: number
    toPeriod: number
    includeUnapproved?: boolean
    excludeClosing?: boolean
  }): Promise<EntryWithVoucher[]> {
    const joinConditions = [
      'v.id = e.voucherId',
      'v.company_id = e.company_id',
      'v.period >= :fromPeriod',
      'v.period <= :toPeriod',
    ]
    if (params.includeUnapproved) {
      joinConditions.push('v.status IN (:...statuses)')
    } else {
      joinConditions.push('v.status = :approvedStatus')
    }
    if (params.excludeClosing) {
      // 列名必须与实体一致：voucher.entity.ts 的 sourceType 未指定 name，落库为 sourceType
      joinConditions.push('v.sourceType != :closingSource')
    }

    const qb = this.entryRepo
      .createQueryBuilder('e')
      .innerJoin(Voucher, 'v', joinConditions.join(' AND '))
      .select([
        'e.id AS id',
        'e.voucherId AS voucherId',
        'e.summary AS summary',
        'e.accountId AS accountId',
        'e.accountCode AS accountCode',
        'e.accountName AS accountName',
        'e.partnerId AS partnerId',
        'e.departmentId AS departmentId',
        'e.projectId AS projectId',
        'e.employeeId AS employeeId',
        'e.debit AS debit',
        'e.credit AS credit',
        'e.sort AS sort',
        'v.period AS period',
        'v.voucherDate AS voucherDate',
        'v.word AS word',
        'v.voucherNo AS voucherNo',
        'v.status AS status',
      ])
      .setParameters({
        fromPeriod: params.fromPeriod,
        toPeriod: params.toPeriod,
        approvedStatus: VoucherStatus.APPROVED,
        statuses: [VoucherStatus.APPROVED, VoucherStatus.DRAFT],
        closingSource: VoucherSource.CLOSING,
      })
      .orderBy('v.voucherDate', 'ASC')
      .addOrderBy('v.word', 'ASC')
      .addOrderBy('v.voucherNo', 'ASC')
      .addOrderBy('e.sort', 'ASC')

    if (params.accountId) qb.andWhere('e.accountId = :accountId', { accountId: params.accountId })

    const rows = await qb.getRawMany()
    return rows as EntryWithVoucher[]
  }

  /** 将 cents 汇总值转换为元 */
  private toAmount(cents: number): number {
    return fromCents(cents)
  }

  private serialize(set: AmountSet): SerializedAmounts {
    const openColumns = splitBalanceColumns(set.openDebit, set.openCredit)
    const openNormal = describeRunning(
      BalanceDirection.DEBIT,
      set.openDebit - set.openCredit,
    )
    const closeNormal = describeRunning(
      BalanceDirection.DEBIT,
      set.closeDebit - set.closeCredit,
    )
    return {
      openingDebit: this.toAmount(openColumns.debit),
      openingCredit: this.toAmount(openColumns.credit),
      openingBalance: this.toAmount(openNormal.amount),
      openingDirection: openNormal.direction,
      periodDebit: this.toAmount(set.periodDebit),
      periodCredit: this.toAmount(set.periodCredit),
      closingDebit: this.toAmount(set.closeDebit),
      closingCredit: this.toAmount(set.closeCredit),
      closingBalance: this.toAmount(closeNormal.amount),
      closingDirection: closeNormal.direction,
    }
  }

  // ==================== 总账 ====================

  /**
   * 总账：按科目 + 日期区间逐笔列出并计算余额。
   * 方向标签（BK-03）：running 正数为科目正常方向，负数为反方向。
   */
  async ledger(query: LedgerQueryDto & { accountId: string }): Promise<any> {
    const account = await this.accountRepo.findOne({ where: { id: query.accountId } })
    if (!account) throw new NotFoundException('会计科目不存在')

    const { balances, startPeriod, endPeriod, fiscalYear } = await this.getBalances(query, {
      includeUnapproved: query.includeUnapproved,
      accountId: account.id,
    })
    const accountSet = balances.get(account.id) ?? emptyAmount()

    const entries = await this.loadEntriesWithVoucher({
      accountId: account.id,
      fromPeriod: startPeriod,
      toPeriod: endPeriod,
      includeUnapproved: query.includeUnapproved,
    })

    const computed = computeRunningBalance(
      { direction: account.direction },
      accountSet.openDebit,
      accountSet.openCredit,
      entries.map((e) => ({ debitCents: toCents(e.debit), creditCents: toCents(e.credit) })),
    )

    const rows = entries.map((e, index) => {
      const step = computed.steps[index]
      return {
        voucherId: e.voucherId,
        period: e.period,
        voucherDate: e.voucherDate,
        word: e.word,
        voucherNo: e.voucherNo,
        summary: e.summary,
        debit: this.toAmount(toCents(e.debit)),
        credit: this.toAmount(toCents(e.credit)),
        direction: step.direction,
        balance: this.toAmount(step.amount),
        partnerId: e.partnerId,
        departmentId: e.departmentId,
        projectId: e.projectId,
        status: e.status,
      }
    })

    const periodDebit = entries.reduce<number>((acc, e) => acc + toCents(e.debit), 0)
    const periodCredit = entries.reduce<number>((acc, e) => acc + toCents(e.credit), 0)

    return {
      account: {
        id: account.id,
        code: account.code,
        name: account.name,
        fullName: account.fullName,
        category: account.category,
        direction: account.direction,
      },
      period: { startPeriod, endPeriod, fiscalYear },
      summary: {
        ...this.serialize(accountSet),
        periodDebit: this.toAmount(periodDebit),
        periodCredit: this.toAmount(periodCredit),
      },
      rows,
    }
  }

  // ==================== 明细账 ====================

  /**
   * 明细账：按科目 + 辅助核算组合展开。
   * 贷方科目余额落贷方列（BK-02）；维度筛选时期初按历史累计净发生额推算（BK-07）。
   */
  async subLedger(query: LedgerQueryDto & { accountId: string }): Promise<any> {
    const account = await this.accountRepo.findOne({ where: { id: query.accountId } })
    if (!account) throw new NotFoundException('会计科目不存在')

    const endPeriod = query.endPeriod ?? currentPeriod()
    const startPeriod = query.startPeriod ?? endPeriod
    if (startPeriod > endPeriod) {
      throw new BadRequestException('起始期间不能大于结束期间')
    }
    let fiscalYear = query.fiscalYear ?? periodToYear(startPeriod)
    if (fiscalYear * 100 + 1 > startPeriod) fiscalYear = periodToYear(startPeriod)
    const yearStart = fiscalYear * 100 + 1

    const dimensionFiltered = !!(
      query.partnerIds?.length ||
      query.departmentIds?.length ||
      query.projectIds?.length ||
      query.employeeIds?.length
    )

    const auxNames = await this.loadAuxNames()

    const groupKey = (e: {
      partnerId: string | null
      departmentId: string | null
      projectId: string | null
      employeeId: string | null
    }): string =>
      `${e.partnerId ?? '-'}|${e.departmentId ?? '-'}|${e.projectId ?? '-'}|${e.employeeId ?? '-'}`

    // 1) 期初：年度期初余额 + 期初基准到 startPeriod 之前的发生额
    const initialRows = await this.initialBalanceRepo.find({
      where: { fiscalYear, accountId: account.id },
    })
    const groups = new Map<
      string,
      { openDebit: number; openCredit: number; periodDebit: number; periodCredit: number }
    >()
    const ensure = (key: string) => {
      if (!groups.has(key)) {
        groups.set(key, { openDebit: 0, openCredit: 0, periodDebit: 0, periodCredit: 0 })
      }
      return groups.get(key)!
    }
    for (const row of initialRows) {
      const key = groupKey({
        partnerId: row.partnerId ?? null,
        departmentId: row.departmentId ?? null,
        projectId: row.projectId ?? null,
        employeeId: row.employeeId ?? null,
      })
      const g = ensure(key)
      if (row.direction === BalanceDirection.DEBIT) g.openDebit += toCents(row.amount)
      else g.openCredit += toCents(row.amount)
    }

    // 维度筛选时取全部历史，保证「维度期初 + 发生 = 期末」成立
    const fromPeriod = dimensionFiltered ? 0 : yearStart
    const entries = await this.loadEntriesWithVoucher({
      accountId: account.id,
      fromPeriod,
      toPeriod: endPeriod,
      includeUnapproved: query.includeUnapproved,
    })

    const entriesInRange: EntryWithVoucher[] = []
    for (const e of entries) {
      const key = groupKey(e)
      const g = ensure(key)
      if (e.period < startPeriod) {
        g.openDebit += toCents(e.debit)
        g.openCredit += toCents(e.credit)
      } else {
        g.periodDebit += toCents(e.debit)
        g.periodCredit += toCents(e.credit)
        entriesInRange.push(e)
      }
    }

    // 2) 生成按辅助组合分组的明细行（借贷列按净额拆分，与科目方向无关）
    const list = Array.from(groups.entries())
      .filter(
        ([key, g]) =>
          key !== '-|-|-|-' ||
          g.openDebit ||
          g.openCredit ||
          g.periodDebit ||
          g.periodCredit,
      )
      .map(([key, g]) => {
        const [partnerId, departmentId, projectId, employeeId] = key.split('|')
        const openColumns = splitBalanceColumns(g.openDebit, g.openCredit)
        const closeNet = g.openDebit - g.openCredit + g.periodDebit - g.periodCredit
        const closeColumns = splitBalanceColumns(closeNet, 0)
        return {
          key,
          partnerId: partnerId === '-' ? null : partnerId,
          partnerName: partnerId === '-' ? null : auxNames.partner.get(partnerId) ?? null,
          departmentId: departmentId === '-' ? null : departmentId,
          departmentName: departmentId === '-' ? null : auxNames.department.get(departmentId) ?? null,
          projectId: projectId === '-' ? null : projectId,
          projectName: projectId === '-' ? null : auxNames.project.get(projectId) ?? null,
          employeeId: employeeId === '-' ? null : employeeId,
          employeeName: employeeId === '-' ? null : auxNames.employee.get(employeeId) ?? null,
          openingDebit: this.toAmount(openColumns.debit),
          openingCredit: this.toAmount(openColumns.credit),
          periodDebit: this.toAmount(g.periodDebit),
          periodCredit: this.toAmount(g.periodCredit),
          closingDebit: this.toAmount(closeColumns.debit),
          closingCredit: this.toAmount(closeColumns.credit),
          entries: [] as any[],
        }
      })
      .filter((g) => {
        if (!query.partnerIds?.length) return true
        return !!g.partnerId && query.partnerIds.includes(g.partnerId)
      })
      .filter((g) => {
        if (!query.departmentIds?.length) return true
        return !!g.departmentId && query.departmentIds.includes(g.departmentId)
      })
      .filter((g) => {
        if (!query.projectIds?.length) return true
        return !!g.projectId && query.projectIds.includes(g.projectId)
      })
      .filter((g) => {
        if (!query.employeeIds?.length) return true
        return !!g.employeeId && query.employeeIds.includes(g.employeeId)
      })

    // 3) 明细行归属分组并逐笔累计
    const groupIndex = new Map(list.map((g) => [g.key, g]))
    const runningMap = new Map<string, number>()
    for (const g of list) {
      runningMap.set(
        g.key,
        applyEntryToRunning(account.direction, 0, toCents(g.openingDebit), toCents(g.openingCredit)),
      )
    }

    for (const e of entriesInRange) {
      const key = groupKey(e)
      const group = groupIndex.get(key)
      if (!group) continue
      const running = applyEntryToRunning(
        account.direction,
        runningMap.get(key) ?? 0,
        toCents(e.debit),
        toCents(e.credit),
      )
      runningMap.set(key, running)
      const described = describeRunning(account.direction, running)
      group.entries.push({
        voucherId: e.voucherId,
        period: e.period,
        voucherDate: e.voucherDate,
        word: e.word,
        voucherNo: e.voucherNo,
        summary: e.summary,
        debit: this.toAmount(toCents(e.debit)),
        credit: this.toAmount(toCents(e.credit)),
        direction: described.direction,
        balance: this.toAmount(described.amount),
        status: e.status,
      })
    }

    const totals = list.reduce(
      (acc, g) => ({
        openingDebit: acc.openingDebit + toCents(g.openingDebit),
        openingCredit: acc.openingCredit + toCents(g.openingCredit),
        periodDebit: acc.periodDebit + toCents(g.periodDebit),
        periodCredit: acc.periodCredit + toCents(g.periodCredit),
        closingDebit: acc.closingDebit + toCents(g.closingDebit),
        closingCredit: acc.closingCredit + toCents(g.closingCredit),
      }),
      {
        openingDebit: 0,
        openingCredit: 0,
        periodDebit: 0,
        periodCredit: 0,
        closingDebit: 0,
        closingCredit: 0,
      },
    )

    return {
      account: {
        id: account.id,
        code: account.code,
        name: account.name,
        fullName: account.fullName,
        category: account.category,
        direction: account.direction,
      },
      period: { startPeriod, endPeriod, fiscalYear },
      openingDerived: dimensionFiltered,
      openingNote: dimensionFiltered ? '维度期初为推算值（该维度历史累计净发生额）' : null,
      groups: list,
      totals: {
        openingDebit: this.toAmount(totals.openingDebit),
        openingCredit: this.toAmount(totals.openingCredit),
        periodDebit: this.toAmount(totals.periodDebit),
        periodCredit: this.toAmount(totals.periodCredit),
        closingDebit: this.toAmount(totals.closingDebit),
        closingCredit: this.toAmount(totals.closingCredit),
      },
    }
  }

  // ==================== 科目余额表 ====================

  /** 科目余额表：合计只累加明细科目（BK-01），避免父子重复累加 */
  async balanceTable(query: BooksQueryDto): Promise<any> {
    const { balances, accounts, startPeriod, endPeriod, fiscalYear } = await this.getBalances(query, {
      includeUnapproved: query.includeUnapproved,
    })

    const filterIds = query.accountIds?.length ? new Set(query.accountIds) : null
    const filterCodes = query.accountCodes?.length ? new Set(query.accountCodes) : null

    const rows = accounts
      .map((a) => {
        const set = balances.get(a.id)!
        const s = this.serialize(set)
        const hasAmount = TOTAL_KEYS.some((key) => s[key] !== 0)
        return {
          id: a.id,
          code: a.code,
          name: a.name,
          fullName: a.fullName,
          level: a.level,
          category: a.category,
          direction: a.direction,
          isLeaf: a.isLeaf,
          status: a.status,
          parentId: a.parentId,
          hasAmount,
          ...s,
        }
      })
      .filter((r) => {
        if (filterIds) return filterIds.has(r.id) || r.hasAmount
        if (filterCodes) return filterCodes.has(r.code) || r.hasAmount
        return r.hasAmount || !r.isLeaf
      })

    const leafRows = rows.filter((r) => r.isLeaf)
    const totals = leafRows.reduce(
      (acc, r) => ({
        openingDebit: acc.openingDebit + toCents(r.openingDebit),
        openingCredit: acc.openingCredit + toCents(r.openingCredit),
        periodDebit: acc.periodDebit + toCents(r.periodDebit),
        periodCredit: acc.periodCredit + toCents(r.periodCredit),
        closingDebit: acc.closingDebit + toCents(r.closingDebit),
        closingCredit: acc.closingCredit + toCents(r.closingCredit),
      }),
      {
        openingDebit: 0,
        openingCredit: 0,
        periodDebit: 0,
        periodCredit: 0,
        closingDebit: 0,
        closingCredit: 0,
      },
    )

    return {
      period: { startPeriod, endPeriod, fiscalYear },
      rows,
      totals: {
        openingDebit: this.toAmount(totals.openingDebit),
        openingCredit: this.toAmount(totals.openingCredit),
        periodDebit: this.toAmount(totals.periodDebit),
        periodCredit: this.toAmount(totals.periodCredit),
        closingDebit: this.toAmount(totals.closingDebit),
        closingCredit: this.toAmount(totals.closingCredit),
      },
    }
  }

  // ==================== 试算平衡表 ====================

  /**
   * 试算平衡表（BK-08）：借贷平衡 + 会计恒等式 + 逐科目方向校验，三项全通过才算平衡。
   */
  async trialBalance(query: BooksQueryDto): Promise<any> {
    const { balances, accounts, startPeriod, endPeriod, fiscalYear } = await this.getBalances(query, {
      includeUnapproved: query.includeUnapproved,
    })

    const rows = accounts
      .filter((a) => a.level === 1)
      .map((a) => {
        const set = balances.get(a.id)!
        const s = this.serialize(set)
        const net = toCents(s.closingDebit) - toCents(s.closingCredit)
        const abnormal =
          a.direction === BalanceDirection.DEBIT ? net < 0 : net > 0
        return {
          id: a.id,
          code: a.code,
          name: a.name,
          category: a.category,
          direction: a.direction,
          abnormal,
          ...s,
        }
      })
      .filter((r) => TOTAL_KEYS.some((key) => r[key] !== 0))

    const sums = rows.reduce(
      (acc, r) => ({
        openingDebit: acc.openingDebit + toCents(r.openingDebit),
        openingCredit: acc.openingCredit + toCents(r.openingCredit),
        periodDebit: acc.periodDebit + toCents(r.periodDebit),
        periodCredit: acc.periodCredit + toCents(r.periodCredit),
        closingDebit: acc.closingDebit + toCents(r.closingDebit),
        closingCredit: acc.closingCredit + toCents(r.closingCredit),
      }),
      {
        openingDebit: 0,
        openingCredit: 0,
        periodDebit: 0,
        periodCredit: 0,
        closingDebit: 0,
        closingCredit: 0,
      },
    )

    const debitCreditDifference = Math.abs(sums.closingDebit - sums.closingCredit)

    // 恒等式必须用统一会计符号口径：资产/成本按借方为正，负债/权益/损益按贷方为正。
    // 用按科目自身方向取正的 categoryTotalsFromBalances 会把费用算成正数，导致恒等式必然不平。
    const byCategory = signedCategoryTotalsFromBalances(balances, accounts)
    const assets = byCategory[AccountCategory.ASSET] ?? 0
    const liabilities = byCategory[AccountCategory.LIABILITY] ?? 0
    const equity = byCategory[AccountCategory.EQUITY] ?? 0
    const cost = byCategory[AccountCategory.COST] ?? 0
    const profit = byCategory[AccountCategory.PROFIT] ?? 0
    // 成本类（4001 生产成本等）在结转到库存商品前仍是存货，属资产方，故计入左侧。
    const equationDifference = assets + cost - liabilities - equity - profit

    const abnormalRows = rows
      .filter((r) => r.abnormal)
      .map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        expectedDirection: r.direction,
        closingDebit: r.closingDebit,
        closingCredit: r.closingCredit,
      }))

    const checks = {
      debitCredit: {
        pass: debitCreditDifference === 0,
        debitTotal: this.toAmount(sums.closingDebit),
        creditTotal: this.toAmount(sums.closingCredit),
        difference: this.toAmount(debitCreditDifference),
      },
      equation: {
        pass: equationDifference === 0,
        assets: this.toAmount(assets),
        cost: this.toAmount(cost),
        liabilities: this.toAmount(liabilities),
        equity: this.toAmount(equity),
        profit: this.toAmount(profit),
        difference: this.toAmount(equationDifference),
      },
      direction: {
        pass: abnormalRows.length === 0,
        abnormalRows,
      },
    }

    return {
      period: { startPeriod, endPeriod, fiscalYear },
      rows,
      totals: {
        openingDebit: this.toAmount(sums.openingDebit),
        openingCredit: this.toAmount(sums.openingCredit),
        periodDebit: this.toAmount(sums.periodDebit),
        periodCredit: this.toAmount(sums.periodCredit),
        closingDebit: this.toAmount(sums.closingDebit),
        closingCredit: this.toAmount(sums.closingCredit),
      },
      checks,
      balanced: checks.debitCredit.pass && checks.equation.pass && checks.direction.pass,
      difference: this.toAmount(debitCreditDifference),
    }
  }

  // ==================== 报表兼容入口（BK-09：全部收敛到 getBalances） ====================
  //
  // 下面四个方法过去各自取数（getPeriodAmounts 甚至重复实现了一遍分录聚合），
  // 口径容易与余额表/试算平衡表漂移。现在它们只做「调用 getBalances + 裁剪字段」，
  // 保留旧签名是为了不打断 report-pack / cash-bank / voice 插件已有的调用点。

  /** 按期间取所有科目期末余额（供报表使用） */
  async getClosingBalancesByCategory(
    endPeriod: number,
    fiscalYear: number,
    includeUnapproved = false,
  ): Promise<{ balances: Map<string, AmountSet>; accounts: Account[] }> {
    const result = await this.getBalances(
      { startPeriod: endPeriod, endPeriod, fiscalYear },
      { includeUnapproved },
    )
    return { balances: result.balances, accounts: result.accounts }
  }

  /**
   * 取指定期间区间的发生额（含父级汇总）。
   * excludeClosing=true 时排除期末结转凭证，避免损益类科目被结转分录冲平。
   * 口径与余额表完全一致：就是 getBalances 在 [startPeriod, endPeriod] 上的本期发生额。
   */
  async getPeriodAmounts(
    startPeriod: number,
    endPeriod: number,
    includeUnapproved = false,
    excludeClosing = false,
  ): Promise<Map<string, { debit: number; credit: number }>> {
    const { balances } = await this.getBalances(
      { startPeriod, endPeriod },
      { includeUnapproved, excludeClosing },
    )
    const cents = toPeriodAmounts(balances)
    const result = new Map<string, { debit: number; credit: number }>()
    for (const [accountId, value] of cents) {
      result.set(accountId, {
        debit: this.toAmount(value.debit),
        credit: this.toAmount(value.credit),
      })
    }
    return result
  }

  /** 取某科目在本年内的累计发生额（用于利润表本年累计，排除期末结转） */
  async getYearToDateAmounts(
    endPeriod: number,
    fiscalYear: number,
    includeUnapproved = false,
  ): Promise<Map<string, { debit: number; credit: number }>> {
    return this.getPeriodAmounts(fiscalYear * 100 + 1, endPeriod, includeUnapproved, true)
  }

  /** 按类别汇总期末余额（一级科目） */
  categoryTotals(
    balances: Map<string, AmountSet>,
    accounts: Account[],
  ): Record<AccountCategory, number> {
    const cents = categoryTotalsFromBalances(
      balances,
      accounts.map((a) => ({
        id: a.id,
        level: a.level,
        category: a.category,
        direction: a.direction,
      })),
    )
    const result: Record<string, number> = {}
    for (const [key, value] of Object.entries(cents)) {
      result[key] = this.toAmount(value)
    }
    return result as Record<AccountCategory, number>
  }

  /** 载入辅助核算名称 */
  private async loadAuxNames(): Promise<{
    partner: Map<string, string>
    department: Map<string, string>
    project: Map<string, string>
    employee: Map<string, string>
  }> {
    const [partners, depts, projects, employees] = await Promise.all([
      this.partnerRepo.find(),
      this.deptRepo.find(),
      this.projectRepo.find(),
      this.employeeRepo.find(),
    ])
    return {
      partner: new Map(partners.map((p) => [p.id, p.name])),
      department: new Map(depts.map((d) => [d.id, d.name])),
      project: new Map(projects.map((p) => [p.id, p.name])),
      employee: new Map(employees.map((e) => [e.id, e.name])),
    }
  }

  /** 当前年度起始日期（供报表使用） */
  fiscalYearStart(fiscalYear: number): string {
    return yearStartDate(fiscalYear * 100 + 1)
  }
}
