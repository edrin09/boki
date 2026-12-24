import { BadRequestException, Injectable, Logger } from '@nestjs/common'
import { DataSource } from 'typeorm'
import dayjs from 'dayjs'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { requireCompanyId } from '../../common/company/company-context'
import { Account } from '../../entities/account.entity'
import { BankAccount } from '../../entities/bank-account.entity'
import { Company } from '../../entities/company.entity'
import { TaxConfig } from '../../entities/tax-config.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { VoucherSource, VoucherStatus } from '../../common/enums'
import { toCents, fromCents } from '../../common/utils/money.util'
import { periodEndDate } from '../../common/utils/date.util'
import { VouchersService } from '../vouchers/vouchers.service'
import {
  AccrueSurchargeDto,
  GenerateTaxPaymentDto,
  TaxReturnQueryDto,
  UpdateTaxConfigDto,
} from './dto/tax.dto'

const DEFAULT_RATES = {
  urbanMaintenanceRate: 7,
  educationSurchargeRate: 3,
  localEducationSurchargeRate: 2,
  declareDeadlineDay: 15,
}

const VAT_CODE = {
  input: '2221.01.01',
  output: '2221.01.02',
  transferOut: '2221.01.03',
  paid: '2221.01.04',
  reduction: '2221.01.05',
  vatPayable: '2221.02',
  urban: '2221.05',
  education: '2221.06',
  localEducation: '2221.07',
  surchargeExpense: '6403',
  surchargeExpenseAlt: '6301',
}

interface TaxEntryRow {
  voucherId: string
  voucherDate: string
  word: string
  voucherNo: number
  summary: string
  accountCode: string
  accountName: string
  debit: number
  credit: number
}

interface SurchargeItem {
  code: string
  name: string
  rate: number
  amount: number
}

@Injectable()
export class TaxService {
  private readonly logger = new Logger(TaxService.name)

  constructor(
    @InjectCompanyRepo(TaxConfig) private readonly configRepo: CompanyScopedRepository<TaxConfig>,
    @InjectCompanyRepo(Account) private readonly accountRepo: CompanyScopedRepository<Account>,
    @InjectCompanyRepo(BankAccount) private readonly bankRepo: CompanyScopedRepository<BankAccount>,
    @InjectCompanyRepo(Voucher) private readonly voucherRepo: CompanyScopedRepository<Voucher>,
    @InjectCompanyRepo(VoucherEntry) private readonly entryRepo: CompanyScopedRepository<VoucherEntry>,
    private readonly dataSource: DataSource,
    private readonly vouchersService: VouchersService,
  ) {}

  private parsePeriod(period: string): number {
    const raw = String(period ?? '').trim()
    if (!/^\d{6}$/.test(raw)) throw new BadRequestException('期间格式应为 YYYYMM')
    const month = Number(raw.slice(4, 6))
    if (month < 1 || month > 12) throw new BadRequestException('期间月份不合法')
    return Number(raw)
  }

  private async getCompany(): Promise<Company> {
    const company = await this.dataSource
      .getRepository(Company)
      .findOne({ where: { id: requireCompanyId() } })
    if (!company) throw new BadRequestException('当前公司不存在')
    return company
  }

  private async getConfigRow(): Promise<TaxConfig | null> {
    return this.configRepo.findOne({ where: { companyId: requireCompanyId() } })
  }

  private effectiveRates(row: TaxConfig | null): {
    urbanMaintenanceRate: number
    educationSurchargeRate: number
    localEducationSurchargeRate: number
    declareDeadlineDay: number
  } {
    return {
      urbanMaintenanceRate: Number(row?.urbanMaintenanceRate ?? DEFAULT_RATES.urbanMaintenanceRate),
      educationSurchargeRate: Number(row?.educationSurchargeRate ?? DEFAULT_RATES.educationSurchargeRate),
      localEducationSurchargeRate: Number(
        row?.localEducationSurchargeRate ?? DEFAULT_RATES.localEducationSurchargeRate,
      ),
      declareDeadlineDay: Number(row?.declareDeadlineDay ?? DEFAULT_RATES.declareDeadlineDay),
    }
  }

  /** 附加税与申报配置（含公司默认税率与申报周期） */
  async getConfig(): Promise<any> {
    const company = await this.getCompany()
    const row = await this.getConfigRow()
    const rates = this.effectiveRates(row)
    return {
      ...rates,
      vatRate: company.vatRate === null || company.vatRate === undefined ? null : Number(company.vatRate),
      taxDeclareCycle: company.taxDeclareCycle || 'month',
      taxpayerType: company.taxpayerType,
      configured: Boolean(row),
      updatedAt: row?.updatedAt ?? null,
    }
  }

  async updateConfig(dto: UpdateTaxConfigDto): Promise<any> {
    const company = await this.getCompany()
    let row = await this.getConfigRow()
    if (!row) {
      row = this.configRepo.create({
        companyId: requireCompanyId(),
        ...DEFAULT_RATES,
      })
    }
    if (dto.urbanMaintenanceRate !== undefined) row.urbanMaintenanceRate = dto.urbanMaintenanceRate
    if (dto.educationSurchargeRate !== undefined) row.educationSurchargeRate = dto.educationSurchargeRate
    if (dto.localEducationSurchargeRate !== undefined) {
      row.localEducationSurchargeRate = dto.localEducationSurchargeRate
    }
    if (dto.declareDeadlineDay !== undefined) row.declareDeadlineDay = dto.declareDeadlineDay
    await this.configRepo.save(row)

    let companyChanged = false
    if (dto.vatRate !== undefined) {
      company.vatRate = dto.vatRate
      companyChanged = true
    }
    if (dto.taxDeclareCycle !== undefined) {
      company.taxDeclareCycle = dto.taxDeclareCycle
      companyChanged = true
    }
    if (companyChanged) {
      await this.dataSource.getRepository(Company).save(company)
    }
    return this.getConfig()
  }

  /** 申报截止日期与剩余天数 */
  private computeDueDate(company: Company, declareDeadlineDay: number, period: number) {
    const year = Math.floor(period / 100)
    const month = period % 100
    const cycle = company.taxDeclareCycle === 'quarter' ? 'quarter' : 'month'
    const endMonth = cycle === 'quarter' ? Math.ceil(month / 3) * 3 : month
    // JS Date 月份从 0 开始：new Date(year, endMonth, day) 即 endMonth 的下一个月
    const dueBase = new Date(year, endMonth, 1)
    const dueYear = dueBase.getFullYear()
    const dueMonth = dueBase.getMonth() + 1
    const daysInMonth = new Date(dueYear, dueMonth, 0).getDate()
    const day = Math.min(Math.max(1, declareDeadlineDay || 15), daysInMonth)
    const dueDate = `${dueYear}-${String(dueMonth).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    const daysLeft = dayjs(dueDate).startOf('day').diff(dayjs().startOf('day'), 'day')
    return { declareCycle: cycle, dueDate, daysLeft, overdue: daysLeft < 0 }
  }

  /** 增值税申报底稿 */
  async vatReturn(query: TaxReturnQueryDto): Promise<any> {
    const period = this.parsePeriod(query.period)
    const periodStr = String(period)
    const company = await this.getCompany()
    const row = await this.getConfigRow()
    const rates = this.effectiveRates(row)

    const rawRows = await this.entryRepo
      .createQueryBuilder('e')
      .innerJoin(Voucher, 'v', 'v.id = e.voucher_id AND v.company_id = e.company_id')
      .select('e.voucher_id', 'voucherId')
      .addSelect('v.voucher_date', 'voucherDate')
      .addSelect('v.word', 'word')
      .addSelect('v.voucher_no', 'voucherNo')
      .addSelect('e.summary', 'summary')
      .addSelect('e.account_code', 'accountCode')
      .addSelect('e.account_name', 'accountName')
      .addSelect('e.debit', 'debit')
      .addSelect('e.credit', 'credit')
      .where('v.period = :period', { period })
      .andWhere('v.status IN (:...statuses)', { statuses: [VoucherStatus.APPROVED, VoucherStatus.POSTED] })
      .andWhere('v.deleted_at IS NULL')
      .andWhere("e.account_code LIKE '2221.01.%'")
      .orderBy('v.voucher_date', 'ASC')
      .addOrderBy('v.voucher_no', 'ASC')
      .addOrderBy('e.sort', 'ASC')
      .getRawMany()

    const details: TaxEntryRow[] = (rawRows as any[]).map((r) => ({
      voucherId: r.voucherId,
      voucherDate: r.voucherDate,
      word: r.word,
      voucherNo: Number(r.voucherNo),
      summary: r.summary,
      accountCode: r.accountCode,
      accountName: r.accountName,
      debit: Number(r.debit ?? 0),
      credit: Number(r.credit ?? 0),
    }))

    const accountTotals = new Map<string, { accountCode: string; accountName: string; debit: number; credit: number }>()
    let debitCents = 0
    let creditCents = 0
    const codeMap: Record<string, { debit: number; credit: number }> = {}
    for (const d of details) {
      const dCents = toCents(d.debit)
      const cCents = toCents(d.credit)
      debitCents += dCents
      creditCents += cCents
      const acc = accountTotals.get(d.accountCode) ?? {
        accountCode: d.accountCode,
        accountName: d.accountName,
        debit: 0,
        credit: 0,
      }
      acc.debit = fromCents(toCents(acc.debit) + dCents)
      acc.credit = fromCents(toCents(acc.credit) + cCents)
      accountTotals.set(d.accountCode, acc)
      const cm = codeMap[d.accountCode] ?? { debit: 0, credit: 0 }
      cm.debit += dCents
      cm.credit += cCents
      codeMap[d.accountCode] = cm
    }

    const inputTaxCents = (codeMap[VAT_CODE.input]?.debit ?? 0) - (codeMap[VAT_CODE.input]?.credit ?? 0)
    const outputTaxCents = (codeMap[VAT_CODE.output]?.credit ?? 0) - (codeMap[VAT_CODE.output]?.debit ?? 0)
    const transferOutCents =
      (codeMap[VAT_CODE.transferOut]?.credit ?? 0) - (codeMap[VAT_CODE.transferOut]?.debit ?? 0)
    const reductionCents = (codeMap[VAT_CODE.reduction]?.debit ?? 0) - (codeMap[VAT_CODE.reduction]?.credit ?? 0)
    const paidTaxCents = (codeMap[VAT_CODE.paid]?.debit ?? 0) - (codeMap[VAT_CODE.paid]?.credit ?? 0)
    const vatPayableCents = outputTaxCents - inputTaxCents + transferOutCents

    const due = this.computeDueDate(company, rates.declareDeadlineDay, period)
    return {
      period: periodStr,
      periodNumber: period,
      companyName: company.name,
      taxpayerType: company.taxpayerType,
      ...due,
      inputTax: fromCents(inputTaxCents),
      outputTax: fromCents(outputTaxCents),
      inputTransferOut: fromCents(transferOutCents),
      reduction: fromCents(reductionCents),
      paidTax: fromCents(paidTaxCents),
      vatPayable: fromCents(vatPayableCents),
      debitTotal: fromCents(debitCents),
      creditTotal: fromCents(creditCents),
      details,
      accounts: Array.from(accountTotals.values()).sort((a, b) => a.accountCode.localeCompare(b.accountCode)),
      formula: '应交增值税 = 销项税额 - 进项税额 + 进项税额转出',
      basis: '仅统计本期内已审核（approved）与已入账（posted）且未作废、未删除的凭证，科目范围 2221.01.*；进项/减免/已交税金按借方净额，销项/进项转出按贷方净额。',
    }
  }

  private async findAccountByCode(code: string): Promise<Account> {
    const account = await this.accountRepo.findOne({ where: { code } })
    if (!account) throw new BadRequestException(`未找到科目 ${code}，请检查会计科目表`)
    if (account.status !== 1) throw new BadRequestException(`科目 ${account.fullName} 已禁用`)
    if (!account.isLeaf) throw new BadRequestException(`科目 ${account.fullName} 不是明细科目`)
    return account
  }

  /** 税金及附加科目：优先 6403（企业会计准则常用编码），旧种子账套为 6301，按名称兜底 */
  private async findSurchargeExpenseAccount(): Promise<Account> {
    for (const code of [VAT_CODE.surchargeExpense, VAT_CODE.surchargeExpenseAlt]) {
      const acc = await this.accountRepo.findOne({ where: { code } })
      if (acc) return this.assertUsableAccount(acc)
    }
    const byName = await this.accountRepo.findOne({ where: { name: '税金及附加' } })
    if (byName) return this.assertUsableAccount(byName)
    throw new BadRequestException('未找到税金及附加科目（6403/6301），请检查会计科目表')
  }

  private assertUsableAccount(account: Account): Account {
    if (account.status !== 1) throw new BadRequestException(`科目 ${account.fullName} 已禁用`)
    if (!account.isLeaf) throw new BadRequestException(`科目 ${account.fullName} 不是明细科目`)
    return account
  }

  private surchargeItems(vatPayable: number, rates: {
    urbanMaintenanceRate: number
    educationSurchargeRate: number
    localEducationSurchargeRate: number
  }): SurchargeItem[] {
    const vatCents = toCents(vatPayable)
    if (vatCents <= 0) return []
    const items: Array<{ code: string; name: string; rateKey: keyof typeof rates }> = [
      { code: VAT_CODE.urban, name: '城市维护建设税', rateKey: 'urbanMaintenanceRate' },
      { code: VAT_CODE.education, name: '教育费附加', rateKey: 'educationSurchargeRate' },
      { code: VAT_CODE.localEducation, name: '地方教育附加', rateKey: 'localEducationSurchargeRate' },
    ]
    const result: SurchargeItem[] = []
    for (const it of items) {
      const rate = Number(rates[it.rateKey] ?? 0)
      const amountCents = Math.round((vatCents * rate) / 100)
      if (amountCents > 0) {
        result.push({ code: it.code, name: it.name, rate, amount: fromCents(amountCents) })
      }
    }
    return result
  }

  /** 附加税计提：按本期增值税底稿生成草稿凭证（同一期间幂等） */
  async accrueSurcharge(dto: AccrueSurchargeDto, operator: { id: string; nickname: string }): Promise<any> {
    const period = this.parsePeriod(dto.period)
    const periodStr = String(period)
    const existing = await this.voucherRepo
      .createQueryBuilder('v')
      .where('v.period = :period', { period })
      .andWhere('v.sourceType = :st', { st: VoucherSource.TAX_SURCHARGE })
      .andWhere('v.source_id = :sid', { sid: periodStr })
      .andWhere('v.status != :cancelled', { cancelled: VoucherStatus.CANCELLED })
      .andWhere('v.deleted_at IS NULL')
      .orderBy('v.created_at', 'DESC')
      .getOne()
    const base = await this.vatReturn({ period: periodStr })
    const rates = await this.getConfig()
    const surcharges = this.surchargeItems(base.vatPayable, {
      urbanMaintenanceRate: rates.urbanMaintenanceRate,
      educationSurchargeRate: rates.educationSurchargeRate,
      localEducationSurchargeRate: rates.localEducationSurchargeRate,
    })
    const total = fromCents(surcharges.reduce((sum, it) => sum + toCents(it.amount), 0))
    if (existing) {
      return {
        created: false,
        existing: true,
        period: periodStr,
        vatPayable: base.vatPayable,
        rates,
        surcharges,
        total,
        voucher: {
          id: existing.id,
          voucherNo: existing.voucherNo,
          word: existing.word,
          voucherDate: existing.voucherDate,
          status: existing.status,
          debitTotal: existing.debitTotal,
          creditTotal: existing.creditTotal,
        },
        message: '本期附加税已计提，无需重复生成',
      }
    }
    if (toCents(base.vatPayable) <= 0) {
      throw new BadRequestException(`本期应交增值税为 ${base.vatPayable.toFixed(2)}，不大于 0，无需计提附加税`)
    }
    if (!surcharges.length) {
      throw new BadRequestException('附加税税率均为 0，无需计提附加税')
    }
    const expenseAccount = await this.findSurchargeExpenseAccount()
    const entries: Array<{ summary: string; accountId: string; debit?: number; credit?: number }> = []
    const summary = `计提${periodStr}附加税`
    entries.push({ summary, accountId: expenseAccount.id, debit: total })
    for (const item of surcharges) {
      const acc = await this.findAccountByCode(item.code)
      entries.push({ summary: `${summary}（${item.name}）`, accountId: acc.id, credit: item.amount })
    }
    const voucher = await this.vouchersService.create(
      {
        word: '记',
        voucherDate: periodEndDate(period),
        remark: `附加税计提 ${periodStr}（应交增值税 ${base.vatPayable.toFixed(2)}）`,
        entries,
      },
      operator,
      false,
      { type: VoucherSource.TAX_SURCHARGE, id: periodStr },
    )
    this.logger.log(`附加税计提完成 period=${periodStr} voucher=${voucher.voucherNo} total=${total}`)
    return {
      created: true,
      existing: false,
      period: periodStr,
      vatPayable: base.vatPayable,
      rates,
      surcharges,
      total,
      voucher,
    }
  }

  private async resolveBankAccount(bankAccountId?: string): Promise<BankAccount> {
    if (bankAccountId) {
      const bank = await this.bankRepo.findOne({ where: { id: bankAccountId } })
      if (!bank) throw new BadRequestException('银行资金账户不存在')
      return bank
    }
    const banks = await this.bankRepo.find({ order: { createdAt: 'ASC' } })
    if (!banks.length) throw new BadRequestException('请先在资金账户中维护银行账户，再生成缴税凭证')
    return banks[0]
  }

  /** 按底稿或完税凭证明细生成税款缴纳凭证草稿 */
  async generatePaymentVoucher(dto: GenerateTaxPaymentDto, operator: { id: string; nickname: string }): Promise<any> {
    const period = this.parsePeriod(dto.period)
    const periodStr = String(period)
    const base = await this.vatReturn({ period: periodStr })
    const rates = await this.getConfig()
    const surcharges = this.surchargeItems(base.vatPayable, {
      urbanMaintenanceRate: rates.urbanMaintenanceRate,
      educationSurchargeRate: rates.educationSurchargeRate,
      localEducationSurchargeRate: rates.localEducationSurchargeRate,
    })
    const surchargeTotalCents = surcharges.reduce((sum, it) => sum + toCents(it.amount), 0)
    const includeVat = dto.includeVat !== false
    const includeSurcharge = dto.includeSurcharge !== false
    const vatPayableCents = toCents(base.vatPayable) > 0 ? toCents(base.vatPayable) : 0

    type PayLine = { accountCode: string; amountCents: number; summary: string }
    const lines: PayLine[] = []
    const useItems = Array.isArray(dto.items) && dto.items.length > 0
    if (useItems) {
      for (const it of dto.items as Array<{ accountCode: string; amount: number; summary?: string }>) {
        const code = String(it.accountCode ?? '').trim()
        if (!code) throw new BadRequestException('完税凭证明细缺少科目编码')
        const amountCents = toCents(it.amount)
        if (amountCents <= 0) throw new BadRequestException(`科目 ${code} 的缴纳金额必须大于 0`)
        lines.push({
          accountCode: code,
          amountCents,
          summary: it.summary || `${periodStr} 缴纳税款`,
        })
      }
    } else {
      if (includeVat && vatPayableCents > 0) {
        lines.push({ accountCode: VAT_CODE.vatPayable, amountCents: vatPayableCents, summary: `${periodStr} 缴纳增值税` })
      }
      if (includeSurcharge) {
        for (const it of surcharges) {
          lines.push({
            accountCode: it.code,
            amountCents: toCents(it.amount),
            summary: `${periodStr} 缴纳${it.name}`,
          })
        }
      }
    }
    if (!lines.length) {
      throw new BadRequestException('本期无应缴税款，无需生成缴纳凭证')
    }
    const bank = await this.resolveBankAccount(dto.bankAccountId)
    const totalCents = lines.reduce((sum, l) => sum + l.amountCents, 0)
    const entries: Array<{ summary: string; accountId: string; debit?: number; credit?: number }> = []
    for (const line of lines) {
      const acc = await this.findAccountByCode(line.accountCode)
      entries.push({ summary: line.summary, accountId: acc.id, debit: fromCents(line.amountCents) })
    }
    const bankAccount = await this.findAccountByCode(bank.accountCode)
    entries.push({
      summary: `${periodStr} 缴纳税款（${bank.name}）`,
      accountId: bankAccount.id,
      credit: fromCents(totalCents),
    })
    const paymentDate = dto.paymentDate ? dayjs(dto.paymentDate) : dayjs(periodEndDate(period))
    if (!paymentDate.isValid()) throw new BadRequestException('缴纳日期不合法')
    const voucher = await this.vouchersService.create(
      {
        word: '记',
        voucherDate: paymentDate.format('YYYY-MM-DD'),
        remark: dto.remark || `税款缴纳 ${periodStr}`,
        entries,
      },
      operator,
      false,
      { type: VoucherSource.TAX_PAYMENT, id: periodStr },
    )
    const basisPayableCents =
      (includeVat || useItems ? vatPayableCents : 0) + (includeSurcharge || useItems ? surchargeTotalCents : 0)
    const derivedBasisCents = useItems
      ? basisPayableCents
      : (includeVat ? vatPayableCents : 0) + (includeSurcharge ? surchargeTotalCents : 0)
    const differenceCents = totalCents - derivedBasisCents
    const breakdown = lines.map((l) => ({ accountCode: l.accountCode, amount: fromCents(l.amountCents) }))
    this.logger.log(`税款缴纳凭证已生成 period=${periodStr} voucher=${voucher.voucherNo} total=${fromCents(totalCents)}`)
    return {
      voucher,
      reconciliation: {
        period: periodStr,
        basis: {
          vatPayable: base.vatPayable,
          vatPayableIncluded: useItems ? vatPayableCents > 0 : includeVat,
          surchargeTotal: fromCents(surchargeTotalCents),
          surchargeIncluded: useItems ? surchargeTotalCents > 0 : includeSurcharge,
          totalPayable: fromCents(derivedBasisCents),
        },
        breakdown,
        voucherTotal: fromCents(totalCents),
        difference: fromCents(differenceCents),
        matched: differenceCents === 0,
        source: useItems ? 'tax_payment_receipt' : 'vat_return',
      },
    }
  }
}
