import { Module } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'
import { Account } from '../../entities/account.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { InitialBalance } from '../../entities/initial-balance.entity'
import { BankAccount } from '../../entities/bank-account.entity'
import { Voucher } from '../../entities/voucher.entity'
import { ClassifyRule } from '../../entities/classify-rule.entity'
import { FixedExpense } from '../../entities/fixed-expense.entity'
import { CashFlow, IncomeExpense, WriteOff } from '../../entities/business.entity'
import { AccountsService } from './accounts.service'
import { AccountsController } from './accounts.controller'

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Account,
      VoucherEntry,
      Voucher,
      InitialBalance,
      BankAccount,
      ClassifyRule,
      FixedExpense,
      CashFlow,
      IncomeExpense,
      WriteOff,
    ]),
  ],
  controllers: [AccountsController],
  providers: [AccountsService],
  exports: [AccountsService],
})
export class AccountsModule {}