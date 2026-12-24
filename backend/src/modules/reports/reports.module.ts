import { Module } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'
import { Account } from '../../entities/account.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { Receipt } from '../../entities/receipt.entity'
import { Partner } from '../../entities/partner.entity'
import { Payroll, ExpenseClaim, Loan } from '../../entities/hr.entity'
import { FixedExpense, FixedExpenseLog } from '../../entities/fixed-expense.entity'
import { InitialBalance } from '../../entities/initial-balance.entity'
import { Period } from '../../entities/period.entity'
import { Company } from '../../entities/company.entity'
import { BooksModule } from '../books/books.module'
import { ReportsService } from './reports.service'
import { AnalysisService } from './analysis.service'
import { ReportPrintService } from './report-print.service'
import { ReportNotesService } from './report-notes.service'
import { ArchiveService } from './archive.service'
import { ReportsController, MonthlyCheckController } from './reports.controller'
import { BusinessPdfService } from '../../common/pdf/business-pdf.service'

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Account,
      Voucher,
      VoucherEntry,
      Receipt,
      Partner,
      Payroll,
      Loan,
      ExpenseClaim,
      FixedExpense,
      FixedExpenseLog,
      InitialBalance,
      Period,
      Company,
    ]),
    BooksModule,
  ],
  controllers: [ReportsController, MonthlyCheckController],
  providers: [ReportsService, AnalysisService, BusinessPdfService, ReportPrintService, ReportNotesService, ArchiveService],
  exports: [ReportsService, AnalysisService, ReportPrintService, ReportNotesService, ArchiveService, BusinessPdfService],
})
export class ReportsModule {}
