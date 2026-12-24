import { BadRequestException, Injectable } from '@nestjs/common'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InputVatLedger } from '../../entities/input-vat-ledger.entity'
import { Receipt } from '../../entities/receipt.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { ReceiptStatus, ReceiptType, VoucherStatus } from '../../common/enums'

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

  /** 票据确认入账后按票据登记/更新进项税台账 */
  async upsertFromReceipt(receipt: Receipt, voucherId: string | null, operator: OperatorLike, purpose = 'deduct'): Promise<InputVatLedger | null> {
    const taxAmount = Number(receipt.taxAmount ?? 0)
    if (!Number.isFinite(taxAmount) || Math.abs(taxAmount) < 0.005) return null
    const period = (receipt.issueDate ? String(receipt.issueDate).slice(0, 7) : this.normalizePeriod(''))
    const invoiceNo = receipt.invoiceNo || `RECEIPT-${receipt.id.slice(0, 8)}`
    let entity = await this.ledgerRepo.findOne({ where: { receiptId: receipt.id, period } })
    if (!entity) {
      const byInvoice = await this.ledgerRepo.findOne({ where: { invoiceNo, period } })
      if (byInvoice && !byInvoice.receiptId) entity = byInvoice
    }
    if (!entity) entity = this.ledgerRepo.create({})
    const totalAmount = Number(receipt.amount ?? 0)
    entity.receiptId = receipt.id
    entity.voucherId = voucherId ?? receipt.voucherId ?? null
    entity.invoiceNo = invoiceNo
    entity.invoiceCode = receipt.invoiceCode ?? null
    entity.sellerName = receipt.sellerName ?? null
    entity.sellerTaxNo = receipt.sellerTaxNo ?? null
    entity.invoiceDate = receipt.issueDate ?? null
    entity.taxAmount = Math.abs(taxAmount)
    entity.totalAmount = Math.abs(totalAmount)
    entity.amount = Math.round((Math.abs(totalAmount) - Math.abs(taxAmount)) * 100) / 100
    entity.period = period
    entity.purpose = purpose
    entity.source = 'invoice'
    entity.createdBy = operator.id
    entity.createdByName = operator.nickname ?? null
    return this.ledgerRepo.save(entity)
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
    for (const r of list) {
      const saved = await this.upsertFromReceipt(r, r.voucherId, operator)
      if (saved) synced++
    }
    return { period: p, synced }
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
    const vouchers = await this.voucherRepo
      .createQueryBuilder('v')
      .where('v.period = :period', { period: yyyymm })
      .andWhere('v.status IN (:...st)', { st: [VoucherStatus.APPROVED, VoucherStatus.POSTED] })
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
    const rows = ledgerRows.map((r) => {
      const linked = r.voucherId ? entryRows.find((e) => e.voucherId === r.voucherId && String(e.accountCode).startsWith(INPUT_TAX_PREFIX)) : undefined
      const voucherTax = linked ? Math.round((Number(linked.debit) - Number(linked.credit)) * 100) / 100 : null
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
        difference: r.purpose === 'deduct' && voucherTax !== null ? Math.round((Number(r.taxAmount) - voucherTax) * 100) / 100 : null,
        matched: r.purpose !== 'deduct' ? true : voucherTax !== null && Math.abs(Number(r.taxAmount) - voucherTax) < 0.005,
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
