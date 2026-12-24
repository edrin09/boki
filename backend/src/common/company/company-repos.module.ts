import { Global, Module } from '@nestjs/common'
import { companyRepoProviders } from './company-repo.decorator'
import { Account } from '../../entities/account.entity'
import { BankAccount } from '../../entities/bank-account.entity'
import { Partner } from '../../entities/partner.entity'
import { Department } from '../../entities/department.entity'
import { Project } from '../../entities/project.entity'
import { InitialBalance } from '../../entities/initial-balance.entity'
import { Period } from '../../entities/period.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { VoucherRevision } from '../../entities/voucher-revision.entity'
import { VoucherAttachment } from '../../entities/voucher-attachment.entity'
import { VoucherReceipt } from '../../entities/voucher-receipt.entity'
import { VoucherStatusLog } from '../../entities/voucher-status-log.entity'
import { ReportItemMap } from '../../entities/report-item-map.entity'
import { ReportIssue } from '../../entities/report-issue.entity'
import { VoucherPrintLog } from '../../entities/voucher-print-log.entity'
import { ReportNote } from '../../entities/report-note.entity'
import { ReportArchive } from '../../entities/report-archive.entity'
import { CashFlow } from '../../entities/business.entity'
import { WriteOff, WriteOffDetail } from '../../entities/business.entity'
import { IncomeExpense } from '../../entities/business.entity'
import { Employee } from '../../entities/hr.entity'
import { ExpenseClaim } from '../../entities/hr.entity'
import { ExpenseClaimItem } from '../../entities/hr.entity'
import { Loan } from '../../entities/hr.entity'
import { EmployeeSettlement } from '../../entities/hr.entity'
import { BankStmtRow } from '../../entities/business.entity'
import { BankReconcileMatch, BankOutstandingItem } from '../../entities/business.entity'
import { Payroll } from '../../entities/hr.entity'
import { PayrollItem } from '../../entities/hr.entity'
import { Receipt } from '../../entities/receipt.entity'
import { ClassifyRule } from '../../entities/classify-rule.entity'
import { FixedExpense, FixedExpenseLog } from '../../entities/fixed-expense.entity'
import { AiActionAlias, AiDocTypeConfig } from '../../entities/ai-doc.entity'
import { CashCount } from '../../entities/cash-count.entity'
import { InputVatLedger } from '../../entities/input-vat-ledger.entity'
import { TaxConfig } from '../../entities/tax-config.entity'
import { SocialInsuranceConfig, SocialPayment, SocialPaymentItem } from '../../entities/social-withholding.entity'
import { SysAuthSession } from '../../entities/sys-auth-session.entity'

/** 所有需要公司隔离的业务实体 */
export const COMPANY_SCOPED_ENTITIES = [
  Account,
  BankAccount,
  Partner,
  Department,
  Project,
  InitialBalance,
  Period,
  Voucher,
  VoucherEntry,
  VoucherRevision,
  VoucherAttachment,
  VoucherReceipt,
  VoucherStatusLog,
  ReportItemMap,
  ReportIssue,
  VoucherPrintLog,
  ReportNote,
  ReportArchive,
  CashFlow,
  WriteOff,
  WriteOffDetail,
  IncomeExpense,
  Employee,
  ExpenseClaim,
  ExpenseClaimItem,
  Loan,
  EmployeeSettlement,
  BankStmtRow,
  BankReconcileMatch,
  BankOutstandingItem,
  Payroll,
  PayrollItem,
  Receipt,
  ClassifyRule,
  FixedExpense,
  FixedExpenseLog,
  AiDocTypeConfig,
  AiActionAlias,
  CashCount,
  InputVatLedger,
  TaxConfig,
  SocialInsuranceConfig,
  SocialPayment,
  SocialPaymentItem,
  SysAuthSession,
]

/**
 * 公司隔离仓储提供者集合。
 *
 * 设为 @Global 后各业务模块直接用 `@InjectCompanyRepo(Entity)` 注入，
 * 无需在每个模块里重复注册。
 * 注意：底层 Repository 仍需模块内 TypeOrmModule.forFeature 注册，
 * 但本模块的 provider 只依赖 DataSource，因此可全局共享。
 */
const providers = companyRepoProviders(...COMPANY_SCOPED_ENTITIES)

@Global()
@Module({
  providers,
  exports: providers.map((p: any) => p.provide),
})
export class CompanyReposModule {}
