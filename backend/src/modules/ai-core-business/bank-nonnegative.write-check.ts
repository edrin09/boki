import { BadRequestException, Injectable, OnModuleInit } from '@nestjs/common'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import type { CompanyScopedRepository } from '../../common/company/company.repository'
import { ALL_DATA_SCOPE } from '../../common/company/data-scope.service'
import { fromCents, toCents } from '../../common/utils/money.util'
import { toPeriod } from '../../common/utils/date.util'
import { Account } from '../../entities/account.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { BooksService } from '../books/books.service'
import {
  registerVoucherWriteCheck,
  unregisterVoucherWriteCheck,
  type VoucherWriteCheckContext,
  type VoucherWriteCheckHook,
} from '../vouchers/voucher-lifecycle.registry'

/**
 * 银行存款 / 库存现金不得为负（财务口径硬约束）。
 *
 * 银行不会垫钱给你：账面货币资金科目出现负数，一定是收款漏记或付款记错账户。
 * 所有凭证写入路径（create / update / approve）都会经过 assertWriteAllowed，
 * 这里挂成录入前校验钩子统一拦截，AI 动作复用同一条业务 service，自然受同一约束。
 *
 * 判断口径：
 * - 取「截至凭证日期所在期间」的期末净余额（含未审核凭证，借方为增、贷方为减）；
 * - 修改已有凭证时，先从余额里加回该凭证原分录的净影响，再叠加本次分录的净变动；
 * - 红字冲销（借贷为负）按同方向负数计入，不会造成「贷方冲减」变成正数的问题。
 */
@Injectable()
export class BankNonnegativeWriteCheck implements OnModuleInit {
  private readonly hook: VoucherWriteCheckHook = (ctx) => this.check(ctx)

  constructor(
    private readonly books: BooksService,
    @InjectCompanyRepo(Account) private readonly accountRepo: CompanyScopedRepository<Account>,
    @InjectCompanyRepo(VoucherEntry) private readonly entryRepo: CompanyScopedRepository<VoucherEntry>,
  ) {}

  onModuleInit(): void {
    registerVoucherWriteCheck(this.hook)
  }

  onModuleDestroy(): void {
    unregisterVoucherWriteCheck(this.hook)
  }

  private async check(ctx: VoucherWriteCheckContext): Promise<void> {
    const entries = ctx.entries ?? []
    if (!entries.length) return
    const touchedCodes = new Set(
      entries
        .map((e) => String(e.accountCode ?? '').trim())
        .filter(Boolean),
    )
    if (!touchedCodes.size) return

    const accounts = await this.accountRepo.find()
    const fundAccounts = accounts.filter(
      (a) =>
        (a.isBank || a.isCash || /^(1001|1002|1012)/.test(String(a.code ?? ''))) &&
        touchedCodes.has(String(a.code ?? '')),
    )
    if (!fundAccounts.length) return

    // 会计期间：凭证日期缺失时无法定位期间，交给业务层其它校验处理
    const period = ctx.voucherDate ? toPeriod(ctx.voucherDate) : null
    if (!period) return

    const { balances, accounts: allAccounts } = await this.books.getBalances(
      { endPeriod: period },
      { includeUnapproved: true, dataScope: ALL_DATA_SCOPE },
    )
    const byCode = new Map(allAccounts.map((a) => [String(a.code), a]))

    // 修改已有凭证：扣掉原分录的净影响，避免把自己的旧金额算两遍
    const ownNetByAccount = new Map<string, number>()
    if (ctx.voucherId) {
      const oldEntries = await this.entryRepo.find({ where: { voucherId: ctx.voucherId } })
      for (const e of oldEntries) {
        const key = String(e.accountId ?? '')
        const net = toCents(e.debit) - toCents(e.credit)
        ownNetByAccount.set(key, (ownNetByAccount.get(key) ?? 0) + net)
      }
    }
    // 本次分录按科目编码汇总净变动（借正贷负）
    const deltaByCode = new Map<string, number>()
    for (const e of entries) {
      const code = String(e.accountCode ?? '').trim()
      if (!code) continue
      deltaByCode.set(code, (deltaByCode.get(code) ?? 0) + toCents(e.debit) - toCents(e.credit))
    }

    for (const account of fundAccounts) {
      const code = String(account.code ?? '')
      const target = byCode.get(code) ?? account
      const amountSet = balances.get(target.id)
      const closing = amountSet ? amountSet.closeDebit - amountSet.closeCredit : 0
      const ownNet = ownNetByAccount.get(account.id) ?? 0
      const delta = deltaByCode.get(code) ?? 0
      const after = closing - ownNet + delta
      if (after < 0) {
        const label = account.isBank ? '银行存款' : account.isCash ? '库存现金' : '货币资金'
        throw new BadRequestException(
          `${label}科目「${account.fullName || account.name}」${ctx.voucherDate} 记账后余额将为负数（${fromCents(after)} 元），银行不会垫钱：请先核对收款是否漏记或付款是否记错账户`,
        )
      }
    }
  }
}
