import { Module } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'
import { Account } from '../../entities/account.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { InitialBalance } from '../../entities/initial-balance.entity'
import { Partner } from '../../entities/partner.entity'
import { Department } from '../../entities/department.entity'
import { Project } from '../../entities/project.entity'
import { Company } from '../../entities/company.entity'
import { BooksService } from './books.service'
import { BooksController } from './books.controller'
import { BusinessPdfService } from '../../common/pdf/business-pdf.service'

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Account,
      Voucher,
      VoucherEntry,
      InitialBalance,
      Partner,
      Department,
      Project,
      Company,
    ]),
  ],
  controllers: [BooksController],
  providers: [BooksService, BusinessPdfService],
  exports: [BooksService],
})
export class BooksModule {}
