export * from './base.entity'
export * from './permission.entity'
export * from './role.entity'
export * from './user.entity'
export * from './company.entity'
export * from './user-company.entity'
export * from './account.entity'
export * from './partner.entity'
export * from './bank-account.entity'
export * from './department.entity'
export * from './project.entity'
export * from './initial-balance.entity'
export * from './period.entity'
export * from './voucher.entity'
export * from './voucher-seq.entity'
export * from './voucher-entry.entity'
export * from './voucher-revision.entity'
export * from './voucher-attachment.entity'
export * from './voucher-receipt.entity'
export * from './business.entity'
export * from './hr.entity'
export * from './receipt.entity'
export * from './sys-log.entity'
export * from './sys-login-log.entity'
export * from './sys-auth-session.entity'
export * from './sys-login-ip-guard.entity'
export * from './voucher-status-log.entity'
export * from './sys-config.entity'
export * from './classify-rule.entity'
export * from './fixed-expense.entity'
export * from './ai-doc.entity'
export * from './approval.entity'
export * from './report-item-map.entity'
export * from './report-issue.entity'
export * from './voucher-print-log.entity'
export * from './report-note.entity'
export * from './report-archive.entity'
export * from './cash-count.entity'
export * from './tax-config.entity'
export * from './social-withholding.entity'
export * from './aux-dimension.entity'
export * from './aux-value.entity'

import { Permission } from './permission.entity'
import { Role } from './role.entity'
import { User } from './user.entity'
import { Company } from './company.entity'
import { UserCompany } from './user-company.entity'
import { Account } from './account.entity'
import { Partner } from './partner.entity'
import { BankAccount } from './bank-account.entity'
import { Department } from './department.entity'
import { Project } from './project.entity'
import { InitialBalance } from './initial-balance.entity'
import { Period } from './period.entity'
import { Voucher } from './voucher.entity'
import { VoucherSeq } from './voucher-seq.entity'
import { VoucherEntry } from './voucher-entry.entity'
import { VoucherRevision } from './voucher-revision.entity'
import { VoucherAttachment } from './voucher-attachment.entity'
import { VoucherReceipt } from './voucher-receipt.entity'
import {
  CashFlow,
  WriteOff,
  WriteOffDetail,
  IncomeExpense,
  BankStmtRow,
  BankReconcileMatch,
  BankOutstandingItem,
} from './business.entity'
import {
  Employee,
  ExpenseClaim,
  ExpenseClaimItem,
  Loan,
  EmployeeSettlement,
  Payroll,
  PayrollItem,
} from './hr.entity'
import { SysLog } from './sys-log.entity'
import { SysLoginLog } from './sys-login-log.entity'
import { SysAuthSession } from './sys-auth-session.entity'
import { SysLoginIpGuard } from './sys-login-ip-guard.entity'
import { VoucherStatusLog } from './voucher-status-log.entity'
import { Receipt } from './receipt.entity'
import { SysConfig } from './sys-config.entity'
import { ClassifyRule } from './classify-rule.entity'
import { FixedExpense, FixedExpenseLog } from './fixed-expense.entity'
import { AiActionAlias, AiDocTypeConfig } from './ai-doc.entity'
import { ApprovalRule, ApprovalRecord } from './approval.entity'
import { ReportItemMap } from './report-item-map.entity'
import { ReportIssue } from './report-issue.entity'
import { VoucherPrintLog } from './voucher-print-log.entity'
import { ReportNote } from './report-note.entity'
import { ReportArchive } from './report-archive.entity'
import { CashCount } from './cash-count.entity'
import { InputVatLedger } from './input-vat-ledger.entity'
import { TaxConfig } from './tax-config.entity'
import { SocialInsuranceConfig, SocialPayment, SocialPaymentItem } from './social-withholding.entity'
import { AuxDimension } from './aux-dimension.entity'
import { VoucherEntryAux, InitialBalanceAux } from './aux-value.entity'

/** 全部实体（供 TypeORM 加载） */
export const entities = [
  Permission,
  Role,
  User,
  Company,
  UserCompany,
  Account,
  Partner,
  BankAccount,
  Department,
  Project,
  InitialBalance,
  Period,
  Voucher,
  VoucherSeq,
  VoucherEntry,
  VoucherRevision,
  VoucherAttachment,
  VoucherReceipt,
  CashFlow,
  WriteOff,
  WriteOffDetail,
  IncomeExpense,
  BankStmtRow,
  BankReconcileMatch,
  BankOutstandingItem,
  Employee,
  ExpenseClaim,
  ExpenseClaimItem,
  Loan,
  EmployeeSettlement,
  Payroll,
  PayrollItem,
  Receipt,
  SysConfig,
  ClassifyRule,
  SysLog,
  SysLoginLog,
  SysAuthSession,
  SysLoginIpGuard,
  VoucherStatusLog,
  FixedExpense,
  FixedExpenseLog,
  AiDocTypeConfig,
  AiActionAlias,
  ApprovalRule,
  ApprovalRecord,
  ReportItemMap,
  ReportIssue,
  VoucherPrintLog,
  ReportNote,
  ReportArchive,
  CashCount,
  InputVatLedger,
  TaxConfig,
  SocialInsuranceConfig,
  SocialPayment,
  SocialPaymentItem,
  AuxDimension,
  VoucherEntryAux,
  InitialBalanceAux,
]
