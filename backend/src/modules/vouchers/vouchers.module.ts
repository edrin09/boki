import { Module } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { VoucherRevision } from '../../entities/voucher-revision.entity'
import { VoucherAttachment } from '../../entities/voucher-attachment.entity'
import { VoucherReceipt } from '../../entities/voucher-receipt.entity'
import { Account } from '../../entities/account.entity'
import { Partner } from '../../entities/partner.entity'
import { Department } from '../../entities/department.entity'
import { Project } from '../../entities/project.entity'
import { CashFlow } from '../../entities/business.entity'
import { BankAccount } from '../../entities/bank-account.entity'
import { SysConfig } from '../../entities/sys-config.entity'
import { PeriodModule } from '../period/period.module'
import { VouchersService } from './vouchers.service'
import { VouchersController } from './vouchers.controller'
import { BusinessPdfService } from '../../common/pdf/business-pdf.service'

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Voucher,
      VoucherEntry,
      VoucherRevision,
      VoucherAttachment,
      VoucherReceipt,
      Account,
      Partner,
      Department,
      Project,
      CashFlow,
      BankAccount,
      SysConfig,
    ]),
    PeriodModule,
  ],
  controllers: [VouchersController],
  providers: [VouchersService, BusinessPdfService],
  exports: [VouchersService],
})
export class VouchersModule {}
