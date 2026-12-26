import { BadRequestException, Injectable } from '@nestjs/common'
import { EntityManager, In } from 'typeorm'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { SystemService } from '../system/system.service'
import { InputVatLedger } from '../../entities/input-vat-ledger.entity'
import { Employee } from '../../entities/hr.entity'
import { Receipt } from '../../entities/receipt.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { EmployeeStatus, ReceiptStatus, ReceiptType, VoucherSource, VoucherStatus } from '../../common/enums'

export interface InputVatRegisterDto {
  invoiceNo: string
  invoiceCode?: string | null
  sellerName?: string | null
  sellerTaxNo?: string | null
  invoiceDate?: string | null
  amount?: number
  taxAmount: number
  totalAmount?: number
  period: string
  purpose?: string
  voucherId?: string | null
  receiptId?: string | null
  remark?: string | null
}

export interface OperatorLike {
  id: string
  nickname?: string
}

const INPUT_TAX_PREFIX = '2221.01.01'
const TRANSFER_OUT_PREFIX = '2221.01.03'
const PURPOSES = ['deduct', 'transfer_out', 'non_deduct']

/** 进项税额抵扣台账服务（RC-04）：登记、同步、与凭证进项税科目对账 */
@Injectable()
export class InputVatLedgerService {
  constructor(
    @InjectCompanyRepo(InputVatLedger) private readonly ledgerRepo: CompanyScopedRepository<InputVatLedger>,
    @InjectCompanyRepo(Receipt) private readonly receiptRepo: CompanyScopedRepository<Receipt>,
    @InjectCompanyRepo(Voucher) private readonly voucherRepo: CompanyScopedRepository<Voucher>,
    @InjectCompanyRepo(VoucherEntry) private readonly entryRepo: CompanyScopedRepository<VoucherEntry>,
    private readonly systemService: SystemService,
  ) {}

  private normalizePeriod(period: string): string {
    const p = String(period || '').trim()
    if (/^\d{4}-\d{2}$/.test(p)) return p
    if (/^\d{6}$/.test(p)) return `${p.slice(0, 4)}-${p.slice(4, 6)}`
    const now = new Date()
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  }

  async list(query: { period?: string; purpose?: string; keyword?: string; page?: number; pageSize?: number }): Promise<any> {
    const page = Math.max(1, Number(query.page) || 1)
    const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 50))
    const qb = this.ledgerRepo.createQueryBuilder('l').orderBy('l.period', 'DESC').addOrderBy('l.createdAt', 'DESC')
    if (query.period) qb.andWhere('l.period = :period', { period: this.normalizePeriod(query.period) })
    if (query.purpose) qb.andWhere('l.purpose = :purpose', { purpose: query.purpose })
    if (query.keyword) {
      qb.andWhere('(l.invoiceNo LIKE :kw OR l.sellerName LIKE :kw)', { kw: `%${query.keyword}%` })
    }
    const [rows, total] = await qb.skip((page - 1) * pageSize).take(pageSize).getManyAndCount()
    return { list: rows, total, page, pageSize }
  }

  async registerManual(dto: InputVatRegisterDto, operator: OperatorLike): Promise<InputVatLedger> {
    if (!dto.invoiceNo || !String(dto.invoiceNo).trim()) throw new BadRequestException('发票号码不能为空')
    if (!Number.isFinite(Number(dto.taxAmount))) throw new BadRequestException('税额必须为数字')
    const purpose = dto.purpose || 'deduct'
    if (!PURPOSES.includes(purpose)) throw new BadRequestException('用途只能为 deduct/transfer_out/non_deduct')
    const taxAmount = Number(dto.taxAmount)
    const amount = dto.amount ?? 0
    const totalAmount = dto.totalAmount ?? amount + taxAmount
    const exists = await this.ledgerRepo.findOne({ where: { invoiceNo: String(dto.invoiceNo).trim(), period: this.normalizePeriod(dto.period) } })
    const entity = exists ?? this.ledgerRepo.create({})
    entity.receiptId = dto.receiptId ?? null
    entity.voucherId = dto.voucherId ?? null
    entity.invoiceNo = String(dto.invoiceNo).trim()
    entity.invoiceCode = dto.invoiceCode ?? null
    entity.sellerName = dto.sellerName ?? null
    entity.sellerTaxNo = dto.sellerTaxNo ?? null
    entity.invoiceDate = dto.invoiceDate ?? null
    entity.amount = Number(amount) || 0
    entity.taxAmount = taxAmount
    entity.totalAmount = Number(totalAmount) || 0
    entity.period = this.normalizePeriod(dto.period)
    entity.purpose = purpose
    entity.source = 'manual'
    entity.remark = dto.remark ?? null
    entity.createdBy = operator.id
    entity.createdByName = operator.nickname ?? null
    return this.ledgerRepo.save(entity)
  }

  /** 票据确认入账后按票据登记/更新进项税台账；传入 manager 时并入外部事务 */
  async upsertFromReceipt(
    receipt: Receipt,
    voucherId: string | null,
    operator: OperatorLike,
    purpose = 'deduct',
    manager?: EntityManager,
  ): Promise<InputVatLedger | null> {
    const taxAmount = Number(receipt.taxAmount ?? 0)
    if (!Number.isFinite(taxAmount) || Math.abs(taxAmount) < 0.005) return null
    const period = (receipt.issueDate ? String(receipt.issueDate).slice(0, 7) : this.normalizePeriod(''))
    const invoiceNo = receipt.invoiceNo || `RECEIPT-${receipt.id.slice(0, 8)}`
    const companyId = receipt.companyId || undefined
    const findOne = async (where: Record<string, unknown>): Promise<InputVatLedger | null> =>
      manager
        ? manager.getRepository(InputVatLedger).findOne({ where: { ...where, ...(companyId ? { companyId } : {}) } as any })
        : this.ledgerRepo.findOne({ where: where as any })
    let entity = await findOne({ receiptId: receipt.id, period })
    if (entity && entity.source === 'manual') {
      // 手工登记行一旦存在（即使已回填 receiptId），后续重复同步/重新入账绝不改写
      // source/purpose/税额/金额，否则反审核会被 removeInvoiceRowsByReceiptIds(source='invoice') 误删；
      // 仅在尚未记录凭证 ID 时补记 voucherId 方便追溯。
      if (!entity.voucherId && (voucherId || receipt.voucherId)) {
        entity.voucherId = voucherId ?? receipt.voucherId ?? null
        return manager
          ? manager.getRepository(InputVatLedger).save(entity)
          : this.ledgerRepo.save(entity)
      }
      return entity
    }
    if (!entity) {
      const byInvoice = await findOne({ invoiceNo, period })
      if (byInvoice && byInvoice.source === 'manual') {
        // 手工登记优先：不另建同发票号 invoice 行（避免对账重复计税），也不改它的 source（避免反审核被误删）
        if (!byInvoice.receiptId) {
          byInvoice.receiptId = receipt.id
          byInvoice.voucherId = voucherId ?? receipt.voucherId ?? byInvoice.voucherId
          return manager
            ? manager.getRepository(InputVatLedger).save(byInvoice)
            : this.ledgerRepo.save(byInvoice)
        }
        return null
      }
      if (byInvoice && !byInvoice.receiptId) entity = byInvoice
    }
    if (!entity) {
      entity = manager ? manager.getRepository(InputVatLedger).create({}) : this.ledgerRepo.create({})
    }
    // 红字发票税额/金额为负，保留负号冲减进项；已匹配原蓝票（reversalOfReceiptId 非空）时即使 OCR 漏识别负号也按负数入账
    const sign = taxAmount < 0 || receipt.reversalOfReceiptId ? -1 : 1
    const signedTax = sign * Math.abs(taxAmount)
    const signedTotal = sign * Math.abs(Number(receipt.amount ?? 0))
    entity.receiptId = receipt.id
    entity.voucherId = voucherId ?? receipt.voucherId ?? null
    entity.invoiceNo = invoiceNo
    entity.invoiceCode = receipt.invoiceCode ?? null
    entity.sellerName = receipt.sellerName ?? null
    entity.sellerTaxNo = receipt.sellerTaxNo ?? null
    entity.invoiceDate = receipt.issueDate ?? null
    entity.taxAmount = signedTax
    entity.totalAmount = signedTotal
    entity.amount = Math.round((signedTotal - signedTax) * 100) / 100
    entity.period = period
    entity.purpose = purpose
    entity.source = 'invoice'
    entity.createdBy = operator.id
    entity.createdByName = operator.nickname ?? null
    if (companyId) entity.companyId = companyId
    return manager
      ? manager.getRepository(InputVatLedger).save(entity)
      : this.ledgerRepo.save(entity)
  }

  /** 删除票据自动登记的进项税台账行（source='invoice'），不影响手工登记（manual） */
  async removeInvoiceRowsByReceiptIds(receiptIds: string[], manager?: EntityManager, companyId?: string): Promise<void> {
    const ids = Array.from(new Set((receiptIds || []).filter(Boolean)))
    if (!ids.length) return
    const where: Record<string, unknown> = { receiptId: In(ids), source: 'invoice' }
    if (companyId) where.companyId = companyId
    if (manager) {
      await manager.getRepository(InputVatLedger).delete(where as any)
    } else {
      await this.ledgerRepo.delete(where as any)
    }
  }

  /** 按所属期同步已确认且关联凭证的进项发票到台账 */
  async syncPeriod(period: string, operator: OperatorLike): Promise<{ period: string; synced: number }> {
    const p = this.normalizePeriod(period)
    const list = await this.receiptRepo
      .createQueryBuilder('r')
      .where('r.receiptType = :type', { type: ReceiptType.INVOICE })
      .andWhere('r.status = :st', { st: ReceiptStatus.CONFIRMED })
      .andWhere('r.issueDate LIKE :like', { like: `${p}%` })
      .andWhere('r.voucherId IS NOT NULL')
      .andWhere('r.taxAmount <> 0')
      .getMany()
    let synced = 0
    const company = await this.systemService.getCompanyInfo().catch(() => null)
    const employees = await this.ledgerRepo.manager
      .getRepository(Employee)
      .find({ where: { status: EmployeeStatus.ON_JOB } })
      .catch(() => [] as Employee[])
    for (const r of list) {
      // 只同步进项发票：避免把本公司开具的销项发票同步进进项抵扣台账（方向判不出时不猜进项）
      if (!this.isInputInvoiceForCompany(r, company, employees)) continue
      const saved = await this.upsertFromReceipt(r, r.voucherId, operator)
      if (saved) synced++
    }
    return { period: p, synced }
  }

  /**
   * 进项方向判定（与插件 classify.suggest 的发票方向口径一致）：
   * 1. directionOverride 人工指定优先；2. 销售方为本公司 → 销项；
   * 3. 购买方为本公司（税号/名称）→ 进项；4. 购买方命中在职员工姓名（个人抬头垫付票）→ 进项；
   * 5. 其余（含公司资料缺失判不出方向的）一律保守返回 false，绝不猜进项。
   */
  private isInputInvoiceForCompany(
    receipt: Receipt,
    company: { taxNo: string; companyName: string } | null,
    employees: Array<{ name: string }> = [],
  ): boolean {
    if (receipt.directionOverride === 'output') return false
    if (receipt.directionOverride === 'input') return true
    if (!company) return false
    const normTax = (v: unknown) =>
      String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/O/g, '0').replace(/I/g, '1')
    const normName = (v: unknown) => String(v ?? '').replace(/\s+/g, '')
    const companyTax = normTax(company.taxNo)
    const companyName = normName(company.companyName)
    if (!companyTax && !companyName) return false
    const sellerTax = normTax(receipt.sellerTaxNo)
    const buyerTax = normTax(receipt.buyerTaxNo)
    const sellerName = normName(receipt.sellerName)
    const buyerName = normName(receipt.buyerName)
    const sellerIsSelf =
      Boolean(companyTax && sellerTax && sellerTax === companyTax) ||
      Boolean(companyName && sellerName && (sellerName.includes(companyName) || companyName.includes(sellerName)))
    if (sellerIsSelf) return false
    const buyerIsSelf =
      Boolean(companyTax && buyerTax && buyerTax === companyTax) ||
      Boolean(companyName && buyerName && (buyerName.includes(companyName) || companyName.includes(buyerName)))
    if (buyerIsSelf) return true
    // 个人抬头员工垫付票：买方姓名命中在职员工（去空白互相包含，至少 2 字），与归类规则一致判进项
    if (buyerName.length >= 2) {
      return employees.some((e) => {
        const name = normName(e.name)
        return name.length >= 2 && (buyerName === name || buyerName.includes(name) || name.includes(buyerName))
      })
    }
    return false
  }

  /** 台账与凭证进项税科目对账（所属期） */
  async reconcile(period: string): Promise<any> {
    const p = this.normalizePeriod(period)
    const ledgerRows = await this.ledgerRepo.find({ where: { period: p }, order: { createdAt: 'ASC' } })
    const sumBy = (purpose: string) =>
      Math.round(ledgerRows.filter((r) => r.purpose === purpose).reduce((s, r) => s + Number(r.taxAmount || 0), 0) * 100) / 100
    const ledgerTax = sumBy('deduct')
    const ledgerTransferOut = sumBy('transfer_out')
    const ledgerNonDeduct = sumBy('non_deduct')
    const yyyymm = Number(p.replace('-', ''))
    // 手工红字冲销（vouchers.reverse()，红字凭证 sourceType='manual' 且 is_reversal=1）：
    // 原凭证保持 posted（reversed_by_id 指向手工红冲凭证），原票据 VAT 行已随 reversed 释放删除，故成对剔除原凭证与手工红冲凭证。
    // 注意不可误剔 RC-05 红字发票凭证（sourceType='receipt'）及其蓝凭证：红字发票入账时蓝/红票 VAT 台账行（正/负）均保留。
    const vouchers = await this.voucherRepo
      .createQueryBuilder('v')
      .where('v.period = :period', { period: yyyymm })
      .andWhere('v.status IN (:...st)', { st: [VoucherStatus.APPROVED, VoucherStatus.POSTED] })
      .andWhere('(v.is_reversal = 0 OR v.is_reversal IS NULL OR (v."sourceType" IS NOT NULL AND v."sourceType" = :rcptSrc))', {
        rcptSrc: VoucherSource.RECEIPT,
      })
      .andWhere(
        `(v.reversed_by_id IS NULL
          OR EXISTS (SELECT 1 FROM fin_voucher rv WHERE rv.id = v.reversed_by_id AND rv.company_id = v.company_id AND rv.deleted_at IS NULL AND rv.status = 'posted' AND rv."sourceType" = :rcptSrc)
          OR NOT EXISTS (SELECT 1 FROM fin_voucher rv WHERE rv.id = v.reversed_by_id AND rv.company_id = v.company_id AND rv.deleted_at IS NULL AND rv.status = 'posted'))`,
        { rcptSrc: VoucherSource.RECEIPT },
      )
      .getMany()
    const voucherIds = vouchers.map((v) => v.id)
    let voucherInputTax = 0
    let voucherTransferOut = 0
    const entryRows: Array<{ voucherId: string; voucherNo: number; accountCode: string; accountName: string; debit: number; credit: number }> = []
    if (voucherIds.length) {
      const entries = await this.entryRepo
        .createQueryBuilder('e')
        .where('e.voucherId IN (:...ids)', { ids: voucherIds })
        .andWhere('(e.accountCode LIKE :inp OR e.accountCode LIKE :out)', { inp: `${INPUT_TAX_PREFIX}%`, out: `${TRANSFER_OUT_PREFIX}%` })
        .getMany()
      const voucherNoMap = new Map<string, number>(vouchers.map((v) => [v.id, v.voucherNo] as [string, number]))
      for (const e of entries) {
        const debit = Number(e.debit || 0)
        const credit = Number(e.credit || 0)
        if (String(e.accountCode).startsWith(INPUT_TAX_PREFIX)) voucherInputTax += debit - credit
        else if (String(e.accountCode).startsWith(TRANSFER_OUT_PREFIX)) voucherTransferOut += credit - debit
        entryRows.push({ voucherId: e.voucherId, voucherNo: voucherNoMap.get(e.voucherId) ?? 0, accountCode: e.accountCode, accountName: e.accountName, debit, credit })
      }
    }
    voucherInputTax = Math.round(voucherInputTax * 100) / 100
    voucherTransferOut = Math.round(voucherTransferOut * 100) / 100
    const difference = Math.round((ledgerTax - voucherInputTax) * 100) / 100
    const transferOutDifference = Math.round((ledgerTransferOut - voucherTransferOut) * 100) / 100
    // 按凭证汇总进项税分录（一张凭证可能有多条 2221.01.01 分录，不能只取第一条）；
    // 若多张台账行合并对应同一凭证，则按同凭证 deductible 行合计与凭证进项税额比对，避免合并凭证逐行误报差额。
    const voucherTaxMap = new Map<string, number>()
    for (const e of entryRows) {
      if (!String(e.accountCode).startsWith(INPUT_TAX_PREFIX)) continue
      voucherTaxMap.set(e.voucherId, (voucherTaxMap.get(e.voucherId) ?? 0) + (Number(e.debit) - Number(e.credit)))
    }
    const deductSumByVoucher = new Map<string, number>()
    for (const r of ledgerRows) {
      if (!r.voucherId || r.purpose !== 'deduct') continue
      deductSumByVoucher.set(r.voucherId, (deductSumByVoucher.get(r.voucherId) ?? 0) + Number(r.taxAmount || 0))
    }
    const rows = ledgerRows.map((r) => {
      const rawVoucherTax = r.voucherId ? voucherTaxMap.get(r.voucherId) : undefined
      const voucherTax = rawVoucherTax !== undefined ? Math.round(rawVoucherTax * 100) / 100 : null
      const baseTax =
        r.purpose === 'deduct' && r.voucherId ? deductSumByVoucher.get(r.voucherId) ?? Number(r.taxAmount) : Number(r.taxAmount)
      return {
        id: r.id,
        invoiceNo: r.invoiceNo,
        invoiceCode: r.invoiceCode,
        sellerName: r.sellerName,
        invoiceDate: r.invoiceDate,
        period: r.period,
        purpose: r.purpose,
        source: r.source,
        taxAmount: Number(r.taxAmount),
        voucherId: r.voucherId,
        voucherTax,
        difference:
          r.purpose === 'deduct' && voucherTax !== null
            ? Math.round((baseTax - voucherTax) * 100) / 100
            : null,
        matched:
          r.purpose !== 'deduct'
            ? true
            : voucherTax !== null && Math.abs(baseTax - voucherTax) < 0.005,
      }
    })
    return {
      period: p,
      ledgerTax,
      voucherInputTax,
      difference,
      matched: Math.abs(difference) < 0.005,
      ledgerTransferOut,
      voucherTransferOut,
      transferOutDifference,
      ledgerNonDeduct,
      ledgerCount: ledgerRows.length,
      voucherCount: vouchers.length,
      rows,
      voucherEntries: entryRows,
    }
  }
}
