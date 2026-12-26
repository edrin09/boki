import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common'
import { DataSource, EntityManager, In, Repository } from 'typeorm'
import * as XLSX from 'xlsx'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { InjectRepository } from '@nestjs/typeorm'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherSeq } from '../../entities/voucher-seq.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { VoucherEntryAux } from '../../entities/aux-value.entity'
import { AuxValueService } from '../auxiliary/aux-value.service'
import { CORE_AUX_FIELDS } from '../auxiliary/aux-value.service'
import { VoucherRevision } from '../../entities/voucher-revision.entity'
import { VoucherStatusLog } from '../../entities/voucher-status-log.entity'
import { VoucherAttachment } from '../../entities/voucher-attachment.entity'
import { VoucherPrintLog } from '../../entities/voucher-print-log.entity'
import { VoucherReceipt } from '../../entities/voucher-receipt.entity'
import { Account } from '../../entities/account.entity'
import { Partner } from '../../entities/partner.entity'
import { Department } from '../../entities/department.entity'
import { Project } from '../../entities/project.entity'
import { Employee } from '../../entities/hr.entity'
import { BankReconcileMatch, BankStmtRow, BankStmtStatus, CashFlow } from '../../entities/business.entity'
import { BankAccount } from '../../entities/bank-account.entity'
import { SysConfig } from '../../entities/sys-config.entity'
import { Company } from '../../entities/company.entity'
import { CashBankBizType, VoucherSource, VoucherStatus } from '../../common/enums'
import { toCents, fromCents } from '../../common/utils/money.util'
import { composeCashSummary, isGenericSummary } from '../../common/utils/cash-summary.util'
import { toPeriod, periodEndDate } from '../../common/utils/date.util'
import { recoverFilename } from '../../common/utils/filename.util'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { requireCompanyId } from '../../common/company/company-context'
import { DataScopeService } from '../../common/company/data-scope.service'
import { DEFAULT_ALLOW_SELF_APPROVAL } from '../../common/company/company.constants'
import type { PageResult, PaginationQueryDto } from '../../common/dto/pagination.dto'
import type { SaveVoucherDto, VoucherEntryDto, ExportVouchersDto } from './dto/voucher.dto'
import { runVoucherGuards } from './voucher-guard.registry'
import { assertOperatorPermission, type VoucherOperator } from './voucher-permission.util'
import { runVoucherLifecycleHooks, runVoucherWriteChecks, type VoucherLifecycleAction } from './voucher-lifecycle.registry'
import { findContractLinker } from '../ai-bridge/contract-linker.registry'
import {
  collectAuxHistory,
  collectEvidenceReceipts,
  collectSourceReceipts,
  findVoucherProvider,
  runAfterVoucherRemoved,
  runVoucherStatusChangedInTx,
} from './voucher-provider.registry'
import { PeriodService } from '../period/period.service'
import { SystemService } from '../system/system.service'
import { readAttachment, writeAttachment } from '../../vault/attachment-cipher'
import { BusinessPdfService } from '../../common/pdf/business-pdf.service'
import { calcTaxFromBase, normalizeTaxRatePercent, splitTaxInclusive } from '../../common/utils/tax.util'

/** approve() 的内部受控选项：证据豁免（不走 HTTP，仅限服务层受信调用） */
export interface VoucherApproveOptions {
  evidenceWaiver?: {
    /** 豁免原因（必填，写入审计日志） */
    reason: string
    /** 来源，如 voice */
    source?: string
    /** 关联的 AI 审计记录 ID（语音指令审计） */
    auditId?: string
  }
}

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
  aux: Record<string, string>
  auxNames: Record<string, string>
  debit: number
  credit: number
  sort: number
  isBank: boolean
  isCash: boolean
  taxRate: number | null
  taxAmount: number
  taxBase: number
}

// VO-12：better-sqlite3 单连接下，多个请求各自 dataSource.transaction 交错会互相嵌套/争抢写锁；
// 凭证写入事务在这里排队串行执行，保证号段自增与凭证插入原子且不重号。
let voucherTxTail: Promise<unknown> = Promise.resolve()
function withVoucherTxLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = voucherTxTail.then(fn, fn)
  voucherTxTail = run.then(() => undefined, () => undefined)
  return run
}

function isRetryableVoucherWriteError(err: any): boolean {
  const code = String(err?.code ?? err?.driverError?.code ?? '')
  const msg = String(err?.message ?? '')
  return (
    code.startsWith('SQLITE_BUSY') ||
    code === 'SQLITE_LOCKED' ||
    /UNIQUE constraint failed: fin_voucher|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
  )
}

@Injectable()
export class VouchersService {
  private readonly logger = new Logger(VouchersService.name)

  constructor(
    @InjectCompanyRepo(Voucher) private readonly voucherRepo: CompanyScopedRepository<Voucher>,
    @InjectCompanyRepo(VoucherEntry) private readonly entryRepo: CompanyScopedRepository<VoucherEntry>,
    @InjectCompanyRepo(VoucherRevision) private readonly revisionRepo: CompanyScopedRepository<VoucherRevision>,
    @InjectCompanyRepo(VoucherStatusLog) private readonly statusLogRepo: CompanyScopedRepository<VoucherStatusLog>,
    @InjectCompanyRepo(VoucherAttachment) private readonly attachmentRepo: CompanyScopedRepository<VoucherAttachment>,
    @InjectCompanyRepo(VoucherPrintLog) private readonly printLogRepo: CompanyScopedRepository<VoucherPrintLog>,
    @InjectCompanyRepo(VoucherReceipt) private readonly voucherReceiptRepo: CompanyScopedRepository<VoucherReceipt>,
    @InjectCompanyRepo(Account) private readonly accountRepo: CompanyScopedRepository<Account>,
    @InjectCompanyRepo(Partner) private readonly partnerRepo: CompanyScopedRepository<Partner>,
    @InjectCompanyRepo(Department) private readonly deptRepo: CompanyScopedRepository<Department>,
    @InjectCompanyRepo(Project) private readonly projectRepo: CompanyScopedRepository<Project>,
    @InjectCompanyRepo(Employee) private readonly employeeRepo: CompanyScopedRepository<Employee>,
    @InjectCompanyRepo(CashFlow) private readonly cashFlowRepo: CompanyScopedRepository<CashFlow>,
    @InjectCompanyRepo(BankReconcileMatch) private readonly bankMatchRepo: CompanyScopedRepository<BankReconcileMatch>,
    @InjectCompanyRepo(BankStmtRow) private readonly bankStmtRowRepo: CompanyScopedRepository<BankStmtRow>,
    @InjectCompanyRepo(BankAccount) private readonly bankAccountRepo: CompanyScopedRepository<BankAccount>,
    // sys_config 是全局参数表（无 company_id），不走公司隔离仓储
    @InjectRepository(SysConfig) private readonly configRepo: Repository<SysConfig>,
    private readonly dataSource: DataSource,
    private readonly periodService: PeriodService,
    // SystemModule 是 @Global 且已 export SystemService，这里直接注入即可
    private readonly systemService: SystemService,
    private readonly dataScope: DataScopeService,
    private readonly pdf: BusinessPdfService,
    private readonly auxValue: AuxValueService,
  ) {}

  /** IC-10：当前用户可见部门集合；all 范围返回 null（不受限） */
  private async visibleDeptIds(): Promise<string[] | null> {
    const scope = await this.dataScope.resolveCurrent()
    return scope.all ? null : scope.departmentIds
  }

  /** IC-10：范围外凭证与不存在统一按 404 处理（仅限制读，不改变写权限） */
  private async assertVoucherVisible(
    id: string,
    allowed?: string[] | null,
  ): Promise<void> {
    const deptIds = allowed === undefined ? await this.visibleDeptIds() : allowed
    if (deptIds === null) return
    if (deptIds.length === 0) throw new NotFoundException('凭证不存在')
    const count = await this.entryRepo
      .createQueryBuilder('e')
      .where('e.voucherId = :id', { id })
      .andWhere('e.departmentId IN (:...deptIds)', { deptIds })
      .getCount()
    if (count === 0) throw new NotFoundException('凭证不存在')
  }

  /**
   * 凭证生命周期审计留痕（AU-01 反审核 / AU-02 删除 / AU-03 作废 / 红冲）。
   *
   * 这四个动作都会改变账务数据的法律效力，必须留下「谁、何时、对哪张凭证、
   * 为什么」四要素。失败尝试同样要记——被拦截的越权操作本身就是审计线索，
   * 只记成功会让「有人试图作废已审核凭证」这种事件完全消失。
   * params 里带金额与凭证号快照：凭证后续被修改，也能还原操作当时的样子。
   */
  private async auditVoucherLifecycle(params: {
    action: string
    method: string
    path: string
    voucher: Voucher
    operator: VoucherOperator
    reason?: string | null
    success?: boolean
    errorMsg?: string
    extra?: Record<string, any>
    before?: any
    after?: any
  }): Promise<void> {
    const { voucher, operator } = params
    const extraObj = (params.extra ?? {}) as Record<string, any>
    const before = params.before !== undefined ? params.before : (extraObj.status !== undefined ? { status: extraObj.status, debitTotal: Number(voucher.debitTotal ?? 0), creditTotal: Number(voucher.creditTotal ?? 0) } : undefined)
    const after = params.after !== undefined ? params.after : (extraObj.status !== undefined ? { status: voucher.status, debitTotal: Number(voucher.debitTotal ?? 0), creditTotal: Number(voucher.creditTotal ?? 0) } : undefined)
    await this.systemService.record({
      entityType: 'voucher',
      recordId: voucher.id,
      beforeValue: before === undefined || before === null ? null : JSON.stringify(before),
      afterValue: after === undefined || after === null ? null : JSON.stringify(after),
      userId: operator?.id ?? null,
      username: operator?.nickname || operator?.id || null,
      module: 'voucher',
      action: params.action,
      method: params.method,
      path: params.path,
      params: JSON.stringify({
        voucherId: voucher.id,
        no: `${voucher.word}-${String(voucher.voucherNo).padStart(4, '0')}`,
        word: voucher.word,
        voucherNo: voucher.voucherNo,
        period: voucher.period,
        debitTotal: Number(voucher.debitTotal ?? 0),
        creditTotal: Number(voucher.creditTotal ?? 0),
        reason: params.reason ?? null,
        ...(params.extra ?? {}),
      }),
      success: params.success ?? true,
      errorMsg: params.errorMsg ?? null,
    })
  }

  /** AU-04：凭证状态流转日志（需在业务事务内写入，失败操作不写） */
  /**
   * 在事务内为已过账（或即将过账）的非 cash_bank 凭证重建派生资金流水。
   * CB-06：cash_bank 来源凭证的资金单据是主单据，绝不删除或重复生成。
   * 红冲（isReversal）不代表真实资金收付，同样不生成。
   */
  /**
   * 事务内清理某凭证名下全部派生资金流水，并同步解除指向这些流水的勾对匹配、重算银行流水行状态。
   * CB-06：调用方须自行保证 voucher.sourceType !== CASH_BANK（主单据绝不删）。
   */
  private async purgeDerivedCashFlowsInTx(
    manager: EntityManager,
    voucherId: string,
    companyId: string,
    note = '关联凭证已反审核，已解除匹配，恢复为待确认',
  ): Promise<void> {
    const flows = await manager.find(CashFlow, { where: { voucherId, companyId } as any, select: ['id'] as any })
    if (!flows.length) return
    const flowIds = flows.map((f) => f.id)
    const matches = await manager.find(BankReconcileMatch, {
      where: { targetType: 'cash_flow', targetId: In(flowIds) } as any,
    })
    if (matches.length) {
      await manager.delete(BankReconcileMatch, { targetType: 'cash_flow', targetId: In(flowIds) } as any)
      const rowIds = [...new Set(matches.map((m) => m.stmtRowId))]
      for (const rowId of rowIds) {
        const row = await manager.findOne(BankStmtRow, { where: { id: rowId } })
        if (!row || row.status === BankStmtStatus.BOOKED || row.status === BankStmtStatus.SKIPPED) continue
        const remain = await manager.find(BankReconcileMatch, { where: { stmtRowId: rowId } as any })
        const total = remain.reduce((a, m) => a + toCents(Number(m.matchedAmount)), 0)
        const rowCents = toCents(Number(row.bankOut) > 0 ? Number(row.bankOut) : Number(row.bankIn))
        if (total > 0 && total >= rowCents - 1) {
          row.status = BankStmtStatus.MATCHED
          row.matchInfo = `已匹配（${remain.length} 笔）`
        } else if (total > 0) {
          row.status = BankStmtStatus.PENDING
          row.matchInfo = `部分匹配 ${fromCents(total)}/${fromCents(rowCents)}`
        } else {
          row.status = BankStmtStatus.PENDING
          row.matchInfo = note
        }
        await manager.save(BankStmtRow, row)
      }
    }
    await manager.delete(CashFlow, { voucherId, companyId })
  }

  private async syncDerivedCashFlowsInTx(
    manager: EntityManager,
    voucher: Voucher,
    companyId: string,
    operator: VoucherOperator,
  ): Promise<void> {
    if (voucher.sourceType === VoucherSource.CASH_BANK) return
    await this.purgeDerivedCashFlowsInTx(manager, voucher.id, companyId, '关联凭证已重新入账，原资金流水勾对已解除')
    if (voucher.isReversal) return
    const rows = await manager.find(VoucherEntry, { where: { voucherId: voucher.id, companyId } })
    if (!rows.length) return
    const accountIds = Array.from(new Set(rows.map((r) => r.accountId).filter(Boolean)))
    const accounts = accountIds.length
      ? await manager.find(Account, { where: { id: In(accountIds), companyId } })
      : []
    const flags = new Map(accounts.map((a) => [a.id, a]))
    const fluxEntries = rows.map((r) => {
      const a = flags.get(r.accountId)
      return {
        ...r,
        isBank: Boolean(a?.isBank),
        isCash: Boolean(a?.isCash),
      }
    })
    await this.syncCashFlowIfBank(voucher, fluxEntries, companyId, operator, manager)
  }

  /**
   * 在事务内完成审核 + 自动过账（审核通过即入账）。
   * 保留审核与过账双段状态日志，approvedBy 与 postedBy 同时留痕。
   */
  private async postOnApproveInTx(
    manager: EntityManager,
    txVoucher: Voucher,
    fromStatus: VoucherStatus | string,
    companyId: string,
    operator: VoucherOperator,
    reason?: string | null,
    preserveApprover = false,
  ): Promise<Voucher> {
    const now = new Date()
    txVoucher.status = VoucherStatus.POSTED
    if (!preserveApprover || !txVoucher.approvedBy) {
      txVoucher.approvedBy = operator.id
      txVoucher.approvedByName = operator.nickname
      txVoucher.approvedAt = now
    }
    txVoucher.postedBy = operator.id
    txVoucher.postedByName = operator.nickname
    txVoucher.postedAt = now
    const saved = await manager.save(Voucher, txVoucher)
    if (fromStatus !== VoucherStatus.APPROVED) {
      await this.writeStatusLog(manager, saved, fromStatus, VoucherStatus.APPROVED, operator, reason ?? null)
    }
    await this.writeStatusLog(manager, saved, VoucherStatus.APPROVED, VoucherStatus.POSTED, operator, reason ?? null)
    await this.syncDerivedCashFlowsInTx(manager, saved, companyId, operator)
    await runVoucherStatusChangedInTx(saved, { action: 'posted', toStatus: VoucherStatus.POSTED, operator }, manager)
    return saved
  }

  private async writeStatusLog(
    manager: EntityManager,
    voucher: { id: string; companyId: string },
    fromStatus: string | null,
    toStatus: string,
    operator: VoucherOperator,
    reason?: string | null,
  ): Promise<void> {
    const row = manager.create(VoucherStatusLog, {
      companyId: voucher.companyId ?? requireCompanyId(),
      voucherId: voucher.id,
      fromStatus: fromStatus ?? null,
      toStatus,
      operatorId: operator?.id ?? null,
      operatorName: operator?.nickname ?? null,
      reason: reason ?? null,
    })
    await manager.save(VoucherStatusLog, row)
  }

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
      unprinted?: boolean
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
    // AU-07：未打印筛选 —— 排除已有打印日志的凭证
    if (query.unprinted === true) {
      qb.andWhere(
        'NOT EXISTS (SELECT 1 FROM fin_voucher_print_log p WHERE p.voucher_id = v.id AND p.company_id = :printCompanyId)',
        { printCompanyId: requireCompanyId() },
      )
    }

    // 按分录条件过滤：用子查询筛选凭证，避免关联带来的重复行
    const companyId = requireCompanyId()
    const scope = await this.dataScope.resolveCurrent()
    if (!scope.all) {
      if (scope.departmentIds.length === 0) {
        return { list: [], total: 0, page, pageSize }
      }
      qb.andWhere(
        `v.id IN (SELECT e.voucher_id FROM fin_voucher_entry e
                  WHERE e.company_id = :companyId AND e.department_id IN (:...scopeDeptIds))`,
        { companyId, scopeDeptIds: scope.departmentIds },
      )
    }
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
    await this.auxValue.readEntries(allEntries)
    // VO-07：附件数与关联票据数实时取自明细表，手填的 attachments 不再作为展示值
    const evidence = await this.loadEvidenceCounts(list.map((v) => v.id))
    const attachmentsMap = await this.loadAttachmentList(list.map((v) => v.id))
    // AU-07：打印次数与最近打印信息
    const printInfo = await this.loadPrintInfo(list.map((v) => v.id))

    return {
      list: list.map((v) => ({
        ...this.toVo(v, entriesMap.get(v.id) ?? [], evidence.get(v.id)),
        attachmentList: attachmentsMap.get(v.id) ?? [],
        printCount: printInfo.get(v.id)?.printCount ?? 0,
        lastPrintedAt: printInfo.get(v.id)?.lastPrintedAt ?? null,
        lastPrintedBy: printInfo.get(v.id)?.lastOperatorName ?? null,
        lastPrintTemplate: printInfo.get(v.id)?.lastTemplate ?? null,
        sourceReceipt: sourceReceipts.get(v.id) ?? null,
        entries: (entriesMap.get(v.id) ?? []).map((e) => ({
          id: e.id,
          summary: e.summary,
          accountId: e.accountId,
          accountCode: e.accountCode,
          accountName: e.accountName,
          partnerId: e.partnerId,
          partnerName: (e as any).aux?.partner?.valueName ?? null,
          departmentId: e.departmentId,
          departmentName: (e as any).aux?.department?.valueName ?? null,
          projectId: e.projectId,
          projectName: (e as any).aux?.project?.valueName ?? null,
          employeeId: e.employeeId,
          employeeName: (e as any).aux?.employee?.valueName ?? e.employeeName ?? null,
          ...this.auxOutput(e),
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
    // PL-01：内核不再直查 fin_receipt，来源票据摘要由持有票据的插件注册 provider 提供
    return collectSourceReceipts(voucherIds)
  }

  /** 按凭证批量统计实际附件数与关联票据数（两表均在公司隔离仓储内查询） */
  private async loadEvidenceCounts(
    voucherIds: string[],
  ): Promise<Map<string, { attachments: number; receiptCount: number }>> {
    const result = new Map<string, { attachments: number; receiptCount: number }>()
    if (!voucherIds.length) return result
    for (const id of voucherIds) result.set(id, { attachments: 0, receiptCount: 0 })
    const [atts, links] = await Promise.all([
      this.attachmentRepo
        .createQueryBuilder('a')
        .select('a.voucherId', 'voucherId')
        .addSelect('COUNT(1)', 'cnt')
        .where('a.voucherId IN (:...ids)', { ids: voucherIds })
        .groupBy('a.voucherId')
        .getRawMany<{ voucherId: string; cnt: number | string }>(),
      this.voucherReceiptRepo
        .createQueryBuilder('vr')
        .select('vr.voucherId', 'voucherId')
        .addSelect('COUNT(1)', 'cnt')
        .where('vr.voucherId IN (:...ids)', { ids: voucherIds })
        .groupBy('vr.voucherId')
        .getRawMany<{ voucherId: string; cnt: number | string }>(),
    ])
    for (const row of atts) {
      const entry = result.get(row.voucherId)
      if (entry) entry.attachments = Number(row.cnt) || 0
    }
    for (const row of links) {
      const entry = result.get(row.voucherId)
      if (entry) entry.receiptCount = Number(row.cnt) || 0
    }
    return result
  }

  /** 批量加载凭证附件明细，供列表页直接展示并预览 */
  /**
   * 凭证记账 / 取消记账后的业务联动（如合同收款进度满额自动结束）。
   * 回调失败只记录日志，不回滚已完成的凭证状态变更。
   */
  /** 校验凭证关联的项目/合同是否已结束：已结束项目禁止新录/审核/记账；
   *  例外：挂合同的收款结算凭证（借方有银行/现金流入），合同/项目结束后补收尾款仍需可录入、审核、记账 */
  private async assertWriteAllowed(
    contractId: string | null | undefined,
    entries: Array<{
      projectId?: string | null
      accountId?: string
      accountCode?: string
      debit?: number
      credit?: number
      aux?: VoucherEntryDto['aux']
    }>,
    voucherId?: string,
    opts?: { isReversal?: boolean; voucherDate?: string },
  ): Promise<void> {
    const isReversal = Boolean(opts?.isReversal)
    const cid = (contractId ?? '').trim()
    // 一次加载涉及的全部科目：用于合同回款判定，并把 accountId 映射为 accountCode 供写校验钩子使用
    const allAccountIds = Array.from(new Set(entries.map((e) => e.accountId).filter(Boolean) as string[]))
    const accMap = new Map<string, Account>()
    if (allAccountIds.length) {
      const accs = await this.accountRepo.find({ where: { id: In(allAccountIds) } })
      for (const a of accs) accMap.set(a.id, a)
    }
    let isContractSettlementInflow = false
    if (cid) {
      isContractSettlementInflow = entries.some(
        (e) => (Number(e.debit) || 0) > 0 && e.accountId && (Number(accMap.get(e.accountId)?.isBank) === 1 || Number(accMap.get(e.accountId)?.isCash) === 1),
      )
    }
    const projectIds = Array.from(new Set(
      entries
        .map((e) => {
          if (e.projectId) return e.projectId
          if (Array.isArray(e.aux)) {
            return e.aux.find((a) => a.dimensionCode === 'project')?.valueId ?? null
          }
          return e.aux?.project ?? null
        })
        .filter(Boolean) as string[],
    ))
    if (projectIds.length) {
      const projects = await this.projectRepo.find({ where: { id: In(projectIds) } })
      // 红冲（同方向负数分录）是对已入账历史的冲销回落，允许冲销已自动结束项目的尾款凭证，使其收款回落并恢复项目/合同
      const ended = isContractSettlementInflow || isReversal ? [] : projects.filter((p) => Number(p.status) === 0)
      if (ended.length) {
        throw new BadRequestException(`项目「${ended.map((p) => p.name).join('、')}」已结束，不能再录入或入账凭证`)
      }
    }
    if (cid) {
      const linker = findContractLinker()
      if (linker?.assertCanReceive) {
        await linker.assertCanReceive(cid)
      } else {
        const rows: Array<{ name: string; status: number }> = await this.dataSource.query(
          'SELECT name, status FROM fin_contract WHERE id = ? LIMIT 1',
          [cid],
        )
        if (rows[0] && Number(rows[0].status) === 0) {
          throw new BadRequestException(`合同「${rows[0].name}」已结束，不能再录入关联收款或凭证`)
        }
      }
    }
    await runVoucherWriteChecks({
      contractId: cid || null,
      voucherId,
      voucherDate: opts?.voucherDate,
      entries: entries.map((e) => ({
        projectId:
          e.projectId ??
          (Array.isArray(e.aux)
            ? e.aux.find((a) => a.dimensionCode === 'project')?.valueId ?? null
            : e.aux?.project ?? null),
        accountCode: e.accountCode ?? (e.accountId ? accMap.get(e.accountId)?.code : undefined),
        debit: e.debit,
        credit: e.credit,
      })),
    })
  }

  /** 实时按数据库角色查询用户是否拥有某权限（防伪造 operator.permissions，供业务自动入账/级联删除复核） */
  async userHasPermission(userId: string | null | undefined, permission: string): Promise<boolean> {
    if (!userId || userId === 'system') return false
    const rows = await this.dataSource.query(
      `SELECT p.code AS code
       FROM sys_user u
       INNER JOIN sys_user_role ur ON ur.user_id = u.id
       INNER JOIN sys_role_permission rp ON rp.role_id = ur.role_id
       INNER JOIN sys_permission p ON p.id = rp.permission_id
       WHERE u.id = ? AND u.status = 1 AND p.code = ?
       LIMIT 1`,
      [userId, permission],
    )
    return Array.isArray(rows) && rows.length > 0
  }

  /** 自审分离校验：制单人与审核人必须分离，除非账套显式开启「允许制单人自审」 */
  private async assertSelfApprovalAllowed(createdBy: string | null | undefined, operatorId: string): Promise<void> {
    if (createdBy && createdBy === operatorId) {
      const allowed = await this.allowSelfApproval()
      if (!allowed) {
        throw new BadRequestException(
          '不能审核自己录入的凭证：请由他人审核；单人账套可在「设置-公司信息-账套模式」开启「允许制单人自审」',
        )
      }
    }
  }

  /** 凭证字是否货币资金科目（库存现金/银行存款/其他货币资金） */
  private isCashAccountCode(code: string): boolean {
    return ['1001', '1002', '1012'].some((p) => code === p || code.startsWith(`${p}.`))
  }

  /**
   * 是否为「收款结清」类凭证：借方有货币资金流入、贷方为非货币资金科目。
   * 证据豁免仅允许用于此类凭证，普通凭证（付款、转账、费用、收入确认等）一律不适用。
   */
  private isReceiptSettleEntries(entries: Array<{ accountCode?: string | null; debit?: any; credit?: any }>): boolean {
    let cashDebit = false
    let nonCashCredit = false
    for (const e of entries) {
      const code = String(e.accountCode ?? '')
      if (this.isCashAccountCode(code) && Number(e.debit ?? 0) > 0) cashDebit = true
      if (!this.isCashAccountCode(code) && Number(e.credit ?? 0) > 0) nonCashCredit = true
    }
    return cashDebit && nonCashCredit
  }

  /**
   * 附件 / 关联票据门槛校验（VO-07，白名单除外）。
   * 返回 true 表示本次按受控证据豁免放行（已写审计日志留痕）。
   */
  private async assertVoucherEvidence(
    id: string,
    word: string,
    voucher?: { isReversal?: boolean; reversalOfId?: string | null } | null,
    waiver?: { reason: string; source?: string; auditId?: string; operator?: VoucherOperator },
  ): Promise<boolean> {
    // 红字冲销凭证（reverse() 生成，带 isReversal + reversalOfId 双向关联）本身即是对已附单据原凭证的冲销凭证，
    // 不另附原始票据；其退草稿后重新审核时不应被零附件门槛卡死（isReversal/reversalOfId 仅 reverse() 内部写入，外部 DTO 不可伪造）
    if (voucher?.isReversal && voucher.reversalOfId) return false
    const whitelist = await this.resolveZeroAttachmentWhitelist()
    if (whitelist.has(word)) return false
    const evidence = await this.loadEvidenceCounts([id])
    const counts = evidence.get(id) ?? { attachments: 0, receiptCount: 0 }
    if (counts.attachments + counts.receiptCount === 0) {
      // 受控豁免：仅限内部受信调用方（语音收款结清确认入账）显式传入原因，
      // 且凭证本身必须是收款凭证（调用方 approve 已校验）；放行同时写操作日志留痕，事后可审计追溯。
      if (waiver && String(waiver.reason ?? '').trim()) {
        await this.systemService.record({
          entityType: 'voucher',
          recordId: id,
          userId: waiver.operator?.id ?? null,
          username: waiver.operator?.nickname || waiver.operator?.id || null,
          module: 'voucher',
          action: '凭证附件豁免（收款结清）',
          method: 'POST',
          path: `/vouchers/${id}/approve`,
          params: JSON.stringify({
            voucherId: id,
            word,
            reason: String(waiver.reason).trim(),
            source: waiver.source ?? null,
            auditId: waiver.auditId ?? null,
            operatorId: waiver.operator?.id ?? null,
            operatorName: waiver.operator?.nickname ?? null,
            note: '凭证未附附件/关联票据，按收款结清确认入账的证据豁免放行并留痕',
          }),
          success: true,
        })
        return true
      }
      throw new BadRequestException('凭证未附任何单据，请先上传附件或关联票据')
    }
    return false
  }

  /** 附件/票据关系变更前置校验：仅草稿可改；非本人草稿须具备 voucher:update */
  private async assertEvidenceEditable(
    voucher: Voucher,
    operator?: VoucherOperator,
    opts?: { allowCreateOnly?: boolean },
  ): Promise<void> {
    if (voucher.status !== VoucherStatus.DRAFT) {
      throw new BadRequestException('仅未审核（草稿）凭证可变更附件或关联票据')
    }
    if (!operator) return // 内部兼容调用（仅允许已断言过状态的场景）
    const isOwner = voucher.createdBy && voucher.createdBy === operator.id
    const canUpdate = await this.operatorHasPermission(operator, 'voucher:update')
    if (isOwner && (canUpdate || opts?.allowCreateOnly)) return
    if (canUpdate) return
    throw new ForbiddenException('无权修改他人凭证的附件或票据关联（需要凭证修改权限）')
  }

  private async operatorHasPermission(operator: VoucherOperator, permission: string): Promise<boolean> {
    if (Array.isArray(operator.permissions)) return operator.permissions.includes(permission)
    return this.userHasPermission(operator.id, permission)
  }

  /** 凭证提交后钩子触发：仅当凭证当前确为 POSTED 时触发 approved + posted 生命周期联动 */
  async flushPostCommitLifecycle(ids: Array<string | null | undefined>): Promise<void> {
    const uniq = [...new Set(ids.filter((x): x is string => Boolean(x)))]
    for (const id of uniq) {
      const fresh = await this.voucherRepo.findOne({ where: { id } })
      if (fresh && fresh.status === VoucherStatus.POSTED) {
        await this.runLifecycleHooks(fresh, 'approved')
        await this.runLifecycleHooks(fresh, 'posted')
      }
    }
  }

  private async runLifecycleHooks(
    voucher: Voucher,
    action: VoucherLifecycleAction,
  ): Promise<void> {
    await runVoucherLifecycleHooks(voucher, action, (_hook, err) => {
      this.logger.warn(`凭证联动失败（${action}, ${voucher.id}）：${(err as Error)?.message ?? err}`)
    })
  }

  private async loadAttachmentList(voucherIds: string[]): Promise<Map<string, any[]>> {
    const result = new Map<string, any[]>()
    if (!voucherIds.length) return result
    const rows = await this.attachmentRepo.find({
      where: { voucherId: In(voucherIds) },
      order: { uploadedAt: 'ASC' },
    })
    for (const a of rows) {
      if (!result.has(a.voucherId)) result.set(a.voucherId, [])
      result.get(a.voucherId)!.push({
        id: a.id,
        fileName: a.fileName,
        fileSize: a.fileSize,
        mimeType: a.mimeType,
        uploadedAt: a.uploadedAt,
        previewable: a.mimeType === 'application/pdf' || /^image\//i.test(a.mimeType || '') || /\.(pdf|png|jpe?g|webp|gif|bmp)$/i.test(a.fileName || ''),
      })
    }
    return result
  }

  /** 凭证详情（含分录与辅助核算名称） */
  async findOne(id: string): Promise<any> {
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')

    const entries = await this.entryRepo.find({
      where: { voucherId: id },
      order: { sort: 'ASC' },
    })
    const scope = await this.dataScope.resolveCurrent()
    if (
      !scope.all &&
      !entries.some((e) => !!e.departmentId && scope.departmentIds.includes(e.departmentId))
    ) {
      throw new NotFoundException('凭证不存在')
    }
    await this.auxValue.readEntries(entries)
    const sourceReceipts = await this.loadSourceReceipts([id])
    const evidence = await this.loadEvidenceCounts([id])
    const attachmentsMap = await this.loadAttachmentList([id])

    return {
      ...this.toVo(voucher, entries, evidence.get(id)),
      attachmentList: attachmentsMap.get(id) ?? [],
      sourceReceipt: sourceReceipts.get(id) ?? null,
      entries: entries.map((e) => ({
        id: e.id,
        summary: e.summary,
        accountId: e.accountId,
        accountCode: e.accountCode,
        accountName: e.accountName,
        partnerId: e.partnerId,
        partnerName: (e as any).aux?.partner?.valueName ?? null,
        departmentId: e.departmentId,
        departmentName: (e as any).aux?.department?.valueName ?? null,
        projectId: e.projectId,
        projectName: (e as any).aux?.project?.valueName ?? null,
        employeeId: e.employeeId,
        employeeName: (e as any).aux?.employee?.valueName ?? e.employeeName ?? null,
        ...this.auxOutput(e),
        debit: e.debit,
        credit: e.credit,
        sort: e.sort,
        taxRate: e.taxRate ?? null,
        taxAmount: e.taxAmount ?? 0,
        taxBase: e.taxBase ?? 0,
      })),
    }
  }

  /**
   * 下一个可用凭证号。
   *
   * 必须 .withDeleted()：凭证软删除后号仍占用，若只看未删记录，
   * 删掉 3 号后新建会再次取到 3 号，与已打印/已交出的纸质凭证撞号，
   * 也会撞 uk_voucher_period_no 唯一索引（软删行仍在表里）。
   */
  async getNextVoucherNo(period: number, word = '记'): Promise<number> {
    // VO-13：按当前账套取号，与 allocateVoucherNo 同源（号段表存在取 nextNo，否则同账套 MAX+1）。
    // 这里只是预览、不消耗号段；并发建单以 create 事务内 allocateVoucherNo 实际落库号为准。
    const companyId = requireCompanyId()
    const seq = await this.dataSource.getRepository(VoucherSeq).findOne({ where: { companyId, period, word } })
    if (seq) return seq.nextNo
    return (await this.maxVoucherNoOf(this.dataSource.manager, companyId, period, word)) + 1
  }

  /**
   * 断号检查（VO-05/AU-02）。
   *
   * 凭证号要求连续。物理删除年代留下的空洞已无法分辨来源，软删除后可以：
   * - deleted：号存在但凭证被删了（合理空洞，留有痕迹）
   * - missing：号从来没出现过（真断号，需要排查是否外部导入/数据损坏）
   * - duplicated：同号多条（正常不可能，撞了说明唯一索引失效）
   * 全部按「含已删除」统计，否则软删的号会被误报成 missing。
   */
  async numberCheck(
    period: number,
    word = '记',
  ): Promise<{
    period: number
    word: string
    existing: number[]
    missing: number[]
    duplicated: number[]
    deleted: number[]
  }> {
    const rows = await this.voucherRepo
      .createQueryBuilder('v')
      .select('v.voucherNo', 'no')
      .addSelect('v.deletedAt', 'deletedAt')
      .where('v.period = :period', { period })
      .andWhere('v.word = :word', { word })
      .withDeleted()
      .orderBy('v.voucherNo', 'ASC')
      .getRawMany<{ no: number | string; deletedAt: Date | string | null }>()

    const counts = new Map<number, number>()
    const existing: number[] = []
    const deleted: number[] = []
    for (const row of rows) {
      const no = Number(row.no)
      if (!Number.isFinite(no)) continue
      counts.set(no, (counts.get(no) ?? 0) + 1)
      if (row.deletedAt) deleted.push(no)
      else existing.push(no)
    }
    const duplicated = Array.from(counts.entries())
      .filter(([, c]) => c > 1)
      .map(([no]) => no)
      .sort((a, b) => a - b)
    const max = rows.length ? Math.max(...Array.from(counts.keys())) : 0
    const missing: number[] = []
    for (let no = 1; no <= max; no++) {
      if (!counts.has(no)) missing.push(no)
    }
    existing.sort((a, b) => a - b)
    deleted.sort((a, b) => a - b)
    return { period, word, existing, missing, duplicated, deleted }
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
    const def = await this.auxValue.getDefinition(kind)
    if (!def) throw new BadRequestException('不支持的辅助核算类型')
    const entryCol = CORE_AUX_FIELDS[kind] as 'partnerId' | 'departmentId' | 'projectId' | 'employeeId' | undefined
    const flowCol = kind === 'partner' ? 'partnerId' : kind === 'project' ? 'projectId' : undefined

    const round2 = (n: number) => Number((Number(n) || 0).toFixed(2))

    // ---- 1. 相关凭证明细（按凭证归集） ----
    // 先找出「本档案参与的分录」用于金额合计，再按凭证取回该凭证的全部分录供展开查看。
    // 只返回相关分录会让展开后的借贷合计看起来不平（税金行、银行存款行被滤掉），
    // 也和抽屉文案「展开该凭证的全部分录」不符，故展开用全量分录 + related 标记。
    const verticalIds = await this.auxValue.findEntryIdsByAux(kind, id)
    const legacyEntries = entryCol
      ? await this.entryRepo.find({ where: { [entryCol]: id } as any, order: { sort: 'ASC' } })
      : []
    const idSet = new Set<string>([...verticalIds, ...legacyEntries.map((e) => e.id)])
    const relatedEntries = idSet.size
      ? await this.entryRepo.find({ where: { id: In(Array.from(idSet)) }, order: { sort: 'ASC' } })
      : []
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
    if (flowCol) {
      const rows = await this.cashFlowRepo.find({ where: { [flowCol]: id } as any })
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

    // ---- 3. 员工：借款单 / 报销单 / 工资发放由 hr 插件 provider 提供（PL-01） ----
    // 缺失 hr 插件时对应数组为空，不影响凭证与收付款流水主体。
    const fragments = await collectAuxHistory(kind, id)
    const { loans: fragmentLoans, claims: fragmentClaims, payrolls: fragmentPayrolls, ...restFragments } = fragments

    return {
      kind,
      id,
      totals: { debit: totalDebit, credit: totalCredit, net: round2(totalDebit - totalCredit) },
      vouchers: voucherList,
      cashFlows,
      ...restFragments,
      loans: Array.isArray(fragmentLoans) ? fragmentLoans : [],
      claims: Array.isArray(fragmentClaims) ? fragmentClaims : [],
      payrolls: Array.isArray(fragmentPayrolls) ? fragmentPayrolls : [],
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
        aux: e.aux ?? {},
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
    operator: VoucherOperator,
    manager?: EntityManager,
  ): Promise<any> {
    const original = await this.voucherRepo.findOne({ where: { id } })
    if (!original) throw new NotFoundException('凭证不存在')
    const audit = (success: boolean, errorMsg?: string, extra?: Record<string, any>) =>
      this.auditVoucherLifecycle({
        action: '红字冲销',
        method: 'POST',
        path: `/vouchers/${id}/reverse`,
        voucher: original,
        operator,
        reason: dto.reason ?? null,
        success,
        errorMsg,
        extra,
      })
    try {
      if (original.sourceType === VoucherSource.CLOSING) {
        throw new BadRequestException('结转凭证请通过「期末结转-取消结转」处理')
      }
      if (original.status === VoucherStatus.DRAFT) {
        throw new BadRequestException('仅「已审核」或「已入账」的凭证可以红冲，草稿请直接删除或修改')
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
      const resolvedOriginal = await this.auxValue.readEntries(entries)

      // 业务侧保护扩展点（如工资发放垫付资金占用锁定），须在生成红冲凭证前拦截
      await runVoucherGuards(original, 'reverse')

      const reversalDate = dto.reversalDate ?? periodEndDate(original.period)
      const reversalPeriod = toPeriod(reversalDate)
      if (!reversalPeriod) throw new BadRequestException('红冲日期不合法')

      const trimmedReason = (dto.reason ?? '').trim()
      if (reversalPeriod !== original.period && trimmedReason.length < 2) {
        throw new BadRequestException('跨期红冲必须填写冲销原因')
      }

      const originalLabel = `${original.word}-${String(original.voucherNo).padStart(4, '0')}`
      const reasonText = trimmedReason ? `：${trimmedReason}` : ''

      // 同方向负数冲销（VO-11）：原借方 X 记 debit=-X，原贷方 Y 记 credit=-Y。
      // 创建红冲凭证（直接 POSTED）与双向关联回写、原凭证 reversed_by_id 占位必须在同一事务：
      // 任一步失败整体回滚，绝不留「红冲凭证已入账但原凭证未标记」或「并发重复红冲」。
      const writeReversal = async (tx: EntityManager) => {
        const claimed = await tx
          .createQueryBuilder()
          .update(Voucher)
          .set({ reversedById: '__reversing__' })
          .where('id = :id AND company_id = :companyId AND reversed_by_id IS NULL AND deleted_at IS NULL', {
            id,
            companyId: original.companyId,
          })
          .execute()
        if (!claimed.affected) {
          throw new BadRequestException('该凭证已被红冲，不可重复红冲')
        }
        const reversedVo = await this.create(
          {
            word: original.word,
            voucherDate: reversalDate,
            entries: resolvedOriginal.map((e) => ({
              summary: e.summary ? `红冲 ${e.summary}` : '红字冲销',
              accountId: e.accountId,
              partnerId: e.partnerId ?? undefined,
              departmentId: e.departmentId ?? undefined,
              projectId: e.projectId ?? undefined,
              employeeId: e.employeeId ?? undefined,
              aux: Object.fromEntries(Object.entries(e.aux ?? {}).map(([code, ref]) => [code, ref.valueId])),
              debit: toCents(e.debit) === 0 ? undefined : fromCents(-toCents(e.debit)),
              credit: toCents(e.credit) === 0 ? undefined : fromCents(-toCents(e.credit)),
            })),
            remark: `红字冲销 ${originalLabel} 号凭证${reasonText}`,
            contractId: original.contractId ?? undefined,
          },
          operator,
          true,
          { type: VoucherSource.MANUAL, id: null, isReversal: true },
          tx,
          true, // D1：红冲凭证直接入账；isReversal=true 不生成资金流水
        )
        await tx.update(Voucher, { id: reversedVo.id }, { reversalOfId: id } as any)
        await tx.update(Voucher, { id }, { reversedById: reversedVo.id })
        // 原凭证虽仍为 posted 但已被红字冲销：事务内通知 provider 释放其主票据回 parsed（与作废/删除释放口径一致）
        await runVoucherStatusChangedInTx(
          { ...original, reversedById: reversedVo.id },
          { action: 'reversed', toStatus: original.status, operator },
          tx,
        )
        // 原凭证已被红字冲销，其派生（非主单据）资金流水一并退出资金台账，避免现金银行列表虚增收支；
        // CB-06：cash_bank 主资金单据绝不删除（主单据与凭证解耦，冲销关系在凭证层体现）。
        if (original.sourceType !== VoucherSource.CASH_BANK) {
          await this.purgeDerivedCashFlowsInTx(tx, id, original.companyId, '关联凭证已被红冲，原派生资金流水已清理')
        }
        await this.writeStatusLog(tx, original, original.status, original.status, operator, `已被红冲：${reversedVo.word}-${String(reversedVo.voucherNo).padStart(4, '0')}${reasonText}`)
        return reversedVo
      }
      // 外部已开事务（如固定资产批量撤销折旧/处置）时并入外部事务：绝不在外层未提交事务内再抢 withVoucherTxLock 造成死锁
      const reversed = manager
        ? await writeReversal(manager)
        : await this.runWithVoucherTxRetry((tx) => writeReversal(tx))
      if (!manager) {
        const fresh = await this.voucherRepo.findOne({ where: { id: reversed.id } })
        if (fresh) {
          await this.runLifecycleHooks(fresh, 'approved')
          await this.runLifecycleHooks(fresh, 'posted')
        }
      }

      await audit(true, undefined, {
        reversalId: reversed.id,
        reversalNo: `${reversed.word}-${String(reversed.voucherNo).padStart(4, '0')}`,
        reversalDate,
        reversalPeriod,
        crossPeriod: reversalPeriod !== original.period,
      })

      return {
        message: `已生成红字冲销凭证（${reversed.word}-${String(reversed.voucherNo).padStart(4, '0')}）`,
        original: await this.findOne(id),
        reversal: await this.findOne(reversed.id),
      }
    } catch (err) {
      await audit(false, (err as Error).message)
      throw err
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
    operator: VoucherOperator,
    autoApprove = false,
    source?: { type: VoucherSource; id: string | null; isReversal?: boolean },
    manager?: EntityManager,
    autoPost = false,
  ): Promise<any> {
    const period = toPeriod(dto.voucherDate)
    if (!period) throw new BadRequestException('凭证日期不合法')
    await this.assertPeriodOpen(period, source?.type === VoucherSource.CLOSING)

    // autoPost 仅由期末结转（books:closing）与红冲（voucher:reverse）内部传入，权限在各自入口收口；
    // 业务单据 autoApprove 直接入账属于审核行为，必须具备 voucher:approve 权限，且受账套自审开关约束（禁止自审时降级为草稿）。
    if (autoApprove && !autoPost) {
      await assertOperatorPermission(this.dataSource, operator, 'voucher:approve', '审核凭证')
    }
    const doPostOuter = autoPost || (autoApprove ? await this.allowSelfApproval() : false)

    await this.assertWriteAllowed(dto.contractId, dto.entries, undefined, { isReversal: Boolean(source?.isReversal), voucherDate: dto.voucherDate })
    const { entries, warnings: taxWarnings } = await this.normalizeEntries(dto.entries)
    const totals = this.sumEntries(entries)
    // 红冲凭证在写入时就要带上 is_reversal，否则 reverse() 事后补写时
    // syncCashFlowIfBank 已经按普通凭证生成过资金单据了。
    const isReversal = Boolean(source?.isReversal)

    const write = async (manager: EntityManager, resync = false) => {
      const nextNo = await this.allocateVoucherNo(manager, period, dto.word, resync)
      const companyId = requireCompanyId()
      // VO-16：来源单据 ID 非空；手工/红冲凭证固定 'MANUAL'
      const rawSourceId = typeof source?.id === 'string' ? source.id.trim() : ''
      const sourceId = rawSourceId || 'MANUAL'
      const approved = doPostOuter
      // 审核即自动入账：通过权限与自审闸门后直接落 POSTED，不再产生停留在「已审核待记账」的中间态
      const doPost = doPostOuter
      const now = new Date()
      const voucher = manager.create(Voucher, {
        companyId,
        voucherNo: nextNo,
        word: dto.word,
        period,
        voucherDate: dto.voucherDate.slice(0, 10),
        entryCount: entries.length,
        debitTotal: totals.debit,
        creditTotal: totals.credit,
        status: doPost ? VoucherStatus.POSTED : VoucherStatus.DRAFT,
        attachments: dto.attachments ?? 0,
        remark: dto.remark ?? null,
        sourceType: source?.type ?? VoucherSource.MANUAL,
        sourceId,
        contractId: dto.contractId?.trim() || null,
        isReversal,
        createdBy: operator.id,
        createdByName: operator.nickname,
        approvedBy: approved ? operator.id : null,
        approvedByName: approved ? operator.nickname : null,
        approvedAt: approved ? now : null,
        postedBy: doPost ? operator.id : null,
        postedByName: doPost ? operator.nickname : null,
        postedAt: doPost ? now : null,
      })
      const savedVoucher = await manager.save(Voucher, voucher)

      const rows = entries.map((e) => {
        const { isBank, isCash, aux, auxNames, ...rest } = e as NormalizedEntry
        void aux
        void auxNames
        return manager.create(VoucherEntry, { ...rest, companyId, voucherId: savedVoucher.id })
      })
      await manager.save(VoucherEntry, rows)
      await this.auxValue.writeEntryAux(
        manager,
        companyId,
        savedVoucher.id,
        rows.map((r, i) => ({ id: r.id, aux: entries[i].aux ?? {}, auxNames: entries[i].auxNames })),
      )
      // AU-04：创建凭证时在同一事务内写状态流转日志
      await this.writeStatusLog(manager, savedVoucher, null, VoucherStatus.DRAFT, operator)
      if (approved) {
        await this.writeStatusLog(manager, savedVoucher, VoucherStatus.DRAFT, VoucherStatus.APPROVED, operator)
      }
      if (doPost) {
        await this.writeStatusLog(manager, savedVoucher, VoucherStatus.APPROVED, VoucherStatus.POSTED, operator)
      }

      // 只有已过账（POSTED）的凭证才生成派生资金单据；红冲与 cash_bank 主单据除外
      if (
        doPost &&
        source?.type !== VoucherSource.CASH_BANK &&
        !isReversal
      ) {
        await this.syncCashFlowIfBank(savedVoucher, entries, companyId, operator, manager)
      }
      if (doPost) {
        await runVoucherStatusChangedInTx(savedVoucher, { action: 'posted', toStatus: VoucherStatus.POSTED, operator }, manager)
      }

      return this.toVo(savedVoucher, rows)
    }

    const created = manager ? await write(manager, false) : await this.runWithVoucherTxRetry((tx, resync) => write(tx, resync))
    // 审核即自动入账：仅当凭证在自有事务中落库并已提交时，立即触发事务后生命周期钩子；
    // 若并入了调用方的外部事务（manager 非空），绝不提前触发（外层回滚会留下错误副作用），由最外层提交后调 flushPostCommitLifecycle。
    if (doPostOuter && created?.id) {
      if (!manager) {
        await this.flushPostCommitLifecycle([created.id])
      }
    }
    // AU-03：新增凭证落结构化操作日志（实体 voucher + 新凭证 ID + after 摘要）
    await this.systemService.recordChange({
      entityType: 'voucher',
      recordId: created.id,
      action: '新增凭证',
      module: 'voucher',
      method: 'POST',
      path: '/vouchers',
      userId: operator?.id ?? null,
      username: operator?.nickname ?? operator?.id ?? null,
      before: null,
      after: {
        voucherNo: created.voucherNo,
        word: created.word,
        period,
        voucherDate: dto.voucherDate.slice(0, 10),
        status: created.status,
        debitTotal: totals.debit,
        creditTotal: totals.credit,
        isReversal,
        remark: dto.remark ?? null,
        entries: entries.map((e: any) => ({
          accountId: e.accountId,
          summary: e.summary ?? null,
          debit: Number(e.debit ?? 0),
          credit: Number(e.credit ?? 0),
        })),
      },
    })
    return taxWarnings.length ? { ...created, taxWarnings } : created
  }

  /** 编辑凭证（仅草稿可编辑） */
  async update(
    id: string,
    dto: SaveVoucherDto,
    operator: VoucherOperator,
    autoApprove = false,
  ): Promise<any> {
    // 无凭证审核权限（或账套禁止自审）时，update 的自动审核参数一律降级为普通草稿保存
    let effectiveUpdateAutoApprove = false
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    // 仅草稿可直接修改；已入账/已审核凭证统一先反审核退回草稿
    if (voucher.status === VoucherStatus.POSTED) {
      throw new BadRequestException('凭证已入账，请先反审核后再修改')
    }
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
    if (autoApprove && (await this.operatorHasPermission(operator, 'voucher:approve'))) {
      // 制单人与审核人一致且账套禁止自审时，自动降级为草稿保存（不抛错打断编辑）
      if (!(voucher.createdBy === operator.id && !(await this.allowSelfApproval()))) {
        effectiveUpdateAutoApprove = true
      }
    }

    const period = toPeriod(dto.voucherDate)
    if (!period) throw new BadRequestException('凭证日期不合法')
    if (period !== voucher.period) await this.assertPeriodOpen(period)

    const contractId = dto.contractId !== undefined ? (dto.contractId?.trim() || null) : (voucher.contractId ?? null)
    await this.assertWriteAllowed(contractId, dto.entries, id, { voucherDate: dto.voucherDate })
    const { entries, warnings: taxWarnings } = await this.normalizeEntries(dto.entries)
    const totals = this.sumEntries(entries)
    const companyId = requireCompanyId()

    let auditBefore: any = null
    let auditAfter: any = null
    const updated = await this.runWithVoucherTxRetry(async (manager, resync) => {
      // 事务内重读，避免用外层已经过期的实体覆盖并发状态
      const txVoucher = await manager.findOne(Voucher, { where: { id, companyId } })
      if (!txVoucher) throw new NotFoundException('凭证不存在')
      if (txVoucher.status !== VoucherStatus.DRAFT) {
        throw new BadRequestException('仅草稿凭证可以修改，请先反审核')
      }

      let voucherNo = txVoucher.voucherNo
      if (period !== txVoucher.period || dto.word !== txVoucher.word) {
        voucherNo = await this.allocateVoucherNo(manager, period, dto.word, resync)
      }

      const oldRows = await manager.find(VoucherEntry, {
        where: { voucherId: id, companyId },
        order: { sort: 'ASC', createdAt: 'ASC' },
      })
      // VO-06：写前快照。此条为修改前的完整分录；rev_no 同凭证内单调递增。
      const last = await manager.findOne(VoucherRevision, {
        where: { voucherId: id, companyId },
        order: { revNo: 'DESC' },
      })
      const snapshot = oldRows.map((r) => ({
        id: r.id,
        summary: r.summary,
        accountId: r.accountId,
        accountCode: r.accountCode,
        accountName: r.accountName,
        partnerId: r.partnerId,
        departmentId: r.departmentId,
        projectId: r.projectId,
        employeeId: r.employeeId,
        employeeName: r.employeeName,
        debit: r.debit,
        credit: r.credit,
        sort: r.sort,
        taxRate: r.taxRate ?? null,
        taxAmount: r.taxAmount ?? 0,
        taxBase: r.taxBase ?? 0,
      }))
      const revision = manager.create(VoucherRevision, {
        companyId,
        voucherId: id,
        period: txVoucher.period,
        word: txVoucher.word,
        voucherNo: txVoucher.voucherNo,
        revNo: (last?.revNo ?? 0) + 1,
        entriesJson: JSON.stringify(snapshot),
        debitTotal: txVoucher.debitTotal,
        creditTotal: txVoucher.creditTotal,
        operatorId: operator.id,
        operatorName: operator.nickname,
      })
      await manager.save(VoucherRevision, revision)

      // 差异更新：同 sort 且内容一致的行原样保留（id 不变）；同 sort 内容变了原地更新；
      // 新 sort 插入新行；旧 sort 中已消失的删除。
      const oldBySort = new Map<number, VoucherEntry>()
      for (const r of oldRows) if (!oldBySort.has(r.sort)) oldBySort.set(r.sort, r)
      const keepIds = new Set<string>()
      const resultRows: VoucherEntry[] = []
      const saveRows: VoucherEntry[] = []
      for (const e of entries) {
        const existing = oldBySort.get(e.sort)
        if (existing) {
          keepIds.add(existing.id)
          const changed =
            existing.summary !== e.summary ||
            existing.accountId !== e.accountId ||
            existing.accountCode !== e.accountCode ||
            existing.accountName !== e.accountName ||
            (existing.partnerId ?? null) !== (e.partnerId ?? null) ||
            (existing.departmentId ?? null) !== (e.departmentId ?? null) ||
            (existing.projectId ?? null) !== (e.projectId ?? null) ||
            (existing.employeeId ?? null) !== (e.employeeId ?? null) ||
            (existing.employeeName ?? null) !== (e.employeeName ?? null) ||
            toCents(existing.debit) !== toCents(e.debit) ||
            toCents(existing.credit) !== toCents(e.credit) ||
            (existing.taxRate ?? null) !== (e.taxRate ?? null) ||
            toCents(existing.taxAmount ?? 0) !== toCents(e.taxAmount ?? 0) ||
            toCents(existing.taxBase ?? 0) !== toCents(e.taxBase ?? 0)
          if (changed) {
            existing.summary = e.summary
            existing.accountId = e.accountId
            existing.accountCode = e.accountCode
            existing.accountName = e.accountName
            existing.partnerId = e.partnerId ?? null
            existing.departmentId = e.departmentId ?? null
            existing.projectId = e.projectId ?? null
            existing.employeeId = e.employeeId ?? null
            existing.employeeName = e.employeeName ?? null
            existing.debit = e.debit
            existing.credit = e.credit
            existing.taxRate = e.taxRate ?? null
            existing.taxAmount = e.taxAmount ?? 0
            existing.taxBase = e.taxBase ?? 0
            saveRows.push(existing)
          }
          // 未变化：不 save、不改动，id 稳定，仅用于返回视图
          resultRows.push(existing)
          continue
        }
        const { isBank, isCash, aux, auxNames, ...rest } = e as NormalizedEntry
        void isBank
        void isCash
        void aux
        void auxNames
        const created = manager.create(VoucherEntry, { ...rest, companyId, voucherId: id })
        saveRows.push(created)
        resultRows.push(created)
      }
      // 只有已消失的旧行才删除；新插入行从未在 oldRows 中
      const staleIds = oldRows.filter((r) => !keepIds.has(r.id)).map((r) => r.id)
      for (const staleId of staleIds) await manager.delete(VoucherEntry, { id: staleId })
      if (saveRows.length) await manager.save(VoucherEntry, saveRows)
      await this.auxValue.writeEntryAux(
        manager,
        companyId,
        id,
        resultRows.map((r, i) => ({ id: r.id, aux: entries[i].aux ?? {}, auxNames: entries[i].auxNames })),
      )

      auditBefore = {
        status: txVoucher.status,
        word: txVoucher.word,
        voucherNo: txVoucher.voucherNo,
        period: txVoucher.period,
        voucherDate: txVoucher.voucherDate,
        debitTotal: Number(txVoucher.debitTotal ?? 0),
        creditTotal: Number(txVoucher.creditTotal ?? 0),
        entries: snapshot.map((e) => ({
          summary: e.summary,
          accountCode: e.accountCode,
          accountName: e.accountName,
          debit: Number(e.debit ?? 0),
          credit: Number(e.credit ?? 0),
        })),
      }
      txVoucher.voucherNo = voucherNo
      txVoucher.word = dto.word
      txVoucher.period = period
      txVoucher.voucherDate = dto.voucherDate.slice(0, 10)
      txVoucher.entryCount = entries.length
      txVoucher.debitTotal = totals.debit
      txVoucher.creditTotal = totals.credit
      txVoucher.attachments = dto.attachments ?? txVoucher.attachments ?? 0
      txVoucher.remark = dto.remark ?? null
      txVoucher.contractId = contractId
      let saved: Voucher
      if (effectiveUpdateAutoApprove) {
        // 编辑并直接入账（autoApprove）与人工点审核同口径：须有附件或关联票据（或凭证字在白名单、红字冲销凭证）
        await this.assertVoucherEvidence(id, dto.word, txVoucher)
        // 审核即自动入账：编辑后要求自动审核的场景直接过账并生成资金流水
        saved = await this.postOnApproveInTx(manager, txVoucher, VoucherStatus.DRAFT, companyId, operator)
      } else {
        saved = await manager.save(Voucher, txVoucher)
        // 非过账保存（草稿）清理任何历史残留派生资金流水；
        // CB-06：cash_bank 来源凭证的资金单据是主单据（其 voucherId 指向本凭证），不得清除。
        if (saved.sourceType !== VoucherSource.CASH_BANK) {
          await this.purgeDerivedCashFlowsInTx(manager, id, companyId, '关联草稿凭证已修改，原资金流水勾对已解除')
        }
      }
      auditAfter = {
        status: saved.status,
        word: saved.word,
        voucherNo: saved.voucherNo,
        period: saved.period,
        voucherDate: saved.voucherDate,
        debitTotal: Number(saved.debitTotal ?? 0),
        creditTotal: Number(saved.creditTotal ?? 0),
        entries: entries.map((e) => ({
          summary: e.summary,
          accountCode: e.accountCode,
          accountName: e.accountName,
          debit: Number(e.debit ?? 0),
          credit: Number(e.credit ?? 0),
        })),
      }
      return this.toVo(saved, resultRows)
    })
    // 编辑时自动审核（autoApprove=true）：事务提交后触发审核与过账联动钩子
    if (effectiveUpdateAutoApprove && updated?.id) {
      await this.flushPostCommitLifecycle([updated.id])
    }
    // AU-03：显式记录修改前后值（谁把金额从多少改成多少）
    await this.systemService.recordChange({
      entityType: 'voucher',
      recordId: id,
      action: '修改凭证',
      module: 'voucher',
      method: 'PUT',
      path: `/vouchers/${id}`,
      userId: operator.id,
      username: operator.nickname,
      before: auditBefore,
      after: auditAfter,
    })
    return taxWarnings.length ? { ...updated, taxWarnings } : updated
  }

  /**
   * 删除凭证（仅草稿）——**软删除**（VO-05/AU-02）。
   *
   * 为什么不再物理删除：
   * 1. 凭证号是连续号段，物理删除会在号段里留洞且查不到任何痕迹，
   *    对账时无法区分「这个号被删了」和「这个号从来没存在过」；
   * 2. 删除后新建凭证若复用该号，会与已打印/已交出的纸质凭证撞号。
   * 因此：凭证打 deleted_at 标记，分录保留（查详情仍可追溯），
   * 取号一律带 .withDeleted() 取 MAX，已删的号永不复用。
   * 断号检查接口靠 deleted_at 把「已删」与「缺失」分开报告。
   */
  async remove(
    id: string,
    operator: VoucherOperator,
    options?: {
      allowClosing?: boolean
      bypassStatusCheck?: boolean
      bypassPermissions?: boolean
      /** 是否同步删除关联的主票据台账（默认：非内部 bypass 删除即为 true，内部清理草稿时仅释放票据） */
      cascadeDeleteReceipts?: boolean
    },
  ): Promise<{ message: string }> {
    if (!options?.bypassPermissions) {
      await assertOperatorPermission(this.dataSource, operator, 'voucher:delete', '删除凭证')
    }
    const cascadeDeleteReceipts = options?.cascadeDeleteReceipts ?? !options?.bypassPermissions
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    const audit = (success: boolean, errorMsg?: string) =>
      this.auditVoucherLifecycle({
        action: '删除凭证',
        method: 'DELETE',
        path: '/vouchers/' + id,
        voucher,
        operator,
        success,
        errorMsg,
        extra: { status: voucher.status, softDeleted: true },
      })
    try {
      if (voucher.sourceType === VoucherSource.CLOSING && !options?.allowClosing) {
        throw new BadRequestException('结转凭证请通过「期末结转-取消结转」处理')
      }
      // 现金银行单据的主凭证与资金主单据（fin_cash_flow）绑定：在凭证管理单独删草稿会让主单据 voucherId 悬空，
      // 统一引导到「现金银行」删除/修改单据连带处理（业务插件内部已传 bypassPermissions: true 不受此限）。
      if (voucher.sourceType === VoucherSource.CASH_BANK && !options?.bypassPermissions && voucher.status === VoucherStatus.DRAFT) {
        throw new BadRequestException('该凭证由现金银行单据生成，请到「现金银行」模块删除或修改对应单据，凭证会随单据一并处理')
      }
      if (!options?.bypassStatusCheck && voucher.status !== VoucherStatus.DRAFT) {
        throw new BadRequestException('仅未审核（草稿）凭证可以删除；已入账凭证如需更正请使用红冲，已作废凭证请保留备查')
      }
      await this.assertPeriodOpen(voucher.period, Boolean(options?.allowClosing))
      await runVoucherGuards(voucher, 'remove')
      const fromStatus = voucher.status
      await this.dataSource.transaction(async (manager) => {
        const txVoucher = await manager.findOne(Voucher, { where: { id, companyId: requireCompanyId() } })
        if (!txVoucher || txVoucher.deletedAt) throw new NotFoundException('凭证不存在或已删除')
        if (!options?.bypassStatusCheck && txVoucher.status !== VoucherStatus.DRAFT) {
          throw new BadRequestException('仅未审核（草稿）凭证可以删除，凭证状态已变更请刷新')
        }
        txVoucher.deletedBy = operator.id
        await manager.save(Voucher, txVoucher)
        await manager.delete(VoucherEntryAux, { voucherId: id, companyId: requireCompanyId() })
        // softDelete 会同时写 deleted_at（@DeleteDateColumn），分录保留供追溯
        await manager.softDelete(Voucher, { id })
        // AU-04：软删与状态日志同事务
        await this.writeStatusLog(manager, txVoucher, fromStatus, 'deleted', operator, '删除')
        await runVoucherStatusChangedInTx(
          txVoucher,
          { action: 'removed', toStatus: 'deleted', operator, cascadeDeleteReceipts },
          manager,
        )
      })
      // 联动清理派生「现金银行」流水；CB-06：cash_bank 来源主单据绝不随凭证删除
      if (voucher.sourceType !== VoucherSource.CASH_BANK) {
        await this.cashFlowRepo.delete({ voucherId: id } as any)
      }
      // 联动解除逐笔勾对匹配，仅重置非 BOOKED/SKIPPED 的引用流水行，避免主资金单据勾对悬挂
      await this.releaseReconcileMatchesForVoucher(id)
      const boundRows = await this.bankStmtRowRepo.find({ where: { voucherId: id } as any })
      const toReset = boundRows.filter(
        (row) => row.status !== BankStmtStatus.BOOKED && row.status !== BankStmtStatus.SKIPPED && !row.cashFlowId,
      )
      if (toReset.length) {
        for (const row of toReset) {
          row.status = BankStmtStatus.PENDING
          row.voucherId = null
          row.matchInfo = '关联凭证已删除，重置为待确认'
        }
        await this.bankStmtRowRepo.save(toReset)
      }
      // 联动清理交由插件 provider：voice 释放/删除关联票据，hr 回滚单据上的凭证引用（PL-01）
      await runAfterVoucherRemoved(voucher, { cascadeDeleteReceipts, operator })
      await audit(true)
      return { message: '删除成功' }
    } catch (err) {
      await audit(false, (err as Error).message)
      throw err
    }
  }

  /** 解除凭证作为勾对目标的匹配记录，并按剩余匹配重算流水行状态 */
  private async releaseReconcileMatchesForVoucher(voucherId: string): Promise<void> {
    const matches = await this.bankMatchRepo.find({
      where: { targetType: 'voucher', targetId: voucherId } as any,
    })
    if (!matches.length) return
    await this.bankMatchRepo.delete({ targetType: 'voucher', targetId: voucherId } as any)
    const rowIds = [...new Set(matches.map((m) => m.stmtRowId))]
    for (const rowId of rowIds) {
      const row = await this.bankStmtRowRepo.findOne({ where: { id: rowId } })
      if (!row || row.status === BankStmtStatus.BOOKED || row.status === BankStmtStatus.SKIPPED) continue
      const remain = await this.bankMatchRepo.find({ where: { stmtRowId: rowId } as any })
      const total = remain.reduce((a, m) => a + toCents(Number(m.matchedAmount)), 0)
      const rowCents = toCents(Number(row.bankOut) > 0 ? Number(row.bankOut) : Number(row.bankIn))
      if (total > 0 && total >= rowCents - 1) {
        row.status = BankStmtStatus.MATCHED
        row.matchInfo = `已匹配（${remain.length} 笔）`
      } else if (total > 0) {
        row.status = BankStmtStatus.PENDING
        row.matchInfo = `部分匹配 ${fromCents(total)}/${fromCents(rowCents)}`
      } else {
        row.status = BankStmtStatus.PENDING
        row.matchInfo = '关联凭证已反审核，已解除匹配，恢复为待确认'
      }
      await this.bankStmtRowRepo.save(row)
    }
  }

  /**
   * 审核（审核通过即自动过账入账）。
   * options.evidenceWaiver 仅供内部受信调用方（语音收款结清确认入账）在凭证确无附件/关联票据时申请受控豁免，
   * 不会通过 HTTP controller 暴露；豁免原因写入操作日志与凭证审核审计记录。
   */
  async approve(id: string, operator: VoucherOperator, options?: VoucherApproveOptions): Promise<any> {
    await assertOperatorPermission(this.dataSource, operator, 'voucher:approve', '审核凭证')
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    if (voucher.status === VoucherStatus.POSTED) {
      throw new BadRequestException('该凭证已入账，无需重复审核；如需修改请先反审核')
    }
    if (voucher.status === VoucherStatus.CANCELLED) {
      throw new BadRequestException('已作废凭证不可审核')
    }
    if (voucher.status !== VoucherStatus.DRAFT && voucher.status !== VoucherStatus.APPROVED) {
      throw new BadRequestException('当前凭证状态不可审核')
    }
    const fromStatus = voucher.status

    // 内控：制单人与审核人必须分离（历史 APPROVED 兼容分支同样校验，绝不因状态特殊而豁免）
    await this.assertSelfApprovalAllowed(voucher.createdBy, operator.id)
    await this.assertPeriodOpen(voucher.period, voucher.sourceType === VoucherSource.CLOSING)

    // 审核前再次校验分录与借贷平衡，防止历史数据异常
    const entries = await this.entryRepo.find({ where: { voucherId: id } })
    const isManualRedDraft = Boolean(voucher.isReversal && voucher.reversalOfId)
    await this.assertWriteAllowed(voucher.contractId, entries, id, { isReversal: isManualRedDraft, voucherDate: voucher.voucherDate })
    if (entries.length < 2) throw new BadRequestException('凭证分录不足两条，不能审核')
    const totals = this.sumEntries(entries)
    if (totals.debit !== totals.credit) {
      throw new BadRequestException('借贷不平衡，不能审核')
    }

    // VO-07：审核前要求已附单据（实际上传附件数 + 已关联票据数 > 0），白名单与红字冲销凭证除外
    const waiver = options?.evidenceWaiver
    let waiverReason = ''
    if (waiver) {
      waiverReason = String(waiver.reason ?? '').trim()
      if (!waiverReason) throw new BadRequestException('证据豁免必须填写原因')
      if (!this.isReceiptSettleEntries(entries)) {
        throw new BadRequestException('证据豁免仅适用于收款结清凭证（借方为货币资金、贷方为非货币资金）')
      }
    }
    const evidenceWaived = await this.assertVoucherEvidence(
      id,
      voucher.word,
      voucher,
      waiver ? { reason: waiverReason, source: waiver.source, auditId: waiver.auditId, operator } : undefined,
    )

    const companyId = requireCompanyId()
    const saved = await this.runWithVoucherTxRetry(async (manager) => {
      const txVoucher = await manager.findOne(Voucher, { where: { id, companyId } })
      if (!txVoucher) throw new NotFoundException('凭证不存在')
      if (txVoucher.status !== VoucherStatus.DRAFT && txVoucher.status !== VoucherStatus.APPROVED) {
        throw new BadRequestException('仅未审核（草稿）凭证可以执行审核，凭证状态已变更请刷新')
      }
      // 审核通过即自动入账：同一事务写审核/入账人信息、状态流转与派生资金流水；
      // 历史 APPROVED 补齐入账时保留原审核人（避免覆盖审核历史），其余情况写当前审核人
      return this.postOnApproveInTx(manager, txVoucher, txVoucher.status, companyId, operator, undefined, fromStatus === VoucherStatus.APPROVED)
    })
    await this.runLifecycleHooks(saved, 'approved')
    await this.runLifecycleHooks(saved, 'posted')
    await this.auditVoucherLifecycle({
      action: '审核并自动入账',
      method: 'POST',
      path: `/vouchers/${id}/approve`,
      voucher: saved,
      operator,
      success: true,
      before: { status: fromStatus },
      after: { status: VoucherStatus.POSTED },
      ...(evidenceWaived
        ? {
            extra: {
              evidenceWaiver: {
                reason: waiverReason,
                source: waiver?.source ?? null,
                auditId: waiver?.auditId ?? null,
              },
            },
          }
        : {}),
    })
    const vo = this.toVo(saved)
    if (evidenceWaived) (vo as any).evidenceWaived = true
    return vo
  }

  /**
   * 反审核（VO-04/AU-01：反审核必须留痕；审核即入账后，反审核一步退回草稿）。
   *
   * 关键约定：
   * 1. **不清空 approvedBy/approvedByName/approvedAt**——审核人属于已发生的历史事实；
   *    仅清空 postedBy/postedByName/postedAt（当前入账标记随退出账簿一并撤销）。
   * 2. 派生资金流水（非 cash_bank 来源）在同一事务内删除，凭证退出账簿即退出资金台账。
   * 3. 语义：approvedBy = 最近一次审核人；unapproved* = 最近一次反审核操作与原因。
   *    是否「当前已审核入账」只看 status === POSTED。
   */
  async unapprove(
    id: string,
    operator: VoucherOperator,
    options?: { allowClosing?: boolean; reason?: string; bypassPermissions?: boolean },
  ): Promise<any> {
    if (!options?.bypassPermissions) {
      await assertOperatorPermission(this.dataSource, operator, 'voucher:unapprove', '反审核凭证')
    }
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    const reason = (options?.reason ?? '').trim() || null
    const audit = (success: boolean, errorMsg?: string, afterStatus?: string) =>
      this.auditVoucherLifecycle({
        action: '反审核凭证',
        method: 'POST',
        path: `/vouchers/${id}/unapprove`,
        voucher,
        operator,
        reason,
        success,
        errorMsg,
        before: { status: voucher.status, approvedBy: voucher.approvedBy, approvedByName: voucher.approvedByName },
        after: afterStatus ? { status: afterStatus, reason } : undefined,
        extra: { approvedBy: voucher.approvedBy, approvedByName: voucher.approvedByName },
      })
    try {
      if (voucher.sourceType === VoucherSource.CLOSING && !options?.allowClosing) {
        throw new BadRequestException('结转凭证请通过「期末结转-取消结转」处理')
      }
      if (voucher.status !== VoucherStatus.POSTED && voucher.status !== VoucherStatus.APPROVED) {
        throw new BadRequestException('仅已入账或已审核凭证可以反审核')
      }
      await this.assertPeriodOpen(voucher.period, Boolean(options?.allowClosing))
      await runVoucherGuards(voucher, 'unapprove')
      const fromStatus = voucher.status
      const companyId = requireCompanyId()
      const saved = await this.runWithVoucherTxRetry(async (manager) => {
        const txVoucher = await manager.findOne(Voucher, { where: { id, companyId } })
        if (!txVoucher) throw new NotFoundException('凭证不存在')
        if (txVoucher.status !== VoucherStatus.POSTED && txVoucher.status !== VoucherStatus.APPROVED) {
          throw new BadRequestException('仅已入账或已审核凭证可以反审核')
        }
        txVoucher.status = VoucherStatus.DRAFT
        // 保留 approvedBy/approvedByName/approvedAt，清空当前入账人标记，只补反审核痕迹
        txVoucher.postedBy = null
        txVoucher.postedByName = null
        txVoucher.postedAt = null
        txVoucher.unapprovedBy = operator.id
        txVoucher.unapprovedByName = operator.nickname
        txVoucher.unapprovedAt = new Date()
        txVoucher.unapproveReason = reason
        const savedVoucher = await manager.save(Voucher, txVoucher)
        await this.writeStatusLog(manager, savedVoucher, fromStatus, VoucherStatus.DRAFT, operator, reason)
        // 同事务清理派生资金流水；CB-06：cash_bank 主单据绝不删除
        if (savedVoucher.sourceType !== VoucherSource.CASH_BANK) {
          await this.purgeDerivedCashFlowsInTx(manager, id, companyId)
        }
        // 兼容历史写入过 row.voucherId 但未走勾对匹配的非 BOOKED 流水行：解除悬空引用
        const orphanRows = await manager.find(BankStmtRow, { where: { voucherId: id } as any })
        let orphanChanged = false
        for (const row of orphanRows) {
          if (row.status === BankStmtStatus.BOOKED || row.status === BankStmtStatus.SKIPPED) continue
          if (!row.cashFlowId) {
            row.voucherId = null
            row.matchInfo = '关联凭证已反审核，恢复为待确认'
            orphanChanged = true
          }
        }
        if (orphanChanged) await manager.save(BankStmtRow, orphanRows)
        await runVoucherStatusChangedInTx(savedVoucher, { action: 'unapproved', toStatus: VoucherStatus.DRAFT, operator }, manager)
        return savedVoucher
      })
      await this.releaseReconcileMatchesForVoucher(id)
      if (fromStatus === VoucherStatus.POSTED) {
        await this.runLifecycleHooks(saved, 'unposted')
      }
      await this.runLifecycleHooks(saved, 'unapproved')
      await audit(true, undefined, VoucherStatus.DRAFT)
      return this.toVo(saved)
    } catch (err) {
      // 被拦截的反审核尝试同样是审计线索（越权/重复操作排查）
      await audit(false, (err as Error).message)
      throw err
    }
  }

  /**
   * 作废凭证（VO-08）。
   *
   * 规则：
   * 1. 只有草稿可以作废——已审核凭证请走红冲，作废一张已入账的凭证等于凭空抹掉账，
   *    而红冲会留下可追溯的冲销凭证。
   * 2. 作废原因必填（至少 2 个字），写独立字段 cancelReason，不再拼进 remark
   *    （拼 remark 会污染凭证说明，且无法结构化查询）。
   * 3. 作废是状态变更，不是删除：凭证号仍占用，不会造成断号。
   */
  async cancel(
    id: string,
    operator: VoucherOperator,
    reason?: string,
    options?: { bypassPermissions?: boolean },
  ): Promise<any> {
    if (!options?.bypassPermissions) {
      await assertOperatorPermission(this.dataSource, operator, 'voucher:cancel', '作废凭证')
    }
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    const trimmed = (reason ?? '').trim()
    const audit = (success: boolean, errorMsg?: string) =>
      this.auditVoucherLifecycle({
        action: '作废凭证',
        method: 'POST',
        path: `/vouchers/${id}/cancel`,
        voucher,
        operator,
        reason: trimmed,
        success,
        errorMsg,
        extra: { status: voucher.status },
      })
    try {
      if (voucher.sourceType === VoucherSource.CLOSING) {
        throw new BadRequestException('结转凭证请通过「期末结转-取消结转」处理')
      }
      await this.assertPeriodOpen(voucher.period)
      if (voucher.status === VoucherStatus.CANCELLED) {
        throw new BadRequestException('该凭证已作废')
      }
      if (voucher.status === VoucherStatus.POSTED) {
        throw new BadRequestException('已入账凭证不可作废，如需更正请使用红冲')
      }
      if (voucher.status !== VoucherStatus.DRAFT) {
        throw new BadRequestException('仅草稿凭证可以作废；已审核凭证请使用红冲')
      }
      if (trimmed.length < 2) {
        throw new BadRequestException('作废必须填写原因（至少 2 个字）')
      }
      await runVoucherGuards(voucher, 'cancel')
      const fromStatus = voucher.status
      const saved = await this.dataSource.transaction(async (manager) => {
        voucher.status = VoucherStatus.CANCELLED
        voucher.cancelReason = trimmed
        voucher.cancelledBy = operator.id
        voucher.cancelledAt = new Date()
        const savedVoucher = await manager.save(Voucher, voucher)
        await this.writeStatusLog(manager, savedVoucher, fromStatus, VoucherStatus.CANCELLED, operator, trimmed)
        await runVoucherStatusChangedInTx(savedVoucher, { action: 'cancelled', toStatus: VoucherStatus.CANCELLED, operator }, manager)
        return savedVoucher
      })
      await this.runLifecycleHooks(saved, 'unapproved')
      await audit(true)
      return this.toVo(saved)
    } catch (err) {
      await audit(false, (err as Error).message)
      throw err
    }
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
      contractId?: string | null
    },
    operator: VoucherOperator,
    manager?: EntityManager,
  ): Promise<Voucher> {
    // VO-16：系统单据必须带真实来源单据 ID（非空），杜绝空串事后回填
    if (!params.sourceId || !String(params.sourceId).trim()) {
      throw new BadRequestException('来源单据ID不能为空')
    }
    // 自审与权限铁律：无 voucher:approve 权限（如出纳/记账员伪造 autoApprove 参数）一律产草稿；
    // 账套关闭「允许制单人自审」时，系统单据创建者=审核人违反 SoD，同样自动降级为草稿交他人审核。
    const effectiveAutoApprove =
      params.autoApprove && (await this.operatorHasPermission(operator, 'voucher:approve'))
        ? await this.allowSelfApproval()
        : false
    return this.create(
      {
        word: params.word,
        voucherDate: params.voucherDate,
        entries: params.entries,
        remark: params.remark,
        contractId: params.contractId ?? undefined,
      },
      operator,
      // 系统生成凭证默认进草稿待审队列（由人审核后自动入账）；仅明确传 autoApprove=true 的系统模块直接审核入账
      effectiveAutoApprove,
      { type: params.sourceType, id: params.sourceId },
      manager,
    ) as Promise<any>
  }

  /** 当前账套是否允许制单人自审（sys_company.allow_self_approval，默认允许） */
  private async allowSelfApproval(): Promise<boolean> {
    const companyId = requireCompanyId()
    const company = await this.dataSource.getRepository(Company).findOne({ where: { id: companyId } })
    return (company?.allowSelfApproval ?? DEFAULT_ALLOW_SELF_APPROVAL) === 1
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

  /** 同账套/期间/字已有最大凭证号（含软删：删掉的号仍占用、不回收） */
  private async maxVoucherNoOf(
    manager: EntityManager,
    companyId: string,
    period: number,
    word: string,
  ): Promise<number> {
    const row = await manager
      .createQueryBuilder(Voucher, 'v')
      .select('MAX(v.voucherNo)', 'max')
      .where('v.period = :period', { period })
      .andWhere('v.word = :word', { word })
      .andWhere('v.company_id = :companyId', { companyId })
      .withDeleted()
      .getRawOne<{ max: number | null }>()
    return Number(row?.max ?? 0)
  }

  /**
   * VO-12：事务内从号段表取下一个号（nextNo 语义 = 下一个将要分配的号，只增不退）。
   * 无号段行时按同账套/期间/字（含软删）MAX(voucher_no)+1 初始化首号。
   * resync=true 用于唯一约束冲突重试：先把号段对齐到 max+1 再取。
   */
  private async allocateVoucherNo(
    manager: EntityManager,
    period: number,
    word: string,
    resync = false,
  ): Promise<number> {
    const companyId = requireCompanyId()
    const seqRepo = manager.getRepository(VoucherSeq)
    let row = await seqRepo.findOne({ where: { companyId, period, word } })
    if (resync || !row) {
      const max = await this.maxVoucherNoOf(manager, companyId, period, word)
      if (!row) {
        row = seqRepo.create({ companyId, period, word, nextNo: max + 1 })
      } else if (row.nextNo <= max) {
        row.nextNo = max + 1
      }
    }
    const current = row.nextNo
    row.nextNo = current + 1
    await seqRepo.save(row)
    return current
  }

  /** 凭证写入事务：进程内串行 + 唯一约束/SQLITE_BUSY 最多重试 3 次 */
  private async runWithVoucherTxRetry<T>(
    fn: (manager: EntityManager, resync: boolean) => Promise<T>,
  ): Promise<T> {
    return withVoucherTxLock(async () => {
      let lastErr: unknown
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          return await this.dataSource.transaction((tx) => fn(tx, attempt > 0))
        } catch (err) {
          lastErr = err
          if (!isRetryableVoucherWriteError(err) || attempt === 2) throw err
          await new Promise((resolve) => setTimeout(resolve, 30 * (attempt + 1)))
        }
      }
      throw lastErr
    })
  }

  /**
   * 校验并规范化分录：借贷平衡、科目可用性、辅助核算必填
   */
  private async normalizeEntries(raw: VoucherEntryDto[]): Promise<{ entries: NormalizedEntry[]; warnings: string[] }> {
    // 金额允许为负数（红字冲销：同方向负数计入原方向，见 reverse()），
    // 因此「有效分录」与「平衡校验」一律按绝对值/带符号和判断，不能再用 > 0 的假设。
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

    // 现金 / 银行科目必须挂资金账户：否则资金台账与银行对账都取不到这笔流水
    const fundAccountCodes = new Set(
      (await this.bankAccountRepo.find()).map((b) => b.accountCode).filter(Boolean) as string[],
    )
    const maxAmountCents = await this.resolveMaxEntryAmountCents()

    // GAP-13：自动价税分离使用应交增值税进项/销项明细科目；科目不存在时报错提示
    const taxAccounts = await this.accountRepo
      .createQueryBuilder('a')
      .where('a.code IN (:...codes)', { codes: ['2221.01.01', '2221.01.02'] })
      .getMany()
    const inputTaxAccount = taxAccounts.find((a) => a.code === '2221.01.01') ?? null
    const outputTaxAccount = taxAccounts.find((a) => a.code === '2221.01.02') ?? null
    const taxCompany = await this.dataSource
      .getRepository(Company)
      .findOne({ where: { id: requireCompanyId() } })
    const companyVatRate = normalizeTaxRatePercent(taxCompany?.vatRate ?? 0)

    const entries: NormalizedEntry[] = []
    const warnings: string[] = []
    let debit = 0
    let credit = 0

    for (let index = 0; index < effective.length; index++) {
      const e = effective[index]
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
      if (d !== 0 && c !== 0) {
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
        // 负数（红冲）取绝对值再比上限，否则 Math.max(d, c) 会恒取到 0 一侧，绕过上限校验
        const amount = Math.max(Math.abs(d), Math.abs(c))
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

      // 辅助核算统一经 AuxValueService：兼容旧四字段与通用 aux，纵表为主、旧列为快照
      const types: string[] = (account.auxiliaryTypes ?? []) as unknown as string[]
      let mergedAux: Record<string, string>
      try {
        mergedAux = this.auxValue.normalizeAux(
          { partnerId: e.partnerId, departmentId: e.departmentId, projectId: e.projectId, employeeId: e.employeeId },
          e.aux,
        )
      } catch (err) {
        if (err instanceof BadRequestException) {
          throw new BadRequestException(`第 ${rowNo} 行：${err.message}`)
        }
        throw err
      }
      for (const code of types) {
        if (!mergedAux[code]) {
          const label = await this.auxValue.labelOf(code)
          throw new BadRequestException(`第 ${rowNo} 行：科目「${account.fullName}」需指定${label}`)
        }
      }
      let resolvedAux: { values: Record<string, string>; names: Record<string, string> }
      try {
        resolvedAux = await this.auxValue.resolveValues(mergedAux)
      } catch (err) {
        if (err instanceof BadRequestException) {
          throw new BadRequestException(`第 ${rowNo} 行：${err.message}`)
        }
        throw err
      }

      // GAP-13：价税分离
      // 触发条件：分录显式传 taxRate/taxAmount/taxInclusive，或科目配置了 taxRate。
      // 税率优先级：DTO 显式 taxRate > 科目 tax_rate > 公司默认 vatRate。
      // taxInclusive=false 表示金额已是不含税金额，仅记录税信息并校验票面税额偏差，不拆分分录；
      // 含税行按 不含税=round(含税/(1+税率),2)、税额=含税−不含税 拆分主行并自动补一张同方向
      // 应交增值税（借：进项税额 2221.01.01 / 贷：销项税额 2221.01.02）分录行，保持借贷平衡。
      const grossCents = d !== 0 ? d : c
      const explicitRate = e.taxRate !== undefined && e.taxRate !== null ? normalizeTaxRatePercent(e.taxRate) : null
      const hasExplicitTax =
        explicitRate !== null ||
        (e.taxAmount !== undefined && e.taxAmount !== null) ||
        e.taxInclusive === false ||
        e.taxInclusive === true
      const accountTaxRate = account.taxRate !== null && account.taxRate !== undefined ? normalizeTaxRatePercent(account.taxRate) : null
      const taxTriggered = hasExplicitTax || accountTaxRate !== null
      let lineDebitCents = d
      let lineCreditCents = c
      let lineTaxRate: number | null = null
      let lineTaxAmount = 0
      let lineTaxBase = 0
      let autoTaxCents = 0
      let autoTaxAccount: Account | null = null
      if (taxTriggered) {
        const rate = explicitRate !== null ? explicitRate : accountTaxRate !== null ? accountTaxRate : companyVatRate
        const inclusive = e.taxInclusive !== false
        const sign = grossCents < 0 ? -1 : 1
        const explicitTaxCents =
          e.taxAmount !== undefined && e.taxAmount !== null
            ? sign * Math.round(Math.abs(Number(e.taxAmount)) * 100)
            : null
        if (!inclusive) {
          const baseCents = grossCents
          const computedTaxCents = rate > 0 ? sign * Math.round((Math.abs(baseCents) * rate) / 100) : 0
          const taxCents = explicitTaxCents !== null ? explicitTaxCents : computedTaxCents
          if (explicitTaxCents !== null && rate > 0 && Math.abs(Math.abs(explicitTaxCents) - Math.abs(computedTaxCents)) > 1) {
            const diffCents = Math.abs(Math.abs(explicitTaxCents) - Math.abs(computedTaxCents))
            warnings.push(
              `第 ${rowNo} 行：票面税额 ${fromCents(Math.abs(explicitTaxCents)).toFixed(2)} 与按税率计算 ${fromCents(Math.abs(computedTaxCents)).toFixed(2)} 不一致（差额 ${fromCents(diffCents).toFixed(2)}）`,
            )
          }
          lineTaxRate = rate > 0 ? rate : null
          lineTaxBase = fromCents(baseCents)
          lineTaxAmount = fromCents(taxCents)
        } else if (rate > 0 || (explicitTaxCents !== null && explicitTaxCents !== 0)) {
          let baseCents: number
          let taxCents: number
          if (rate > 0) {
            const split = splitTaxInclusive(fromCents(grossCents), rate)
            baseCents = Math.round(split.base * 100)
            taxCents = grossCents - baseCents
            if (explicitTaxCents !== null && Math.abs(Math.abs(explicitTaxCents) - Math.abs(taxCents)) > 1) {
              const diffCents = Math.abs(Math.abs(explicitTaxCents) - Math.abs(taxCents))
              warnings.push(
                `第 ${rowNo} 行：票面税额 ${fromCents(Math.abs(explicitTaxCents)).toFixed(2)} 与按税率计算 ${fromCents(Math.abs(taxCents)).toFixed(2)} 不一致（差额 ${fromCents(diffCents).toFixed(2)}）`,
              )
            }
          } else {
            taxCents = explicitTaxCents as number
            baseCents = grossCents - taxCents
          }
          lineTaxRate =
            rate > 0
              ? rate
              : baseCents !== 0
                ? Math.round((Math.abs(taxCents) / Math.abs(baseCents)) * 100 * 10000) / 10000
                : null
          lineTaxBase = fromCents(baseCents)
          lineTaxAmount = fromCents(taxCents)
          if (d !== 0) {
            lineDebitCents = baseCents
            autoTaxAccount = inputTaxAccount
          } else {
            lineCreditCents = baseCents
            autoTaxAccount = outputTaxAccount
          }
          autoTaxCents = taxCents
          if (taxCents !== 0 && !autoTaxAccount) {
            throw new BadRequestException(
              `第 ${rowNo} 行：价税分离需先启用${d !== 0 ? '进项税额（2221.01.01）' : '销项税额（2221.01.02）'}科目`,
            )
          }
        }
      }

      debit += lineDebitCents
      credit += lineCreditCents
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
        partnerId: resolvedAux.values.partner || null,
        departmentId: resolvedAux.values.department || null,
        projectId: resolvedAux.values.project || null,
        employeeId: resolvedAux.values.employee || null,
        employeeName: resolvedAux.names.employee || null,
        aux: resolvedAux.values,
        auxNames: resolvedAux.names,
        debit: fromCents(lineDebitCents),
        credit: fromCents(lineCreditCents),
        sort: 0,
        isBank: account.isBank,
        isCash: account.isCash,
        taxRate: lineTaxRate,
        taxAmount: lineTaxAmount,
        taxBase: lineTaxBase,
      })
      if (autoTaxCents !== 0 && autoTaxAccount) {
        if (d !== 0) debit += autoTaxCents
        else credit += autoTaxCents
        entries.push({
          summary: `${summary}（${d !== 0 ? '进项税额' : '销项税额'}）`,
          accountId: autoTaxAccount.id,
          accountCode: autoTaxAccount.code,
          accountName: autoTaxAccount.name,
          partnerId: null,
          departmentId: null,
          projectId: null,
          employeeId: null,
          employeeName: null,
          aux: {},
          auxNames: {},
          debit: d !== 0 ? fromCents(autoTaxCents) : 0,
          credit: d === 0 ? fromCents(autoTaxCents) : 0,
          sort: 0,
          isBank: false,
          isCash: false,
          taxRate: lineTaxRate,
          taxAmount: 0,
          taxBase: 0,
        })
      }
    }

    // 借贷合计均为 0 视为空凭证；红冲凭证两侧合计同为负数，属正常。
    if (debit === 0 && credit === 0) throw new BadRequestException('借贷合计不能为 0')
    if (debit !== credit) {
      throw new BadRequestException(
        `借贷不平衡：借方合计 ${fromCents(debit).toFixed(2)}，贷方合计 ${fromCents(credit).toFixed(2)}，差额 ${fromCents(Math.abs(debit - credit)).toFixed(2)}`,
      )
    }

    if (warnings.length) {
      for (const w of warnings) this.logger.warn(w)
    }
    entries.forEach((e, i) => {
      e.sort = i + 1
    })
    return { entries, warnings }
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
   * 资金类凭证联动生成「现金银行」单据（D4 / T4：仅记账时调用）。
   *
   * - 资金科目在借方 → 收款（receipt），贷方 → 付款（payment）；对方科目取非资金分录；
   * - 反查 BankAccount（accountCode 匹配），未绑定资金账户的资金科目不建单据；
   * - 内部转账（两张资金分录，一贷一借且金额相等）生成一对方向相反的 transfer 单据：
   *   付款单贷方账户为 bankAccountId、收款账户为 toBankAccountId；收款单反之。
   *   任一资金科目未绑定 BankAccount 时不生成该方向单据。
   */
  private async syncCashFlowIfBank(
    voucher: Voucher,
    entries: Array<Pick<NormalizedEntry, 'summary' | 'accountId' | 'accountCode' | 'accountName' | 'partnerId' | 'departmentId' | 'projectId' | 'debit' | 'credit' | 'isBank' | 'isCash'>>,
    companyId: string,
    operator: VoucherOperator,
    manager: EntityManager,
  ): Promise<void> {
    const bankEntries = entries.filter((e) => e.isBank || e.isCash)
    if (bankEntries.length === 0) return
    if (bankEntries.length > 1) {
      // T4 内部转账：恰好两笔资金分录，一借一贷、金额相等（同方向负数冲销不会到这里）
      if (bankEntries.length !== 2) return
      const debitEntry = bankEntries.find((e) => toCents(e.debit) > 0)
      const creditEntry = bankEntries.find((e) => toCents(e.credit) > 0)
      if (!debitEntry || !creditEntry) return
      if (toCents(debitEntry.debit) !== toCents(creditEntry.credit)) return
      const [fromBank, toBank] = await Promise.all([
        this.bankAccountRepo.findOne({ where: { accountCode: creditEntry.accountCode } }),
        this.bankAccountRepo.findOne({ where: { accountCode: debitEntry.accountCode } }),
      ])
      const amount = fromCents(toCents(debitEntry.debit))
      if (fromBank) {
        const outFlow = manager.create(CashFlow, {
          companyId,
          bizType: CashBankBizType.TRANSFER,
          bizDate: voucher.voucherDate,
          bankAccountId: fromBank.id,
          bankAccountName: fromBank.name,
          accountId: debitEntry.accountId,
          accountName: debitEntry.accountName,
          toBankAccountId: toBank?.id ?? null,
          toBankAccountName: toBank?.name ?? null,
          toAccountId: null,
          partnerId: creditEntry.partnerId,
          departmentId: creditEntry.departmentId,
          projectId: creditEntry.projectId,
          contractId: voucher.contractId ?? null,
          amount,
          summary: creditEntry.summary || voucher.remark || '内部转账',
          voucherId: voucher.id,
          createdBy: operator.id,
          createdByName: operator.nickname,
          remark: voucher.remark ?? null,
        })
        await manager.save(CashFlow, outFlow)
      }
      if (toBank) {
        const inFlow = manager.create(CashFlow, {
          companyId,
          bizType: CashBankBizType.TRANSFER,
          bizDate: voucher.voucherDate,
          bankAccountId: toBank.id,
          bankAccountName: toBank.name,
          accountId: creditEntry.accountId,
          accountName: creditEntry.accountName,
          toBankAccountId: fromBank?.id ?? null,
          toBankAccountName: fromBank?.name ?? null,
          toAccountId: null,
          partnerId: debitEntry.partnerId,
          departmentId: debitEntry.departmentId,
          projectId: debitEntry.projectId,
          contractId: voucher.contractId ?? null,
          amount,
          summary: debitEntry.summary || voucher.remark || '内部转账',
          voucherId: voucher.id,
          createdBy: operator.id,
          createdByName: operator.nickname,
          remark: voucher.remark ?? null,
        })
        await manager.save(CashFlow, inFlow)
      }
      return
    }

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
      projectId: bankEntry.projectId ?? counter?.projectId ?? null,
      contractId: voucher.contractId ?? null,
      amount: fromCents(toCents(amount)),
      summary: cashSummary,
      voucherId: voucher.id,
      createdBy: operator.id,
      createdByName: operator.nickname,
      remark: voucher.remark ?? null,
    })
    await manager.save(CashFlow, cashFlow)
  }

  // ==================== VO-07 附件与票据 ====================

  /** 读取审核零附件白名单（sys_config，凭证字数组；空/未配置 = 全部凭证字都要校验） */
  private async resolveZeroAttachmentWhitelist(): Promise<Set<string>> {
    const row = await this.configRepo.findOne({ where: { key: 'voucher.approveZeroAttachmentWhitelist' } })
    if (!row?.value) return new Set()
    const raw = String(row.value).trim()
    if (!raw) return new Set()
    let words: unknown = null
    try {
      words = JSON.parse(raw)
    } catch {
      words = raw.split(/[,，\s]+/).filter(Boolean)
    }
    if (typeof words === 'string') words = [words]
    if (!Array.isArray(words)) return new Set()
    return new Set(words.filter((w): w is string => typeof w === 'string').map((w) => w.trim()).filter(Boolean))
  }

  /** 附件根目录（相对路径基于后端进程 cwd；可用 UPLOAD_DIR 指向测试目录） */
  private uploadRoot(): string {
    return path.resolve(process.env.UPLOAD_DIR || path.join('data', 'uploads'))
  }

  /** VO-07 上传凭证附件（落盘 data/uploads/vouchers/<companyId>/随机文件名，storage_path 存相对路径） */
  async uploadAttachment(
    voucherId: string,
    file: { originalname?: string; mimetype?: string; size?: number; buffer?: Buffer },
    operator: VoucherOperator,
    options?: { allowCreateOnly?: boolean },
  ): Promise<any> {
    const voucher = await this.voucherRepo.findOne({ where: { id: voucherId } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    await this.assertEvidenceEditable(voucher, operator, { allowCreateOnly: options?.allowCreateOnly ?? true })
    if (!file?.buffer || !file.buffer.length) throw new BadRequestException('请选择要上传的附件文件')
    const companyId = requireCompanyId()
    const fileName = path.basename(recoverFilename(file.originalname || 'attachment.bin') || 'attachment.bin').slice(0, 200)
    const ext = path.extname(fileName).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 12)
    const relPath = path.join('vouchers', companyId, randomUUID() + (ext || '.bin'))
    const root = this.uploadRoot()
    const target = path.resolve(root, relPath)
    if (!target.startsWith(root + path.sep)) throw new BadRequestException('附件存储路径不合法')
    await fs.promises.mkdir(path.dirname(target), { recursive: true })
    await writeAttachment(target, file.buffer)
    const saved = await this.attachmentRepo.save(
      this.attachmentRepo.create({
        voucherId,
        fileName,
        mimeType: file.mimetype || 'application/octet-stream',
        fileHash: createHash('sha256').update(file.buffer).digest('hex'),
        fileSize: file.buffer.length,
        storagePath: relPath,
        uploadedBy: operator.id,
        uploadedAt: new Date(),
      }),
    )
    const counts = (await this.loadEvidenceCounts([voucherId])).get(voucherId)
    return { ...this.toVo(voucher, [], counts), attachment: saved, attachments: counts?.attachments ?? 0 }
  }

  /** 单据候选：已解析且尚未归属其他凭证的票据，以及尚未挂到本凭证的附件 */
  async evidenceCandidates(voucherId: string): Promise<any> {
    const voucher = await this.voucherRepo.findOne({ where: { id: voucherId } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    await this.assertVoucherVisible(voucherId)
    const links = await this.voucherReceiptRepo.find({ where: { voucherId } })
    const linked = new Set(links.map((l) => l.receiptId))
    // PL-01：票据候选由持有票据的插件 provider 提供；无插件时返回空列表
    const receipts = await collectEvidenceReceipts(voucher, linked)
    const attachments = await this.attachmentRepo.find({ where: { voucherId } })
    return {
      linkedReceipts: await this.listVoucherReceipts(voucherId),
      receipts,
      attachments: attachments.map((a) => ({
        id: a.id,
        fileName: a.fileName,
        fileSize: a.fileSize,
        mimeType: a.mimeType,
        uploadedAt: a.uploadedAt,
        previewable: a.mimeType === 'application/pdf' || /^image\//i.test(a.mimeType || '') || /\.(pdf|png|jpe?g|webp|gif|bmp)$/i.test(a.fileName || ''),
      })),
    }
  }

  /** 读取/预览/下载附件（解密后返回） */
  async attachmentFile(voucherId: string, attachmentId: string): Promise<{ fileName: string; mimeType: string; data: Buffer }> {
    await this.assertVoucherVisible(voucherId)
    const att = await this.attachmentRepo.findOne({ where: { id: attachmentId, voucherId } })
    if (!att) throw new NotFoundException('附件不存在')
    const root = this.uploadRoot()
    const full = path.resolve(root, att.storagePath)
    if (!full.startsWith(root + path.sep)) throw new NotFoundException('附件不存在')
    if (!fs.existsSync(full)) throw new NotFoundException('附件文件不存在')
    const data = await readAttachment(full)
    // AU-10：读取/下载前比对磁盘文件 sha256 与登记哈希，不一致时告警并阻止展示
    const actualHash = createHash('sha256').update(data).digest('hex')
    const expectedHash = String(att.fileHash || '').toLowerCase()
    if (!expectedHash || actualHash !== expectedHash) {
      const message = `附件 ${att.fileName}（${attachmentId}）磁盘文件 sha256=${actualHash} 与登记哈希 ${expectedHash || '空'} 不一致，已阻止展示`
      this.logger.warn(message)
      await this.systemService.record({
        module: '凭证附件',
        action: '附件哈希不一致告警',
        method: 'GET',
        entityType: 'voucher_attachment',
        recordId: attachmentId,
        params: JSON.stringify({ voucherId, attachmentId, fileName: att.fileName, expectedHash: att.fileHash, actualHash }),
        success: false,
        errorMsg: message,
      })
      throw new BadRequestException('附件校验失败：磁盘文件与登记哈希不一致，已阻止展示并记录告警')
    }
    return { fileName: att.fileName, mimeType: att.mimeType, data }
  }

  /** AU-10：全量校验凭证附件磁盘文件 sha256 与登记哈希，返回报告并记录异常告警 */
  async verifyAttachments(operator?: VoucherOperator): Promise<any> {
    const scope = await this.visibleDeptIds()
    const attachments = await this.attachmentRepo.find({ order: { uploadedAt: 'DESC' } })
    let list = attachments
    if (scope !== null) {
      if (scope.length === 0) {
        list = []
      } else {
        const rows = await this.entryRepo
          .createQueryBuilder('e')
          .select('DISTINCT e.voucherId', 'voucherId')
          .where('e.departmentId IN (:...scopeDeptIds)', { scopeDeptIds: scope })
          .getRawMany()
        const visible = new Set(rows.map((r: any) => r.voucherId))
        list = attachments.filter((a) => visible.has(a.voucherId))
      }
    }
    const root = this.uploadRoot()
    const results: any[] = []
    let ok = 0
    let mismatch = 0
    let missing = 0
    for (const att of list) {
      const full = path.resolve(root, att.storagePath)
      let status: 'ok' | 'mismatch' | 'missing' = 'ok'
      let actualHash: string | null = null
      let message = ''
      if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) {
        status = 'missing'
        message = '附件文件不存在或存储路径不合法'
      } else {
        try {
          const data = await readAttachment(full)
          actualHash = createHash('sha256').update(data).digest('hex')
          if (actualHash !== String(att.fileHash || '').toLowerCase()) {
            status = 'mismatch'
            message = '磁盘文件 sha256 与登记哈希不一致'
          }
        } catch (err: any) {
          status = 'missing'
          message = `附件读取失败：${err?.message || '未知错误'}`
        }
      }
      if (status === 'ok') ok += 1
      else if (status === 'mismatch') mismatch += 1
      else missing += 1
      results.push({
        attachmentId: att.id,
        voucherId: att.voucherId,
        fileName: att.fileName,
        fileSize: att.fileSize,
        storagePath: att.storagePath,
        expectedHash: att.fileHash,
        actualHash,
        status,
        message,
      })
    }
    const abnormal = results.filter((r) => r.status !== 'ok')
    const summary = {
      checkedAt: new Date().toISOString(),
      total: list.length,
      ok,
      mismatch,
      missing,
      passed: abnormal.length === 0,
    }
    if (abnormal.length > 0) {
      const message = `附件全量哈希校验异常：共 ${summary.total} 个附件，不一致 ${mismatch} 个，缺失 ${missing} 个`
      this.logger.warn(message)
      await this.systemService.record({
        module: '凭证附件',
        action: '附件全量哈希校验异常告警',
        entityType: 'voucher_attachment',
        params: JSON.stringify({ mismatch, missing, attachmentIds: abnormal.map((r) => r.attachmentId).slice(0, 50) }),
        success: false,
        errorMsg: message,
        userId: operator?.id,
        username: operator?.nickname,
      })
    }
    return { summary, list: results, abnormal }
  }

  /** 移除附件（记录 + 文件） */
  async unlinkAttachment(voucherId: string, attachmentId: string, operator?: VoucherOperator): Promise<any> {
    const voucher = await this.voucherRepo.findOne({ where: { id: voucherId } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    await this.assertEvidenceEditable(voucher, operator, { allowCreateOnly: true })
    const att = await this.attachmentRepo.findOne({ where: { id: attachmentId, voucherId } })
    if (!att) throw new NotFoundException('附件不存在')
    await this.attachmentRepo.delete({ id: att.id, voucherId })
    const root = this.uploadRoot()
    const full = path.resolve(root, att.storagePath)
    if (full.startsWith(root + path.sep)) await fs.promises.unlink(full).catch(() => undefined)
    return { message: '附件已移除', attachments: await this.attachmentRepo.count({ where: { voucherId } }) }
  }

  /** 关联已有票据（同一凭证同一票据只能关联一次） */
  async attachReceipt(
    voucherId: string,
    receiptId: string,
    relationType: string | undefined,
    operator?: VoucherOperator,
  ): Promise<any> {
    const voucher = await this.voucherRepo.findOne({ where: { id: voucherId } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    if (voucher.status !== VoucherStatus.DRAFT) {
      throw new BadRequestException('仅未审核（草稿）凭证可关联票据')
    }
    if (operator) await this.assertEvidenceEditable(voucher, operator, { allowCreateOnly: true })
    const provider = findVoucherProvider('attachReceipt')
    if (!provider?.attachReceipt) {
      throw new BadRequestException('票据关联能力未启用，请安装并启用提供票据关联的插件')
    }
    await provider.attachReceipt(voucher, receiptId, relationType)
    return { receiptId, receiptCount: await this.voucherReceiptRepo.count({ where: { voucherId } }) }
  }

  async detachReceipt(voucherId: string, receiptId: string, operator?: VoucherOperator): Promise<any> {
    const voucher = await this.voucherRepo.findOne({ where: { id: voucherId } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    if (voucher.status !== VoucherStatus.DRAFT) {
      throw new BadRequestException('仅未审核（草稿）凭证可调整票据关联')
    }
    if (operator) await this.assertEvidenceEditable(voucher, operator, { allowCreateOnly: true })
    const provider = findVoucherProvider('detachReceipt')
    if (!provider?.detachReceipt) {
      throw new BadRequestException('票据关联能力未启用，请安装并启用提供票据关联的插件')
    }
    await provider.detachReceipt(voucher, receiptId)
    return { receiptId, receiptCount: await this.voucherReceiptRepo.count({ where: { voucherId } }) }
  }

  async listVoucherReceipts(voucherId: string): Promise<any[]> {
    const voucher = await this.voucherRepo.findOne({ where: { id: voucherId } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    await this.assertVoucherVisible(voucherId)
    // PL-01：关联票据列表连同票据元数据由票据插件 provider 提供；无插件时返回空数组
    const provider = findVoucherProvider('listReceiptLinks')
    if (!provider?.listReceiptLinks) return []
    return provider.listReceiptLinks(voucher)
  }

  // ==================== VO-09 记账 / 取消记账（兼容保留，前端已改为审核即自动入账） ====================

  /**
   * 兼容接口：把「已审核(APPROVED)」凭证过账为 POSTED，并同步资金单据。
   * 新流程审核已直接落 POSTED，前端不再调用本接口；保留供远程市场旧版插件调用。
   */
  async post(id: string, operator: VoucherOperator, options?: { allowClosing?: boolean }): Promise<any> {
    if (!options?.allowClosing) {
      await assertOperatorPermission(this.dataSource, operator, 'voucher:approve', '记账')
    }
    // 审核即自动入账：兼容旧插件的「记账」直接走标准审核入账流程（含自审、附件、平衡、守卫、勾对与状态回调）
    return this.approve(id, operator)
  }

  /** VO-09：取消记账兼容入口——统一委托反审核（POSTED → DRAFT），不再产生停留在 APPROVED 的中间态 */
  async unpost(id: string, operator: VoucherOperator, options?: { allowClosing?: boolean }): Promise<any> {
    return this.unapprove(id, operator, {
      allowClosing: options?.allowClosing,
      reason: '兼容接口取消记账（一步退回未审核草稿）',
    })
  }

  /** 批量记账：逐张处理，不整体回滚，返回成功与失败明细 */
  async batchPost(ids: string[], operator: VoucherOperator): Promise<any> {
    const ok: Array<{ id: string; no: string }> = []
    const failed: Array<{ id: string; no: string; message: string }> = []
    for (const id of ids) {
      const voucher = await this.voucherRepo.findOne({ where: { id } }).catch(() => null)
      const no = voucher ? voucher.word + '-' + String(voucher.voucherNo).padStart(4, '0') : ''
      try {
        await this.post(id, operator)
        ok.push({ id, no })
      } catch (err) {
        failed.push({ id, no, message: (err as Error).message })
      }
    }
    await this.systemService.record({
      userId: operator.id,
      username: operator.nickname,
      module: 'voucher',
      action: '批量记账',
      method: 'POST',
      path: '/vouchers/batch-post',
      params: JSON.stringify({ ids, successNo: ok.map((o) => o.no), failed, operatorId: operator.id, operatorName: operator.nickname }),
      success: failed.length === 0,
      errorMsg: failed.length ? failed.map((f) => f.message).join('; ') : null,
    })
    return { ok, failed }
  }

  /** 批量取消记账：逐张处理，不整体回滚 */
  async batchUnpost(ids: string[], operator: VoucherOperator): Promise<any> {
    const ok: Array<{ id: string; no: string }> = []
    const failed: Array<{ id: string; no: string; message: string }> = []
    for (const id of ids) {
      const voucher = await this.voucherRepo.findOne({ where: { id } }).catch(() => null)
      const no = voucher ? voucher.word + '-' + String(voucher.voucherNo).padStart(4, '0') : ''
      try {
        await this.unpost(id, operator)
        ok.push({ id, no })
      } catch (err) {
        failed.push({ id, no, message: (err as Error).message })
      }
    }
    await this.systemService.record({
      userId: operator.id,
      username: operator.nickname,
      module: 'voucher',
      action: '批量取消记账',
      method: 'POST',
      path: '/vouchers/batch-unpost',
      params: JSON.stringify({ ids, successNo: ok.map((o) => o.no), failed, operatorId: operator.id, operatorName: operator.nickname }),
      success: failed.length === 0,
      errorMsg: failed.length ? failed.map((f) => f.message).join('; ') : null,
    })
    return { ok, failed }
  }

  // ==================== VO-15 批量审核 / 导出 / 打印，VO-16 按来源反查 ====================

  /** VO-16：按来源单据反查当前账套下的凭证（不跨账套） */
  async bySource(sourceType: string, sourceId: string): Promise<{ list: any[]; total: number }> {
    if (!sourceType || !String(sourceType).trim() || !sourceId || !String(sourceId).trim()) {
      throw new BadRequestException('sourceType 和 sourceId 不能为空')
    }
    const qb = this.voucherRepo
      .createQueryBuilder('v')
      .where('v.sourceType = :sourceType', { sourceType: sourceType.trim() })
      .andWhere('v.sourceId = :sourceId', { sourceId: sourceId.trim() })
    const allowed = await this.visibleDeptIds()
    if (allowed !== null) {
      if (allowed.length === 0) return { list: [], total: 0 }
      qb.andWhere(
        `v.id IN (SELECT e.voucher_id FROM fin_voucher_entry e
                  WHERE e.company_id = :companyId AND e.department_id IN (:...allowed))`,
        { companyId: requireCompanyId(), allowed },
      )
    }
    const vouchers = await qb
      .orderBy('v.period', 'ASC')
      .addOrderBy('v.word', 'ASC')
      .addOrderBy('v.voucherNo', 'ASC')
      .getMany()
    const list = await this.buildVoucherViews(vouchers)
    return { list, total: list.length }
  }

  /** 批量审核：逐张复用 approve（自审限制/期间/附件/借贷/状态校验），部分失败不影响成功项 */
  async batchApprove(ids: string[], operator: VoucherOperator): Promise<any> {
    const ok: Array<{ id: string; no: string }> = []
    const failed: Array<{ id: string; no: string; message: string }> = []
    for (const id of ids) {
      const voucher = await this.voucherRepo.findOne({ where: { id } }).catch(() => null)
      const no = voucher ? voucher.word + '-' + String(voucher.voucherNo).padStart(4, '0') : ''
      try {
        await this.approve(id, operator)
        ok.push({ id, no })
      } catch (err) {
        failed.push({ id, no, message: (err as Error).message })
      }
    }
    await this.systemService.record({
      userId: operator.id,
      username: operator.nickname,
      module: 'voucher',
      action: '批量审核',
      method: 'POST',
      path: '/vouchers/batch-approve',
      params: JSON.stringify({ ids, successNo: ok.map((o) => o.no), failed, operatorId: operator.id, operatorName: operator.nickname }),
      success: failed.length === 0,
      errorMsg: failed.length ? failed.map((f) => f.message).join('; ') : null,
    })
    return { ok, failed }
  }

  /** VO-15：导出 xlsx（每张凭证的分录展开为一行；上限 1000 张） */
  async exportXlsx(sel: ExportVouchersDto): Promise<{ buffer: Buffer; filename: string }> {
    const list = await this.loadVouchersForSelection(sel, 1000, '导出')
    const statusText: Record<string, string> = {
      [VoucherStatus.DRAFT]: '草稿',
      [VoucherStatus.APPROVED]: '已审核',
      [VoucherStatus.POSTED]: '已入账',
      [VoucherStatus.CANCELLED]: '已作废',
    }
    const rows: any[][] = [
      ['凭证号', '凭证日期', '状态', '摘要', '科目', '借方金额', '贷方金额', '制单人', '审核人', '记账人', '备注'],
    ]
    for (const v of list) {
      const no = `${v.period}-${v.word}-${String(v.voucherNo).padStart(4, '0')}`
      const entries: any[] = v.entries ?? []
      const summary = Array.from(new Set(entries.map((e) => String(e.summary ?? '').trim()).filter(Boolean))).join('；')
      const rowEntries = entries.length ? entries : [null]
      for (const e of rowEntries) {
        rows.push([
          no,
          String(v.voucherDate ?? '').slice(0, 10),
          statusText[v.status] ?? v.status,
          summary || (e?.summary ?? ''),
          e ? `${e.accountCode ?? ''} ${e.accountName ?? ''}`.trim() : '',
          e ? Number(e.debit ?? 0) : 0,
          e ? Number(e.credit ?? 0) : 0,
          v.createdByName ?? '',
          v.approvedByName ?? '',
          v.postedByName ?? '',
          v.remark ?? '',
        ])
      }
    }
    const ws = XLSX.utils.aoa_to_sheet(rows)
    ws['!cols'] = [
      { wch: 18 }, { wch: 12 }, { wch: 10 }, { wch: 28 }, { wch: 24 },
      { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 24 },
    ]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, '凭证')
    const buffer: Buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
    const stamp = new Date().toISOString().slice(0, 10)
    return { buffer, filename: `凭证导出_${stamp}.xlsx` }
  }

  /** VO-15：打印数据（完整凭证 + 分录 + 借贷合计 + 人员/备注；上限 200 张），前端据此排版打印；AU-07 写入打印日志 */
  async printData(
    sel: ExportVouchersDto,
    operator?: VoucherOperator,
    template?: string,
  ): Promise<{ list: any[]; total: number; printedAt: string; template: string; printCount: number }> {
    const list = await this.loadVouchersForSelection(sel, 200, '打印')
    const printedAt = new Date()
    const tpl = String(template || sel.template || 'standard').trim().slice(0, 40) || 'standard'
    // AU-07：打印凭证时写入打印日志（每张凭证一条）
    if (list.length) {
      await this.printLogRepo.save(
        list.map((v) => ({
          voucherId: v.id,
          operatorId: operator?.id ?? null,
          operatorName: operator?.nickname ?? null,
          printedAt,
          template: tpl,
        })),
      )
    }
    const statusText: Record<string, string> = {
      [VoucherStatus.DRAFT]: '草稿',
      [VoucherStatus.APPROVED]: '已审核',
      [VoucherStatus.POSTED]: '已入账',
      [VoucherStatus.CANCELLED]: '已作废',
    }
    return {
      list: list.map((v) => ({
        id: v.id,
        word: v.word,
        voucherNo: v.voucherNo,
        period: v.period,
        voucherDate: v.voucherDate,
        status: v.status,
        statusName: statusText[v.status] ?? v.status,
        entries: v.entries,
        debitTotal: Number(v.debitTotal ?? 0),
        creditTotal: Number(v.creditTotal ?? 0),
        entryCount: v.entryCount,
        createdByName: v.createdByName ?? '',
        approvedByName: v.approvedByName ?? '',
        postedByName: v.postedByName ?? '',
        remark: v.remark ?? '',
      })),
      total: list.length,
      printedAt: printedAt.toISOString(),
      template: tpl,
      printCount: list.length,
    }
  }

  /** AU-07：打印次数统计（按期间/状态/字筛选），含凭证级打印次数与最近打印人/时间 */
  /** GAP-10：服务端 PDF 凭证打印（复用打印数据与 AU-07 打印日志，共用 PDF 排版引擎） */
  async printPdf(
    sel: ExportVouchersDto,
    operator?: VoucherOperator,
    template?: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const data = await this.printData(sel, operator, template || 'pdf')
    const companyId = requireCompanyId()
    const company = await this.dataSource.getRepository(Company).findOne({ where: { id: companyId } })
    const printedAt = new Date(data.printedAt).toLocaleString('zh-CN', { hour12: false })
    const buffer = await this.pdf.renderVouchers({
      title: '记账凭证',
      companyName: company?.name ?? '',
      printedAt,
      operatorName: operator?.nickname,
      vouchers: data.list.map((v) => ({
        ...v,
        statusName: v.statusName,
        entries: (v.entries ?? []).map((e: any) => ({
          summary: e.summary ?? '',
          accountCode: e.accountCode ?? '',
          accountName: e.accountName ?? '',
          debit: Number(e.debit ?? 0),
          credit: Number(e.credit ?? 0),
        })),
      })),
    })
    const stamp = new Date().toISOString().slice(0, 10)
    return { buffer, filename: '凭证打印_' + stamp + '.pdf' }
  }

  async printStats(query: { period?: number; startPeriod?: number; endPeriod?: number; status?: string; word?: string } = {}): Promise<any> {
    const qb = this.voucherRepo.createQueryBuilder('v')
    if (query.period) qb.andWhere('v.period = :period', { period: query.period })
    if (query.startPeriod && query.endPeriod) {
      qb.andWhere('v.period BETWEEN :startPeriod AND :endPeriod', {
        startPeriod: query.startPeriod,
        endPeriod: query.endPeriod,
      })
    }
    if (query.status) qb.andWhere('v.status = :status', { status: query.status })
    if (query.word) qb.andWhere('v.word = :word', { word: query.word })
    const scope = await this.dataScope.resolveCurrent()
    const companyId = requireCompanyId()
    if (!scope.all) {
      if (scope.departmentIds.length === 0) {
        return { generatedAt: new Date().toISOString(), total: 0, printed: 0, unprinted: 0, totalPrintCount: 0, byTemplate: [], list: [] }
      }
      qb.andWhere(
        `v.id IN (SELECT e.voucher_id FROM fin_voucher_entry e
                  WHERE e.company_id = :scopeCompanyId AND e.department_id IN (:...scopeDeptIds))`,
        { scopeCompanyId: companyId, scopeDeptIds: scope.departmentIds },
      )
    }
    const vouchers = await qb
      .orderBy('v.voucherDate', 'DESC')
      .addOrderBy('v.word', 'ASC')
      .addOrderBy('v.voucherNo', 'ASC')
      .take(2000)
      .getMany()
    const info = await this.loadPrintInfo(vouchers.map((v) => v.id))
    const list = vouchers.map((v) => {
      const item = info.get(v.id)
      return {
        voucherId: v.id,
        word: v.word,
        voucherNo: v.voucherNo,
        period: v.period,
        voucherDate: v.voucherDate,
        status: v.status,
        printCount: item?.printCount ?? 0,
        lastPrintedAt: item?.lastPrintedAt ?? null,
        lastOperatorName: item?.lastOperatorName ?? null,
        lastPrintedBy: item?.lastOperatorName ?? null,
        lastTemplate: item?.lastTemplate ?? null,
      }
    })
    const printed = list.filter((i) => i.printCount > 0).length
    const byTemplateMap = new Map<string, number>()
    for (const item of info.values()) {
      for (const [tpl, count] of item.byTemplate.entries()) {
        byTemplateMap.set(tpl, (byTemplateMap.get(tpl) ?? 0) + count)
      }
    }
    return {
      generatedAt: new Date().toISOString(),
      total: list.length,
      printed,
      unprinted: list.length - printed,
      totalPrintCount: list.reduce((acc, i) => acc + i.printCount, 0),
      byTemplate: Array.from(byTemplateMap.entries()).map(([tpl, printCount]) => ({ template: tpl, printCount })),
      list,
    }
  }

  /** AU-07：查询单张凭证的打印日志 */
  async printLogs(voucherId: string): Promise<any> {
    const voucher = await this.voucherRepo.findOne({ where: { id: voucherId } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    await this.assertVoucherVisible(voucherId)
    const logs = await this.printLogRepo.find({ where: { voucherId }, order: { printedAt: 'DESC' } })
    return {
      voucherId,
      total: logs.length,
      list: logs.map((l) => ({
        id: l.id,
        voucherId: l.voucherId,
        operatorId: l.operatorId ?? null,
        operatorName: l.operatorName ?? null,
        printedAt: l.printedAt,
        template: l.template,
      })),
    }
  }

  /** AU-07：批量加载凭证打印信息（次数、最近打印时间/人/模板、各模板次数） */
  private async loadPrintInfo(voucherIds: string[]): Promise<Map<string, { printCount: number; lastPrintedAt: Date | null; lastOperatorName: string | null; lastTemplate: string | null; byTemplate: Map<string, number> }>> {
    const result = new Map<string, { printCount: number; lastPrintedAt: Date | null; lastOperatorName: string | null; lastTemplate: string | null; byTemplate: Map<string, number> }>()
    if (!voucherIds.length) return result
    const logs = await this.printLogRepo.find({ where: { voucherId: In(voucherIds) }, order: { printedAt: 'DESC' } })
    for (const log of logs) {
      const cur = result.get(log.voucherId) ?? {
        printCount: 0,
        lastPrintedAt: null,
        lastOperatorName: null,
        lastTemplate: null,
        byTemplate: new Map<string, number>(),
      }
      cur.printCount += 1
      cur.byTemplate.set(log.template || 'standard', (cur.byTemplate.get(log.template || 'standard') ?? 0) + 1)
      if (!cur.lastPrintedAt || new Date(log.printedAt).getTime() > new Date(cur.lastPrintedAt).getTime()) {
        cur.lastPrintedAt = log.printedAt
        cur.lastOperatorName = log.operatorName ?? null
        cur.lastTemplate = log.template ?? null
      }
      result.set(log.voucherId, cur)
    }
    return result
  }

  /** 导出/打印共用：ids 优先，否则按当前筛选条件（复用列表查询口径） */
  private async loadVouchersForSelection(sel: ExportVouchersDto, limit: number, label: string): Promise<any[]> {
    const companyId = requireCompanyId()
    const qb = this.voucherRepo.createQueryBuilder('v')
    const ids = (sel.ids ?? []).filter((x) => typeof x === 'string' && x.trim())
    if (ids.length) {
      if (ids.length > limit) throw new BadRequestException(`单次${label}最多 ${limit} 张凭证`)
      qb.andWhere('v.id IN (:...ids)', { ids })
    } else {
      if (sel.period) qb.andWhere('v.period = :period', { period: sel.period })
      if (sel.startPeriod && sel.endPeriod) {
        qb.andWhere('v.period BETWEEN :startPeriod AND :endPeriod', {
          startPeriod: sel.startPeriod,
          endPeriod: sel.endPeriod,
        })
      }
      if (sel.status) qb.andWhere('v.status = :status', { status: sel.status })
      if (sel.word) qb.andWhere('v.word = :word', { word: sel.word })
      if (sel.accountId) {
        qb.andWhere(
          `v.id IN (SELECT e.voucher_id FROM fin_voucher_entry e WHERE e.account_id = :accountId AND e.company_id = :companyId)`,
          { accountId: sel.accountId, companyId },
        )
      }
      if (sel.keyword) {
        const kw = `%${sel.keyword}%`
        qb.andWhere(
          `(v.remark LIKE :kw OR v.id IN (SELECT e.voucher_id FROM fin_voucher_entry e
            WHERE e.company_id = :companyId AND (e.summary LIKE :kw OR e.account_name LIKE :kw OR e.account_code LIKE :kw)))`,
          { kw, companyId },
        )
      }
    }
    const allowed = await this.visibleDeptIds()
    if (allowed !== null) {
      if (allowed.length === 0) {
        throw new BadRequestException(label === '导出' ? '没有可导出的凭证' : '没有可打印的凭证')
      }
      qb.andWhere(
        `v.id IN (SELECT e.voucher_id FROM fin_voucher_entry e
                  WHERE e.company_id = :companyId AND e.department_id IN (:...allowed))`,
        { companyId, allowed },
      )
    }
    const rows = await qb
      .orderBy('v.period', 'ASC')
      .addOrderBy('v.word', 'ASC')
      .addOrderBy('v.voucherNo', 'ASC')
      .take(limit + 1)
      .getMany()
    if (!rows.length) {
      throw new BadRequestException(label === '导出' ? '没有可导出的凭证' : '没有可打印的凭证')
    }
    if (rows.length > limit) {
      throw new BadRequestException(`单次${label}最多 ${limit} 张凭证，请缩小范围`)
    }
    return this.buildVoucherViews(rows)
  }

  /** 给凭证补上分录（含辅助核算名称），返回与列表同口径的视图 */
  private async buildVoucherViews(vouchers: Voucher[]): Promise<any[]> {
    if (!vouchers.length) return []
    const entriesMap = await this.loadEntriesByVoucher(vouchers.map((v) => v.id))
    const allEntries = vouchers.flatMap((v) => entriesMap.get(v.id) ?? [])
    await this.auxValue.readEntries(allEntries)
    return vouchers.map((v) => ({
      ...this.toVo(v, entriesMap.get(v.id) ?? []),
      entries: (entriesMap.get(v.id) ?? []).map((e) => ({
        id: e.id,
        summary: e.summary,
        accountId: e.accountId,
        accountCode: e.accountCode,
        accountName: e.accountName,
        partnerId: e.partnerId,
        partnerName: (e as any).aux?.partner?.valueName ?? null,
        departmentId: e.departmentId,
        departmentName: (e as any).aux?.department?.valueName ?? null,
        projectId: e.projectId,
        projectName: (e as any).aux?.project?.valueName ?? null,
        employeeId: e.employeeId,
        employeeName: (e as any).aux?.employee?.valueName ?? e.employeeName ?? null,
        ...this.auxOutput(e),
        debit: e.debit,
        credit: e.credit,
        sort: e.sort,
      })),
    }))
  }

  // ==================== VO-06 修改历史 ====================

  /** 凭证修改历史（按 rev_no 升序，首条是首次修改前的分录快照） */
  async revisions(id: string): Promise<any[]> {
    const voucher = await this.voucherRepo.findOne({ where: { id } })
    if (!voucher) throw new NotFoundException('凭证不存在')
    await this.assertVoucherVisible(id)
    const rows = await this.revisionRepo.find({ where: { voucherId: id }, order: { revNo: 'ASC' } })
    return rows.map((r) => ({
      id: r.id,
      voucherId: r.voucherId,
      period: r.period,
      word: r.word,
      voucherNo: r.voucherNo,
      revNo: r.revNo,
      entries: this.parseRevisionEntries(r.entriesJson),
      debitTotal: r.debitTotal,
      creditTotal: r.creditTotal,
      operatorId: r.operatorId,
      operatorName: r.operatorName,
      createdAt: r.createdAt,
    }))
  }

  /** AU-04：凭证状态流转历史（按时间升序） */
  async statusLogs(id: string): Promise<any[]> {
    const allowed = await this.visibleDeptIds()
    if (allowed !== null) await this.assertVoucherVisible(id, allowed)
    const rows = await this.statusLogRepo.find({
      where: { voucherId: id },
      order: { createdAt: 'ASC', id: 'ASC' },
    })
    return rows.map((r) => ({
      id: r.id,
      voucherId: r.voucherId,
      fromStatus: r.fromStatus ?? null,
      toStatus: r.toStatus,
      operatorId: r.operatorId ?? null,
      operatorName: r.operatorName ?? null,
      reason: r.reason ?? null,
      createdAt: r.createdAt,
    }))
  }

  /** AU-03：按凭证记录 ID 查询结构化操作记录 */
  async operationLogs(id: string): Promise<any> {
    const allowed = await this.visibleDeptIds()
    if (allowed !== null) await this.assertVoucherVisible(id, allowed)
    return this.systemService.findLogs({ recordId: id, page: 1, pageSize: 100 } as any)
  }

  private parseRevisionEntries(json: string): any[] {
    try {
      const parsed = JSON.parse(json || '[]')
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  private async loadAuxNames(entries: VoucherEntry[]): Promise<{
    partnerMap: Map<string, string>
    deptMap: Map<string, string>
    projectMap: Map<string, string>
    employeeMap: Map<string, string>
  }> {
    // 兼容旧调用方：统一经辅助核算服务解析（纵表优先、旧列回退）
    void entries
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

  /** 输出辅助核算字段：aux 为 code->valueId（供编辑/复制回传），auxNames 为 code->名称 */
  private auxOutput(e: any): { aux: Record<string, string>; auxNames: Record<string, string> } {
    const aux: Record<string, string> = {}
    for (const [code, ref] of Object.entries((e?.aux ?? {}) as Record<string, { valueId?: string }>)) {
      if (ref?.valueId) aux[code] = ref.valueId
    }
    return { aux, auxNames: (e?.auxNames ?? {}) as Record<string, string> }
  }

  private toVo(
    voucher: Voucher,
    entries: VoucherEntry[] = [],
    extras?: { attachments: number; receiptCount: number },
  ): any {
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
      // VO-07：附件数与关联票据数来自明细表实时统计，不再展示手填数字
      attachments: extras?.attachments ?? 0,
      receiptCount: extras?.receiptCount ?? 0,
      remark: voucher.remark,
      sourceType: voucher.sourceType,
      sourceId: voucher.sourceId,
      contractId: voucher.contractId ?? null,
      createdBy: voucher.createdBy,
      createdByName: voucher.createdByName,
      approvedBy: voucher.approvedBy,
      approvedByName: voucher.approvedByName,
      approvedAt: voucher.approvedAt,
      postedBy: voucher.postedBy ?? null,
      postedByName: voucher.postedByName ?? null,
      postedAt: voucher.postedAt ?? null,
      // 反审核留痕：approvedBy 语义为「最近一次审核人」，是否已审核只看 status
      unapprovedBy: voucher.unapprovedBy ?? null,
      unapprovedByName: voucher.unapprovedByName ?? null,
      unapprovedAt: voucher.unapprovedAt ?? null,
      unapproveReason: voucher.unapproveReason ?? null,
      cancelReason: voucher.cancelReason ?? null,
      cancelledBy: voucher.cancelledBy ?? null,
      cancelledAt: voucher.cancelledAt ?? null,
      // 制单人 = 审核人：前端据此给凭证打「未经独立审核」标记
      selfApproved: Boolean(
        voucher.approvedBy && voucher.createdBy && voucher.approvedBy === voucher.createdBy,
      ),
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
        taxRate: e.taxRate ?? null,
        taxAmount: e.taxAmount ?? 0,
        taxBase: e.taxBase ?? 0,
      })),
    }
  }
}
