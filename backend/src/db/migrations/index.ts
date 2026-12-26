import type { MigrationScript } from './types'
import { migration20261215P2Period } from './20261215-01-p2-period'
import { migration20261216P3VoucherInternalControl } from './20261216-01-p3-voucher-internal-control'
import { migration20261216P3FixedExpenseDraft } from './20261216-02-p3-fixed-expense-draft'
import { migration20261216P2CarryForwardSource } from './20261216-03-p2-carry-forward-source'
import { migration20261216P2InitialBalanceLock } from './20261216-04-p2-initial-balance-lock'
import { migration20261217P3VoucherLifecycle } from './20261217-01-p3-voucher-lifecycle'
import { migration20261218P3PostedRevisionAttachment } from './20261218-01-p3-posted-revision-attachment'
import { migration20261218P3AuditLogSchema } from './20261218-02-p3-audit-log-schema'
import { migration20261218P3RolePermissionCustomized } from './20261218-03-p3-role-permission-customized'
import { migration20261218P3VoucherSeqSource } from './20261218-04-p3-voucher-seq-source'
import { migration20261218P3ReceiptAuditRetention } from './20261218-05-p3-receipt-audit-retention'
import { migration20261218P3ReceiptReversalCorrection } from './20261218-06-p3-receipt-reversal-correction'
import { migration20261218P3ApprovalMatrix } from './20261218-07-p3-approval-matrix'
import { migration20261218P3DataScope } from './20261218-08-p3-data-scope'
import { migration20261218P4ReportVoucherAudit } from './20261218-09-p4-report-voucher-audit'
import { migration20261218P4ReportNotesArchive } from './20261218-10-p4-report-notes-archive'
import { migration20261218P5BankReconcile } from './20261218-11-p5-bank-reconcile'
import { migration20261218P5BankStmtBankView } from './20261218-12-p5-bank-stmt-bank-view'
import { migration20261218P5CashFlowApprove } from './20261218-13-p5-cashflow-approve'
import { migration20261218P5WriteOffDetail } from './20261218-14-p5-writeoff-detail'
import { migration20261218P5ClassifyRuleAccountId } from './20261218-15-p5-classify-rule-account-id'
import { migration20261218P5CashCount } from './20261218-16-p5-cash-count'
import { migration20261218P5InvoiceVerifyInputTax } from './20261218-17-p5-invoice-verify-input-tax'
import { migration20261218P6TaxBase } from './20261218-18-p6-tax-base'
import { migration20261218P6PayrollTax } from './20261218-19-p6-payroll-tax'
import { migration20261218P6SocialWithholding } from './20261218-20-p6-social-withholding'
import { migration20261219P7AuthVersion } from './20261219-01-p7-auth-version'
import { migration20261219P7AuthSession } from './20261219-02-p7-auth-session'
import { migration20261219P7PasswordPolicy } from './20261219-03-p7-password-policy'
import { migration20261219P7LoginIpGuard } from './20261219-04-p7-login-ip-guard'
import { migration20261219P7Totp } from './20261219-05-p7-totp'
import { migration20261219P7AuxDimension } from './20261219-06-p7-aux-dimension'
import { migration20261224RestoreVoucherAttachments } from './20261224-01-restore-voucher-attachments'
import { migration20261224RestoreInvoiceLinks } from './20261224-02-restore-invoice-links'
import { migration20261225ReceiptContractLink } from './20261225-01-receipt-contract-link'
import { migration20261225ProjectStatusAutoEnd } from './20261225-02-project-status-auto-end'
import { migration20261225VoucherContractLink } from './20261225-03-voucher-contract-link'
import { migration20261226VoucherAutoPost } from './20261226-01-voucher-auto-post'
import { migration20261225MergeContractsPermission } from './20261225-04-merge-contracts-permission'
import { migration20261226ReceiptVoucherStatusSync } from './20261226-02-receipt-voucher-status-sync'
import { migration20261227ReceiptPartialIndexCleanup } from './20261227-01-receipt-partial-index-cleanup'

/**
 * 内核迁移脚本清单（按 version 升序执行）。
 *
 * 约定：
 * - version 一旦发布不得修改，只追加新脚本；
 * - up() 必须幂等，重复执行不得报错；
 * - 表结构以实体定义为准时，直接调用 ctx.reconcileEntitySchema() 补表，不要在脚本里手写 CREATE TABLE；
 * - 已执行过的 version 记录在 sys_schema_version，重跑不会再执行。
 */
export const CORE_MIGRATIONS: MigrationScript[] = [
  migration20261215P2Period,
  migration20261216P3VoucherInternalControl,
  migration20261216P3FixedExpenseDraft,
  migration20261216P2CarryForwardSource,
  migration20261216P2InitialBalanceLock,
  migration20261217P3VoucherLifecycle,
  migration20261218P3PostedRevisionAttachment,
  migration20261218P3AuditLogSchema,
  migration20261218P3RolePermissionCustomized,
  migration20261218P3VoucherSeqSource,
  migration20261218P3ReceiptAuditRetention,
  migration20261218P3ReceiptReversalCorrection,
  migration20261218P3ApprovalMatrix,
  migration20261218P3DataScope,
  migration20261218P4ReportVoucherAudit,
  migration20261218P4ReportNotesArchive,
  migration20261218P5BankReconcile,
  migration20261218P5BankStmtBankView,
  migration20261218P5CashFlowApprove,
  migration20261218P5WriteOffDetail,
  migration20261218P5ClassifyRuleAccountId,
  migration20261218P5CashCount,
  migration20261218P5InvoiceVerifyInputTax,
  migration20261218P6TaxBase,
  migration20261218P6PayrollTax,
  migration20261218P6SocialWithholding,
  migration20261219P7AuthVersion,
  migration20261219P7AuthSession,
  migration20261219P7PasswordPolicy,
  migration20261219P7LoginIpGuard,
  migration20261219P7Totp,
  migration20261219P7AuxDimension,
  migration20261224RestoreVoucherAttachments,
  migration20261224RestoreInvoiceLinks,
  migration20261225ReceiptContractLink,
  migration20261225ProjectStatusAutoEnd,
  migration20261225VoucherContractLink,
  migration20261226VoucherAutoPost,
  migration20261225MergeContractsPermission,
  migration20261226ReceiptVoucherStatusSync,
  migration20261227ReceiptPartialIndexCleanup,
]

export type { MigrationContext, MigrationScript, PluginMigrationSource } from './types'
export { runDatabaseMigrations, SCHEMA_VERSION_TABLE, migrationBackupDir } from './runner'
