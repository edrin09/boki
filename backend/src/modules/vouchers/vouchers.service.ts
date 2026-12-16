import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { DataSource, EntityManager, In, Repository } from 'typeorm'
import { InjectRepository } from '@nestjs/typeorm'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { Receipt } from '../../entities/receipt.entity'
import { Account } from '../../entities/account.entity'
import { Partner } from '../../entities/partner.entity'
import { Department } from '../../entities/department.entity'
import { Project } from '../../entities/project.entity'
import {
  Employee,
  ExpenseClaim,
  Loan,
  Payroll,
  PayrollItem,
} from '../../entities/hr.entity'
import { CashFlow } from '../../entities/business.entity'
import { BankAccount } from '../../entities/bank-account.entity'
import { SysConfig } from '../../entities/sys-config.entity'
import { ReceiptStatus, CashBankBizType, VoucherSource, VoucherStatus } from '../../common/enums'
import { toCents, fromCents } from '../../common/utils/money.util'
import { composeCashSummary, isGenericSummary } from '../../common/utils/cash-summary.util'
import { toPeriod } from '../../common/utils/date.util'
import { recoverFilename } from '../../common/utils/filename.util'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { requireCompanyId } from '../../common/company/company-context'
import type { PageResult, PaginationQueryDto } from '../../common/dto/pagination.dto'
import type { SaveVoucherDto, VoucherEntryDto } from './dto/voucher.dto'
import { runVoucherGuards } from './voucher-guard.registry'
import { PeriodService } from '../period/period.service'

interface NormalizedEntry {
  summary: string
  accountId: string
  accountCode: string
  accountName: string
  partnerId: string | null
  departmentId: string | null
  projectId: string | null
  employeeId: string | null
  employeeName: string | null
  debit: number
  credit: number
  sort: number
  isBank: boolean
  isCash: boolean
}

@Injectable()
export class VouchersService {
  constructor(
    @InjectCompanyRepo(Voucher) private readonly voucherRepo: CompanyScopedRepository<Voucher>,
    @InjectCompanyRepo(VoucherEntry) private readonly entryRepo: CompanyScopedRepository<VoucherEntry>,
    @InjectCompanyRepo(Account) private readonly accountRepo: CompanyScopedRepository<Account>,
    @InjectCompanyRepo(Partner) private readonly partnerRepo: CompanyScopedRepository<Partner>,
    @InjectCompanyRepo(Department) private readonly deptRepo: CompanyScopedRepository<Department>,
    @InjectCompanyRepo(Project) private readonly projectRepo: CompanyScopedRepository<Project>,
    @InjectCompanyRepo(Employee) private readonly employeeRepo: CompanyScopedRepository<Employee>,
    @InjectCompanyRepo(Receipt) private readonly receiptRepo: CompanyScopedRepository<Receipt>,
    @InjectCompanyRepo(CashFlow) private readonly cashFlowRepo: CompanyScopedRepository<CashFlow>,
    @InjectCompanyRepo(BankAccount) private readonly bankAccountRepo: CompanyScopedRepository<BankAccount>,
    // sys_config 是全局参数表（无 company_id），不走公司隔离仓储
    @InjectRepository(SysConfig) private readonly configRepo: Repository<SysConfig>,
    @InjectCompanyRepo(Loan) private readonly loanRepo: CompanyScopedRepository<Loan>,
    @InjectCompanyRepo(ExpenseClaim) private readonly claimRepo: CompanyScopedRepository<ExpenseClaim>,
    @InjectCompanyRepo(Payroll) private readonly payrollRepo: CompanyScopedRepository<Payroll>,
    @InjectCompanyRepo(PayrollItem) private readonly payrollItemRepo: CompanyScopedRepository<PayrollItem>,
    private readonly dataSource: DataSource,
    private readonly periodService: PeriodService,
  ) {}

  // ==================== 查询 ====================

  /** 分页查询凭证 */
  async findAll(
    query: PaginationQueryDto & {
      period?: number
      status?: string
      word?: string
      accountId?: string
      startPeriod?: number
      endPeriod?: number
    },
  ): Promise<PageResult<any>> {
    const page = query.page ?? 1
    const pageSize = query.pageSize ?? 20

    const qb = this.voucherRepo.createQueryBuilder('v')

    if (query.period) {
      qb.andWhere('v.period = :period', { period: query.period })
    }
    if (query.startPeriod && query.endPeriod) {
      qb.andWhere('v.period BETWEEN :startPeriod AND :endPeriod', {
        startPeriod: query.startPeriod,
        endPeriod: query.endPeriod,
      })
    }
    if (query.status) qb.andWhere('v.status = :status', { status: query.status })
    if (query.word) qb.andWhere('v.word = :word', { word: query.word })

    // 按分录条件过滤：用子查询筛选凭证，避免关联带来的重复行
    const companyId = requireCompanyId()
    if (query.accountId) {
      qb.andWhere(
        `v.id IN (SELECT e.voucher_id FROM fin_voucher_entry e
                  WHERE e.account_id = :accountId AND e.company_id = :companyId)`,
        { accountId: query.accountId, companyId },
      )
    }
    if (query.keyword) {
      const kw = `%${query.keyword}%`
      qb.andWhere(
        `(v.remark LIKE :kw
          OR v.id IN (SELECT e.voucher_id FROM fin_voucher_entry e
                      WHERE e.company_id = :companyId
                        AND (e.summary LIKE :kw OR e.account_name LIKE :kw OR e.account_code LIKE :kw)))`,
        { kw, companyId },
      )
    }

    // 排序：凭证日期倒序（最新在前）→ 凭证字 → 凭证号升序。
    // 凭证号是在建单时按期间顺序分配的，与日期不一定同序；
    // 同一天内必须按凭证号升序排列，否则列表看起来像是乱序（如 0014/0008/0007/0006）。
    const [list, total] = await qb
      .orderBy('v.voucherDate', 'DESC')
      .addOrderBy('v.word', 'ASC')
      .addOrderBy('v.voucherNo', 'ASC')
      .addOrderBy('v.createdAt', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getManyAndCount()

    // 批量加载分录
    const entriesMap = await this.loadEntriesByVoucher(list.map((v) => v.id))

    // 批量加载来源票据（票据自动生成的凭证可回看原始 PDF/图片）
    const sourceReceipts = await this.loadSourceReceipts(list.map((v) => v.id))

    // 批量加载辅助核算名称：列表页按名称渲染辅助核算，只有 ID 会导致该列显示为空
    const allEntries = list.flatMap((v) => entriesMap.get(v.id) ?? [])
    const { partnerMap, deptMap, projectMap, employeeMap } = await this.loadAuxNames(allEntries)

    return {
      list: list.map((v) => ({
        ...this.toVo(v, entriesMap.get(v.id) ?? []),
        sourceReceipt: sourceReceipts.get(v.id) ?? null,
        entries: (entriesMap.get(v.id) ?? []).map((e) => ({
          id: e.id,
          summary: e.summary,
          accountId: e.accountId,
          accountCode: e.accountCode,
          accountName: e.accountName,
          partnerId: e.partnerId,
          partnerName: partnerMap.get(e.partnerId) ?? null,
          departmentId: e.departmentId,
          departmentName: deptMap.get(e.departmentId) ?? null,
          projectId: e.projectId,
          projectName: projectMap.get(e.projectId) ?? null,
          employeeId: e.employeeId,
          employeeName: employeeMap.get(e.employeeId) ?? e.employeeName ?? null,
          debit: e.debit,
          credit: e.credit,
          sort: e.sort,
        })),
      })),
      total,
      page,
      pageSize,
    }
  }

  /** 批量按凭证ID 加载分录 */
  private async loadEntriesByVoucher(voucherIds: string[]): Promise<Map<string, VoucherEntry[]>> {
    const result = new Map<string, VoucherEntry[]>()
    if (!voucherIds.length) return result
    const entries = await this.entryRepo
      .createQueryBuilder('e')
      .where('e.voucherId IN (:...ids)', { ids: voucherIds })
      .orderBy('e.sort', 'ASC')
      .getMany()
    for (const e of entries) {
      if (!result.has(e.voucherId)) result.set(e.voucherId, [])
      result.get(e.voucherId)!.push(e)
    }
    return result
  }

  /**
   * 批量加载来源票据：fin_receipt.voucher_id 指向凭证（generateDraft 写入），
   * 凭证侧经此反查即可展示原始票据文件，存量数据同样生效。
   */
  private async loadSourceReceipts(
    voucherIds: string[],
  ): Promise<Map<string, { id: string; fileName: string; mimeType: string; receiptType: string; receiptTypeName: string }>> {
    const map = new Map<string, { id: string; fileName: string; mimeType: string; receiptType: string; receiptTypeName: string }>()
    if (!voucherIds.length) return map
    const receipts = await this.receiptRepo.find({ where: { voucherId: In(voucherIds) } })
    for (const r of receipts) {
      if (!r.voucherId || map.has(r.voucherId)) continue
      map.set(r.voucherId, {
        id: r.id,
        fileName: recoverFilename(r.fileName) ?? r.fileName,
        mimeType: r.mimeType,
        receiptType: r.receiptType,
        receiptTypeName: r.receiptTypeName,
      })
    }
    return map
  }

  /** 凭证详情（含分录与辅助核算名称） */
  async findOne(id: string): Promise<any> {
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')

    const entries = await this.entryRepo.find({
      where: { voucherId: id },
      order: { sort: 'ASC' },
    })
    const { partnerMap, deptMap, projectMap, employeeMap } = await this.loadAuxNames(entries)
    const sourceReceipts = await this.loadSourceReceipts([id])

    return {
      ...this.toVo(voucher, entries),
      sourceReceipt: sourceReceipts.get(id) ?? null,
      entries: entries.map((e) => ({
        id: e.id,
        summary: e.summary,
        accountId: e.accountId,
        accountCode: e.accountCode,
        accountName: e.accountName,
        partnerId: e.partnerId,
        partnerName: partnerMap.get(e.partnerId) ?? null,
        departmentId: e.departmentId,
        departmentName: deptMap.get(e.departmentId) ?? null,
        projectId: e.projectId,
        projectName: projectMap.get(e.projectId) ?? null,
        employeeId: e.employeeId,
        employeeName: employeeMap.get(e.employeeId) ?? e.employeeName ?? null,
        debit: e.debit,
        credit: e.credit,
        sort: e.sort,
      })),
    }
  }

  /** 下一个可用凭证号 */
  async getNextVoucherNo(period: number, word = '记'): Promise<number> {
    const max = await this.voucherRepo
      .createQueryBuilder('v')
      .select('MAX(v.voucherNo)', 'max')
      .where('v.period = :period', { period })
      .andWhere('v.word = :word', { word })
      .getRawOne<{ max: number | null }>()
    return (max?.max ?? 0) + 1
  }

  /**
   * 员工辅助核算选项。
   *
   * 「备用金」等科目声明了 employee 辅助核算，凭证录入必须能选到人；
   * 员工档案表属于内核实体（插件未装也存在），这里提供只读选项接口，
   * 避免内核页面依赖 hr 插件。
   */
  async employeeOptions(): Promise<
    Array<{ id: string; code: string; name: string; departmentName: string | null }>
  > {
    const employees = await this.employeeRepo.find({
      where: { status: 1 },
      order: { code: 'ASC' },
    })
    if (!employees.length) return []
    const deptIds = Array.from(new Set(employees.map((e) => e.departmentId).filter(Boolean) as string[]))
    const depts = deptIds.length ? await this.deptRepo.find({ where: { id: In(deptIds) } }) : []
    const deptMap = new Map(depts.map((d) => [d.id, d.name]))
    return employees.map((e) => ({
      id: e.id,
      code: e.code,
      name: e.name,
      departmentName: e.departmentId ? (deptMap.get(e.departmentId) ?? null) : null,
    }))
  }

  // ==================== 辅助核算历史 ====================

  /**
   * 辅助核算档案的「往来历史」聚合。
   *
   * 凭证列表里点分录上的往来单位 / 员工 / 项目标签，光有档案信息（电话、税号）
   * 没有业务价值；用户真正要看的是这家单位、这个人历史上发生过哪些单据。
   * 这里一次把「相关凭证明细 + 收付款单 + 借款单 + 报销单 + 工资记录」聚合返回，
   * 避免前端为了一个抽屉连打四五个插件接口、还要各自处理权限降级。
   *
   * 纯只读聚合，不写库、不生成凭证。
   */
  async auxHistory(kind: string, id: string): Promise<any> {
    if (!id) throw new BadRequestException('缺少档案 ID')
    const rule: Record<string, { entryCol: 'partnerId' | 'employeeId' | 'projectId'; flowCol?: 'partnerId' | 'projectId' }> = {
      partner: { entryCol: 'partnerId', flowCol: 'partnerId' },
      employee: { entryCol: 'employeeId' },
      project: { entryCol: 'projectId', flowCol: 'projectId' },
    }
    const conf = rule[kind]
    if (!conf) throw new BadRequestException('不支持的辅助核算类型')

    const round2 = (n: number) => Number((Number(n) || 0).toFixed(2))

    // ---- 1. 相关凭证明细（按凭证归集） ----
    // 先找出「本档案参与的分录」用于金额合计，再按凭证取回该凭证的全部分录供展开查看。
    // 只返回相关分录会让展开后的借贷合计看起来不平（税金行、银行存款行被滤掉），
    // 也和抽屉文案「展开该凭证的全部分录」不符，故展开用全量分录 + related 标记。
    const relatedEntries = await this.entryRepo.find({
      where: { [conf.entryCol]: id } as any,
      order: { sort: 'ASC' } as any,
    })
    const relatedIds = new Set(relatedEntries.map((e) => e.id))
    const voucherIds = Array.from(new Set(relatedEntries.map((e) => e.voucherId)))
    const vouchers = voucherIds.length
      ? await this.voucherRepo.find({ where: { id: In(voucherIds) } })
      : []
    const voucherMap = new Map(vouchers.map((v) => [v.id, v]))
    const entriesByVoucher = await this.loadEntriesByVoucher(voucherIds)

    const grouped = new Map<string, any>()
    for (const e of relatedEntries) {
      const v = voucherMap.get(e.voucherId)
      // 期末结转损益是系统按损益类科目自动生成的，不是这家单位 / 这个人的业务，
      // 混在历史里只会让人以为「这个月又跟对方发生了一笔」
      if (!v || v.sourceType === VoucherSource.CLOSING) continue
      let item = grouped.get(v.id)
      if (!item) {
        item = {
          id: v.id,
          voucherDate: v.voucherDate,
          word: v.word,
          voucherNo: v.voucherNo,
          status: v.status,
          isReversal: Boolean(v.isReversal),
          remark: v.remark ?? '',
          debit: 0,
          credit: 0,
          entries: (entriesByVoucher.get(v.id) ?? []).map((row) => ({
            summary: row.summary,
            accountCode: row.accountCode,
            accountName: row.accountName,
            debit: Number(row.debit) || 0,
            credit: Number(row.credit) || 0,
            related: relatedIds.has(row.id),
          })),
        }
        grouped.set(v.id, item)
      }
      const debit = Number(e.debit) || 0
      const credit = Number(e.credit) || 0
      item.debit = round2(item.debit + debit)
      item.credit = round2(item.credit + credit)
    }
    const voucherList = Array.from(grouped.values()).sort((a, b) =>
      a.voucherDate === b.voucherDate ? b.voucherNo - a.voucherNo : a.voucherDate < b.voucherDate ? 1 : -1,
    )
    const totalDebit = round2(voucherList.reduce((s, v) => s + v.debit, 0))
    const totalCredit = round2(voucherList.reduce((s, v) => s + v.credit, 0))

    // ---- 2. 收付款单据（现金银行流水，往来单位 / 项目维度才有） ----
    let cashFlows: any[] = []
    if (conf.flowCol) {
      const rows = await this.cashFlowRepo.find({ where: { [conf.flowCol]: id } as any })
      cashFlows = rows
        .map((r) => ({
          id: r.id,
          bizDate: r.bizDate,
          bizType: r.bizType,
          amount: Number(r.amount) || 0,
          summary: r.summary ?? '',
          remark: r.remark ?? '',
          bankAccountName: r.bankAccountName ?? '',
          accountName: r.accountName ?? '',
          voucherId: r.voucherId ?? null,
        }))
        .sort((a, b) => (a.bizDate === b.bizDate ? 0 : a.bizDate < b.bizDate ? 1 : -1))
    }

    // ---- 3. 员工：借款单 / 报销单 / 工资发放 ----
    let loans: any[] = []
    let claims: any[] = []
    let payrolls: any[] = []
    if (kind === 'employee') {
      const loanRows = await this.loanRepo.find({ where: { employeeId: id } as any })
      loans = loanRows
        .map((l) => {
          const amount = Number(l.amount) || 0
          const repaid = Number(l.repaidAmount) || 0
          return {
            id: l.id,
            loanNo: l.loanNo,
            loanDate: l.loanDate,
            amount,
            repaidAmount: repaid,
            outstanding: l.status === 'repaid' ? 0 : round2(Math.max(amount - repaid, 0)),
            reason: l.reason ?? '',
            status: l.status,
            bankAccountName: l.bankAccountName ?? '',
            voucherId: l.voucherId ?? null,
            repayVoucherId: l.repayVoucherId ?? null,
          }
        })
        .sort((a, b) => (a.loanDate === b.loanDate ? 0 : a.loanDate < b.loanDate ? 1 : -1))

      const claimRows = await this.claimRepo.find({ where: { employeeId: id } as any })
      claims = claimRows
        .map((c) => ({
          id: c.id,
          claimNo: c.claimNo,
          claimDate: c.claimDate,
          amount: Number(c.totalAmount) || 0,
          claimType: c.claimType,
          loanNo: c.loanNo ?? '',
          status: c.status,
          remark: c.remark ?? '',
          voucherId: c.voucherId ?? null,
          payVoucherId: c.payVoucherId ?? null,
        }))
        .sort((a, b) => (a.claimDate === b.claimDate ? 0 : a.claimDate < b.claimDate ? 1 : -1))

      const itemRows = await this.payrollItemRepo.find({ where: { employeeId: id } as any })
      if (itemRows.length) {
        const payrollIds = Array.from(new Set(itemRows.map((i) => i.payrollId)))
        const payrollRows = await this.payrollRepo.find({ where: { id: In(payrollIds) } })
        const payrollMap = new Map(payrollRows.map((p) => [p.id, p]))
        payrolls = itemRows
          .map((i) => {
            const p = payrollMap.get(i.payrollId)
            return {
              id: i.id,
              payrollNo: p?.payrollNo ?? '',
              period: p?.period ?? 0,
              payDate: p?.payDate ?? '',
              gross: Number(i.gross) || 0,
              net: Number(i.net) || 0,
              loanDeduct: Number(i.loanDeduct) || 0,
              status: p?.status ?? '',
              voucherId: p?.voucherId ?? null,
              payVoucherId: p?.payVoucherId ?? null,
            }
          })
          .sort((a, b) => (a.period === b.period ? 0 : a.period < b.period ? 1 : -1))
      }
    }

    return {
      kind,
      id,
      totals: { debit: totalDebit, credit: totalCredit, net: round2(totalDebit - totalCredit) },
      vouchers: voucherList,
      cashFlows,
      loans,
      claims,
      payrolls,
    }
  }

  // ==================== 复制 / 红冲 ====================

  /**
   * 复制凭证：返回可直接用于新建的草稿数据（不落库）
   */
  async copyPayload(id: string): Promise<any> {
    const detail = await this.findOne(id)
    return {
      word: detail.word,
      // 复制时使用今天作为凭证日期，避免误改原凭证期间
      voucherDate: new Date().toISOString().slice(0, 10),
      remark: detail.remark ? `（复制自 ${detail.word}-${String(detail.voucherNo).padStart(4, '0')}）${detail.remark}` : '',
      entries: (detail.entries ?? []).map((e: any) => ({
        summary: e.summary,
        accountId: e.accountId,
        partnerId: e.partnerId ?? undefined,
        departmentId: e.departmentId ?? undefined,
        projectId: e.projectId ?? undefined,
        employeeId: e.employeeId ?? undefined,
        debit: Number(e.debit ?? 0),
        credit: Number(e.credit ?? 0),
      })),
    }
  }

  /**
   * 红字冲销：生成一张借贷方向相反的已审核凭证，并双向关联
   */
  async reverse(
    id: string,
    dto: { reversalDate?: string; reason?: string },
    operator: { id: string; nickname: string },
  ): Promise<any> {
    const original = await this.voucherRepo.findOne({ where: { id } })
    if (!original) throw new NotFoundException('凭证不存在')
    if (original.sourceType === VoucherSource.CLOSING) {
      throw new BadRequestException('结转凭证请通过「期末结转-取消结转」处理')
    }

    if (original.status === VoucherStatus.DRAFT) {
      throw new BadRequestException('仅「已审核」的凭证可以红冲，草稿请直接删除或修改')
    }
    if (original.status === VoucherStatus.CANCELLED) {
      throw new BadRequestException('已作废凭证无需红冲')
    }
    if (original.isReversal) {
      throw new BadRequestException('红冲凭证不能再次红冲')
    }
    if (original.reversedById) {
      throw new BadRequestException('该凭证已被红冲，不可重复红冲')
    }

    const entries = await this.entryRepo.find({
      where: { voucherId: id },
      order: { sort: 'ASC' },
    })
    if (entries.length < 2) throw new BadRequestException('原凭证分录异常，无法红冲')

    // 业务侧保护扩展点（如工资发放垫付资金占用锁定），须在生成红冲凭证前拦截
    await runVoucherGuards(original, 'reverse')

    const reversalDate = dto.reversalDate ?? new Date().toISOString().slice(0, 10)
    const originalLabel = `${original.word}-${String(original.voucherNo).padStart(4, '0')}`
    const reason = dto.reason ? `：${dto.reason}` : ''

    // 借贷方向整体对调，金额不变
    const reversed = await this.create(
      {
        word: original.word,
        voucherDate: reversalDate,
        entries: entries.map((e) => ({
          summary: e.summary ? `红冲 ${e.summary}` : '红字冲销',
          accountId: e.accountId,
          partnerId: e.partnerId ?? undefined,
          departmentId: e.departmentId ?? undefined,
          projectId: e.projectId ?? undefined,
          employeeId: e.employeeId ?? undefined,
          debit: Number(e.credit ?? 0),
          credit: Number(e.debit ?? 0),
        })),
        remark: `红字冲销 ${originalLabel} 号凭证${reason}`,
      },
      operator,
      true,
    )

    // 建立双向关联
    await this.voucherRepo.update({ id: reversed.id }, {
      isReversal: true,
      reversalOfId: id,
    })
    await this.voucherRepo.update({ id }, { reversedById: reversed.id })

    return {
      message: `已生成红字冲销凭证（${reversed.word}-${String(reversed.voucherNo).padStart(4, '0')}）`,
      original: await this.findOne(id),
      reversal: await this.findOne(reversed.id),
    }
  }

  // ==================== 写入 ====================

  /**
   * 新增凭证。
   *
   * `manager` 用于「业务单据 + 凭证」必须同生共死的场景（借款审核、报销审核）：
   * 调用方开事务后把 manager 传进来，凭证写在自己的事务里，随调用方一起提交/回滚。
   * 不传则自己开一个事务（普通手工记账）。
   */
  async create(
    dto: SaveVoucherDto,
    operator: { id: string; nickname: string },
    autoApprove = false,
    source?: { type: VoucherSource; id: string | null },
    manager?: EntityManager,
  ): Promise<any> {
    const period = toPeriod(dto.voucherDate)
    if (!period) throw new BadRequestException('凭证日期不合法')
    await this.assertPeriodOpen(period)

    const entries = await this.normalizeEntries(dto.entries)
    const totals = this.sumEntries(entries)

    const write = async (manager: EntityManager) => {
      const nextNo = await this.nextVoucherNoInTx(manager, period, dto.word)
      const companyId = requireCompanyId()
      const voucher = manager.create(Voucher, {
        companyId,
        voucherNo: nextNo,
        word: dto.word,
        period,
        voucherDate: dto.voucherDate.slice(0, 10),
        entryCount: entries.length,
        debitTotal: totals.debit,
        creditTotal: totals.credit,
        status: autoApprove ? VoucherStatus.APPROVED : VoucherStatus.DRAFT,
        attachments: dto.attachments ?? 0,
        remark: dto.remark ?? null,
        sourceType: source?.type ?? VoucherSource.MANUAL,
        sourceId: source?.id ?? null,
        createdBy: operator.id,
        createdByName: operator.nickname,
        approvedBy: autoApprove ? operator.id : null,
        approvedByName: autoApprove ? operator.nickname : null,
        approvedAt: autoApprove ? new Date() : null,
      })
      const savedVoucher = await manager.save(Voucher, voucher)

      const rows = entries.map((e) => {
        const { isBank, isCash, ...rest } = e as NormalizedEntry
        return manager.create(VoucherEntry, { ...rest, companyId, voucherId: savedVoucher.id })
      })
      await manager.save(VoucherEntry, rows)

      // 资金类凭证（分录含银行存款/现金科目）自动同步生成「现金银行」单据，
      // 保证资金台账完整。仅当来源不是 cash_bank 时联动（cash_bank 自身已建单据，避免重复/递归）。
      if (source?.type !== VoucherSource.CASH_BANK) {
        await this.syncCashFlowIfBank(savedVoucher, entries, companyId, operator, manager)
      }

      return this.toVo(savedVoucher, rows)
    }

    return manager ? write(manager) : this.dataSource.transaction(write)
  }

  /** 编辑凭证（仅草稿可编辑） */
  async update(
    id: string,
    dto: SaveVoucherDto,
    operator: { id: string; nickname: string },
    autoApprove = false,
  ): Promise<any> {
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    if (voucher.status === VoucherStatus.APPROVED) {
      throw new BadRequestException('凭证已审核，请先反审核后再修改')
    }
    if (voucher.status === VoucherStatus.CANCELLED) {
      throw new BadRequestException('已作废凭证不可修改')
    }
    if (voucher.sourceType === VoucherSource.CLOSING) {
      throw new BadRequestException('结转凭证不可直接修改，请通过「期末结转-取消结转」处理')
    }
    await this.assertPeriodOpen(voucher.period)
    void operator

    const period = toPeriod(dto.voucherDate)
    if (!period) throw new BadRequestException('凭证日期不合法')
    if (period !== voucher.period) await this.assertPeriodOpen(period)

    const entries = await this.normalizeEntries(dto.entries)
    const totals = this.sumEntries(entries)

    return this.dataSource.transaction(async (manager) => {
      let voucherNo = voucher.voucherNo
      if (period !== voucher.period || dto.word !== voucher.word) {
        voucherNo = await this.nextVoucherNoInTx(manager, period, dto.word)
      }

      await manager.delete(VoucherEntry, { voucherId: id })

      const rows = entries.map((e) =>
        manager.create(VoucherEntry, { ...e, companyId: requireCompanyId(), voucherId: id }),
      )
      await manager.save(VoucherEntry, rows)

      voucher.voucherNo = voucherNo
      voucher.word = dto.word
      voucher.period = period
      voucher.voucherDate = dto.voucherDate.slice(0, 10)
      voucher.entryCount = entries.length
      voucher.debitTotal = totals.debit
      voucher.creditTotal = totals.credit
      voucher.attachments = dto.attachments ?? 0
      voucher.remark = dto.remark ?? null
      if (autoApprove) {
        voucher.status = VoucherStatus.APPROVED
        voucher.approvedBy = operator.id
        voucher.approvedByName = operator.nickname
        voucher.approvedAt = new Date()
      }
      const saved = await manager.save(Voucher, voucher)
      return this.toVo(saved, rows)
    })
  }

  /** 删除凭证（仅草稿） */
  async remove(
    id: string,
    options?: { allowClosing?: boolean },
  ): Promise<{ message: string }> {
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    if (voucher.sourceType === VoucherSource.CLOSING && !options?.allowClosing) {
      throw new BadRequestException('结转凭证请通过「期末结转-取消结转」处理')
    }
    if (voucher.status === VoucherStatus.APPROVED) {
      throw new BadRequestException('已审核凭证不可删除，请先反审核')
    }
    await this.assertPeriodOpen(voucher.period, Boolean(options?.allowClosing))
    await runVoucherGuards(voucher, 'remove')
    await this.entryRepo.delete({ voucherId: id })
    await this.voucherRepo.delete({ id } as any)
    // 联动清理由本凭证派生的「现金银行」单据（create 时 syncCashFlowIfBank 写入）。
    // 不清理会留下指向已删凭证的孤儿流水，科目引用校验也会因此永远删不掉科目。
    await this.cashFlowRepo.delete({ voucherId: id } as any)
    // 联动释放引用该凭证的票据：清关联、状态回退，票据可重新归类入账
    // （否则票据记录带着旧 sha256 悬空，重新上传同一文件会被查重拦截，票据列表里也删不掉）
    await this.releaseReceiptsByVoucher(id)
    return { message: '删除成功' }
  }

  /** 删除凭证后释放引用它的票据：解除 voucherId 关联，状态回退到已解析 */
  private async releaseReceiptsByVoucher(voucherId: string): Promise<void> {
    const receipts = await this.receiptRepo.find({ where: { voucherId } })
    for (const r of receipts) {
      r.voucherId = null
      if (r.status === ReceiptStatus.CONFIRMED || r.status === ReceiptStatus.DRAFTED) {
        r.status = ReceiptStatus.PARSED
      }
      r.confirmedBy = null
      r.confirmedByName = null
      r.confirmedAt = null
      await this.receiptRepo.save(r)
    }
  }

  /** 审核 */
  async approve(id: string, operator: { id: string; nickname: string }): Promise<any> {
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    if (voucher.status === VoucherStatus.APPROVED) {
      throw new BadRequestException('该凭证已审核')
    }
    if (voucher.status === VoucherStatus.CANCELLED) {
      throw new BadRequestException('已作废凭证不可审核')
    }
    await this.assertPeriodOpen(voucher.period, voucher.sourceType === VoucherSource.CLOSING)

    // 审核前再次校验借贷平衡，防止历史数据异常
    const entries = await this.entryRepo.find({ where: { voucherId: id } })
    if (entries.length < 2) throw new BadRequestException('凭证分录不足两条，不能审核')
    const totals = this.sumEntries(entries)
    if (totals.debit !== totals.credit) {
      throw new BadRequestException('借贷不平衡，不能审核')
    }

    voucher.status = VoucherStatus.APPROVED
    voucher.approvedBy = operator.id
    voucher.approvedByName = operator.nickname
    voucher.approvedAt = new Date()
    const saved = await this.voucherRepo.save(voucher)
    return this.toVo(saved)
  }

  /** 反审核 */
  async unapprove(id: string, options?: { allowClosing?: boolean }): Promise<any> {
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    if (voucher.sourceType === VoucherSource.CLOSING && !options?.allowClosing) {
      throw new BadRequestException('结转凭证请通过「期末结转-取消结转」处理')
    }
    if (voucher.status !== VoucherStatus.APPROVED) {
      throw new BadRequestException('仅已审核凭证可以反审核')
    }
    await this.assertPeriodOpen(voucher.period, Boolean(options?.allowClosing))
    await runVoucherGuards(voucher, 'unapprove')
    voucher.status = VoucherStatus.DRAFT
    voucher.approvedBy = null
    voucher.approvedByName = null
    voucher.approvedAt = null
    const saved = await this.voucherRepo.save(voucher)
    return this.toVo(saved)
  }

  /** 作废 */
  async cancel(id: string, reason?: string): Promise<any> {
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    if (voucher.sourceType === VoucherSource.CLOSING) {
      throw new BadRequestException('结转凭证请通过「期末结转-取消结转」处理')
    }
    await this.assertPeriodOpen(voucher.period)
    if (voucher.status === VoucherStatus.CANCELLED) {
      throw new BadRequestException('该凭证已作废')
    }
    await runVoucherGuards(voucher, 'cancel')
    voucher.status = VoucherStatus.CANCELLED
    voucher.remark = reason ? `${voucher.remark ?? ''}（作废原因：${reason}）`.trim() : voucher.remark
    const saved = await this.voucherRepo.save(voucher)
    return this.toVo(saved)
  }

  /**
   * 由其他模块（现金银行 / 往来核销 / 其他收支）创建凭证
   *
   * `manager` 非空表示调用方已开事务，凭证写入并入该事务（见 create 的说明）。
   */
  async createFromSystem(
    params: {
      word: string
      voucherDate: string
      entries: VoucherEntryDto[]
      remark?: string
      sourceType: VoucherSource
      sourceId: string
      autoApprove?: boolean
    },
    operator: { id: string; nickname: string },
    manager?: EntityManager,
  ): Promise<Voucher> {
    return this.create(
      {
        word: params.word,
        voucherDate: params.voucherDate,
        entries: params.entries,
        remark: params.remark,
      },
      operator,
      params.autoApprove ?? true,
      { type: params.sourceType, id: params.sourceId },
      manager,
    ) as Promise<any>
  }

  // ==================== 内部方法 ====================

  /**
   * 期间闸门：以 fin_period 的结账状态为准（与是否已做期末结转彻底解耦）。
   *
   * 已结账/已锁定期间拒绝一切凭证写入；结转凭证自身的取消/删除由结账模块显式放行。
   */
  private async assertPeriodOpen(period: number, allowClosing = false): Promise<void> {
    await this.periodService.assertPeriodOpen(period, { allowClosing })
  }

  private async nextVoucherNoInTx(
    manager: EntityManager,
    period: number,
    word: string,
  ): Promise<number> {
    const row = await manager
      .createQueryBuilder(Voucher, 'v')
      .select('MAX(v.voucherNo)', 'max')
      .where('v.period = :period', { period })
      .andWhere('v.word = :word', { word })
      .andWhere('v.company_id = :companyId', { companyId: requireCompanyId() })
      .getRawOne<{ max: number | null }>()
    return (row?.max ?? 0) + 1
  }

  /**
   * 校验并规范化分录：借贷平衡、科目可用性、辅助核算必填
   */
  private async normalizeEntries(raw: VoucherEntryDto[]): Promise<NormalizedEntry[]> {
    const effective = raw.filter((e) => toCents(e.debit) !== 0 || toCents(e.credit) !== 0)
    if (effective.length < 2) {
      throw new BadRequestException('记账凭证至少需要两条有效分录（金额不为 0）')
    }

    const accountIds = Array.from(new Set(effective.map((e) => e.accountId)))
    const accounts = await this.accountRepo
      .createQueryBuilder('a')
      .where('a.id IN (:...ids)', { ids: accountIds })
      .getMany()
    const accountMap = new Map(accounts.map((a) => [a.id, a]))

    const partnerIds = effective.map((e) => e.partnerId).filter(Boolean) as string[]
    const deptIds = effective.map((e) => e.departmentId).filter(Boolean) as string[]
    const projectIds = effective.map((e) => e.projectId).filter(Boolean) as string[]
    const employeeIds = effective.map((e) => e.employeeId).filter(Boolean) as string[]

    const [partners, depts, projects, employees] = await Promise.all([
      partnerIds.length
        ? this.partnerRepo.createQueryBuilder('p').where('p.id IN (:...ids)', { ids: partnerIds }).getMany()
        : Promise.resolve([]),
      deptIds.length
        ? this.deptRepo.createQueryBuilder('d').where('d.id IN (:...ids)', { ids: deptIds }).getMany()
        : Promise.resolve([]),
      projectIds.length
        ? this.projectRepo.createQueryBuilder('pr').where('pr.id IN (:...ids)', { ids: projectIds }).getMany()
        : Promise.resolve([]),
      employeeIds.length
        ? this.employeeRepo.createQueryBuilder('e').where('e.id IN (:...ids)', { ids: employeeIds }).getMany()
        : Promise.resolve([]),
    ])
    const partnerSet = new Set(partners.map((p) => p.id))
    const deptSet = new Set(depts.map((d) => d.id))
    const projectSet = new Set(projects.map((p) => p.id))
    const employeeMap = new Map(employees.map((e) => [e.id, e.name]))

    // 现金 / 银行科目必须挂资金账户：否则资金台账与银行对账都取不到这笔流水
    const fundAccountCodes = new Set(
      (await this.bankAccountRepo.find()).map((b) => b.accountCode).filter(Boolean) as string[],
    )
    const maxAmountCents = await this.resolveMaxEntryAmountCents()

    const entries: NormalizedEntry[] = []
    let debit = 0
    let credit = 0

    effective.forEach((e, index) => {
      const rowNo = index + 1
      const account = accountMap.get(e.accountId)
      if (!account) throw new BadRequestException(`第 ${rowNo} 行：会计科目不存在`)
      if (account.status !== 1) {
        throw new BadRequestException(`第 ${rowNo} 行：科目「${account.fullName}」已禁用`)
      }
      if (!account.isLeaf) {
        throw new BadRequestException(`第 ${rowNo} 行：科目「${account.fullName}」不是明细科目，不能记账`)
      }

      const d = toCents(e.debit)
      const c = toCents(e.credit)
      if (d > 0 && c > 0) {
        throw new BadRequestException(`第 ${rowNo} 行：借方与贷方不能同时有金额`)
      }
      if (d === 0 && c === 0) {
        throw new BadRequestException(`第 ${rowNo} 行：请填写借方或贷方金额`)
      }

      // 摘要必填：财务凭证的摘要承担「业务事由」的记录职责，缺失后无法审计追溯
      const summary = (e.summary ?? '').trim()
      if (!summary) {
        throw new BadRequestException(`第 ${rowNo} 行：摘要不能为空`)
      }

      // 金额上限：账套可通过 sys_config 的 voucher.entryMaxAmount 配置，防止漏小数点等录入事故
      if (maxAmountCents > 0) {
        const amount = Math.max(d, c)
        if (amount > maxAmountCents) {
          throw new BadRequestException(
            `第 ${rowNo} 行：单条分录金额 ${fromCents(amount).toFixed(2)} 超过账套上限 ${fromCents(maxAmountCents).toFixed(2)}`,
          )
        }
      }

      // 现金 / 银行科目必须挂资金账户（fin_bank_account.account_code）
      if ((account.isBank || account.isCash) && !fundAccountCodes.has(account.code)) {
        throw new BadRequestException(
          `第 ${rowNo} 行：科目「${account.fullName}」是${account.isBank ? '银行' : '现金'}科目，请先在资金账户中绑定该科目`,
        )
      }

      const types: string[] = (account.auxiliaryTypes ?? []) as unknown as string[]
      if (types.includes('partner') && !e.partnerId) {
        throw new BadRequestException(`第 ${rowNo} 行：科目「${account.fullName}」需指定往来单位`)
      }
      if (types.includes('department') && !e.departmentId) {
        throw new BadRequestException(`第 ${rowNo} 行：科目「${account.fullName}」需指定部门`)
      }
      if (types.includes('project') && !e.projectId) {
        throw new BadRequestException(`第 ${rowNo} 行：科目「${account.fullName}」需指定项目`)
      }
      if (types.includes('employee') && !e.employeeId) {
        throw new BadRequestException(`第 ${rowNo} 行：科目「${account.fullName}」需指定员工`)
      }
      if (e.partnerId && !partnerSet.has(e.partnerId)) {
        throw new BadRequestException(`第 ${rowNo} 行：往来单位不存在`)
      }
      if (e.departmentId && !deptSet.has(e.departmentId)) {
        throw new BadRequestException(`第 ${rowNo} 行：部门不存在`)
      }
      if (e.projectId && !projectSet.has(e.projectId)) {
        throw new BadRequestException(`第 ${rowNo} 行：项目不存在`)
      }
      if (e.employeeId && !employeeMap.has(e.employeeId)) {
        throw new BadRequestException(`第 ${rowNo} 行：员工不存在`)
      }

      debit += d
      credit += c
      entries.push({
        summary,
        accountId: account.id,
        accountCode: account.code,
        accountName: account.name,
        // 辅助核算保留策略：只要用户在凭证里显式选择、且对应档案存在（上方已校验），
        // 就原样保留，不再因科目未声明该维度而静默清空。
        // 科目的「辅助核算声明」表达的是必填约束（见上方 types.includes 检查），
        // 而业务归属（如某笔收款归属某项目）与科目是否声明是两个独立概念：
        //   - 科目声明的维度 = 必填，未选则报错；
        //   - 科目未声明的维度 = 可选，用户挂了就用于项目/往来台账归集。
        // 历史凭证（如记-0007：银行存款挂项目、应收账款挂项目+往来）依赖此行为，
        // 旧的反向清空会导致「选了项目保存后项目消失 / 编辑时挂不上」。
        partnerId: e.partnerId || null,
        departmentId: e.departmentId || null,
        projectId: e.projectId || null,
        employeeId: e.employeeId || null,
        employeeName: e.employeeId ? (employeeMap.get(e.employeeId) ?? null) : null,
        debit: fromCents(d),
        credit: fromCents(c),
        sort: rowNo,
        isBank: account.isBank,
        isCash: account.isCash,
      })
    })

    if (debit === 0) throw new BadRequestException('借方合计不能为 0')
    if (debit !== credit) {
      throw new BadRequestException(
        `借贷不平衡：借方合计 ${fromCents(debit).toFixed(2)}，贷方合计 ${fromCents(credit).toFixed(2)}，差额 ${fromCents(Math.abs(debit - credit)).toFixed(2)}`,
      )
    }

    return entries
  }

  /**
   * 账套可配的单条分录金额上限（分）；未配置或配置非法时返回 0 表示不限制。
   *
   * 配置项：sys_config.key = 'voucher.entryMaxAmount'，value 为「元」。
   * 默认不设上限，避免影响既有账套；需要防录入事故的账套自行配置。
   */
  private async resolveMaxEntryAmountCents(): Promise<number> {
    const row = await this.configRepo.findOne({ where: { key: 'voucher.entryMaxAmount' } })
    if (!row?.value) return 0
    const value = Number(row.value)
    if (!Number.isFinite(value) || value <= 0) return 0
    return toCents(value)
  }

  /** 汇总分录金额（分级比较，避免浮点误差） */
  private sumEntries(entries: Array<{ debit: number; credit: number }>): {
    debit: number
    credit: number
  } {
    let debit = 0
    let credit = 0
    for (const e of entries) {
      debit += toCents(e.debit)
      credit += toCents(e.credit)
    }
    return { debit: fromCents(debit), credit: fromCents(credit) }
  }

  /**
   * 资金类凭证联动生成「现金银行」单据。
   *
   * 背景：现金银行页面（fin_cash_flow）只展示「现金银行单据」，而票据记账（OCR）、
   * AI 语音记账、工资、借款等业务路径直接调 create() 生成凭证、从不写 CashFlow，
   * 导致资金台账缺失。这里在凭证落库后统一补一条 CashFlow，保证「凭证 ↔ 资金单据」一致。
   *
   * 规则：
   * - 仅当分录含资金类科目（isBank/isCash）时联动；
   * - 资金科目在借方 → 收款（receipt），在贷方 → 付款（payment）；
   * - 对方科目取凭证中「非资金」的另一条分录；
   * - 反查 BankAccount（accountCode 匹配）拿资金账户；现金类无账户则跳过；
   * - 内部转账（两笔都是资金类）不在此处理（由现金银行手工录入）；
   * - 结转/期末等无资金分录的凭证自然不触发。
   */
  private async syncCashFlowIfBank(
    voucher: Voucher,
    entries: NormalizedEntry[],
    companyId: string,
    operator: { id: string; nickname: string },
    manager: EntityManager,
  ): Promise<void> {
    const bankEntries = entries.filter((e) => e.isBank || e.isCash)
    if (bankEntries.length === 0) return
    // 内部转账（两笔及以上资金分录，如 银行↔现金/银行↔银行）不在此联动，避免方向误判
    if (bankEntries.length > 1) return

    const bankEntry = bankEntries[0]
    const counter = entries.find((e) => e !== bankEntry)
    if (!counter) return

    // 方向：资金科目借方 = 流入(收款)；贷方 = 流出(付款)
    const isInflow = toCents(bankEntry.debit) > 0
    const bizType = isInflow ? CashBankBizType.RECEIPT : CashBankBizType.PAYMENT
    const amount = isInflow ? bankEntry.debit : bankEntry.credit

    // 反查资金账户（仅银行存款/现金科目关联了 BankAccount 时才建单据）
    // CompanyScopedRepository 会自动追加 company_id 过滤，无需显式传 companyId
    const bank = await this.bankAccountRepo.findOne({
      where: { accountCode: bankEntry.accountCode },
    })
    if (!bank) return

    // 摘要：分录摘要优先；若只是「汇款汇入」这类银行原文，按「动作+往来单位+款项性质」兜底
    let cashSummary = counter.summary || voucher.remark || ''
    if (isGenericSummary(cashSummary)) {
      const partnerName = counter.partnerId
        ? ((await this.partnerRepo.findOne({ where: { id: counter.partnerId } }))?.name ?? '')
        : ''
      cashSummary = composeCashSummary({
        bizType,
        partnerName,
        counterAccountCode: counter.accountCode,
        counterAccountName: counter.accountName,
        rawSummary: cashSummary,
      })
    }

    const cashFlow = manager.create(CashFlow, {
      companyId,
      bizType,
      bizDate: voucher.voucherDate,
      bankAccountId: bank.id,
      bankAccountName: bank.name,
      accountId: counter.accountId,
      accountName: counter.accountName,
      toBankAccountId: null,
      toBankAccountName: null,
      toAccountId: null,
      partnerId: counter.partnerId,
      departmentId: counter.departmentId,
      projectId: counter.projectId,
      amount: fromCents(toCents(amount)),
      summary: cashSummary,
      voucherId: voucher.id,
      createdBy: operator.id,
      createdByName: operator.nickname,
      remark: voucher.remark ?? null,
    })
    await manager.save(CashFlow, cashFlow)
  }

  private async loadAuxNames(entries: VoucherEntry[]): Promise<{
    partnerMap: Map<string, string>
    deptMap: Map<string, string>
    projectMap: Map<string, string>
    employeeMap: Map<string, string>
  }> {
    const partnerIds = entries.map((e) => e.partnerId).filter(Boolean) as string[]
    const deptIds = entries.map((e) => e.departmentId).filter(Boolean) as string[]
    const projectIds = entries.map((e) => e.projectId).filter(Boolean) as string[]
    const employeeIds = entries.map((e) => e.employeeId).filter(Boolean) as string[]

    const [partners, depts, projects, employees] = await Promise.all([
      partnerIds.length ? this.partnerRepo.find({ where: { id: In(partnerIds) } }) : Promise.resolve([]),
      deptIds.length ? this.deptRepo.find({ where: { id: In(deptIds) } }) : Promise.resolve([]),
      projectIds.length ? this.projectRepo.find({ where: { id: In(projectIds) } }) : Promise.resolve([]),
      employeeIds.length ? this.employeeRepo.find({ where: { id: In(employeeIds) } }) : Promise.resolve([]),
    ])

    return {
      partnerMap: new Map(partners.map((p) => [p.id, p.name])),
      deptMap: new Map(depts.map((d) => [d.id, d.name])),
      projectMap: new Map(projects.map((p) => [p.id, p.name])),
      employeeMap: new Map(employees.map((e) => [e.id, e.name])),
    }
  }

  private toVo(voucher: Voucher, entries: VoucherEntry[] = []): any {
    return {
      id: voucher.id,
      voucherNo: voucher.voucherNo,
      word: voucher.word,
      period: voucher.period,
      voucherDate: voucher.voucherDate,
      entryCount: voucher.entryCount,
      debitTotal: voucher.debitTotal,
      creditTotal: voucher.creditTotal,
      status: voucher.status,
      isReversal: voucher.isReversal ?? false,
      reversalOfId: voucher.reversalOfId ?? null,
      reversedById: voucher.reversedById ?? null,
      attachments: voucher.attachments,
      remark: voucher.remark,
      sourceType: voucher.sourceType,
      sourceId: voucher.sourceId,
      createdByName: voucher.createdByName,
      approvedByName: voucher.approvedByName,
      approvedAt: voucher.approvedAt,
      createdAt: voucher.createdAt,
      updatedAt: voucher.updatedAt,
      entries: entries.map((e) => ({
        id: e.id,
        summary: e.summary,
        accountId: e.accountId,
        accountCode: e.accountCode,
        accountName: e.accountName,
        partnerId: e.partnerId,
        departmentId: e.departmentId,
        projectId: e.projectId,
        employeeId: e.employeeId,
        employeeName: e.employeeName,
        debit: e.debit,
        credit: e.credit,
        sort: e.sort,
      })),
    }
  }
}