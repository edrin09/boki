import { Module } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'
import { Account } from '../../entities/account.entity'
import { BankAccount } from '../../entities/bank-account.entity'
import { TaxConfig } from '../../entities/tax-config.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { VouchersModule } from '../vouchers/vouchers.module'
import { TaxService } from './tax.service'
import { TaxController } from './tax.controller'

@Module({
  imports: [
    TypeOrmModule.forFeature([TaxConfig, Account, BankAccount, Voucher, VoucherEntry]),
    VouchersModule,
  ],
  controllers: [TaxController],
  providers: [TaxService],
  exports: [TaxService],
})
export class TaxModule {}
