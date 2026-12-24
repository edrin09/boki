import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'
import { decimalTransformer } from '../common/transformers/decimal.transformer'

/**
 * 审批矩阵规则（IC-09 / GAP-12）
 *
 * 按单据类型 + 金额闭区间 + 部门/项目（空表示不限）匹配，
 * 命中的一组规则按 stepNo 升序形成审批链；审批人指定 approverId 或 approverRoleCode 二选一。
 */
@Entity('fin_approval_rule')
@Index('idx_approval_rule_company', ['companyId'])
export class ApprovalRule extends BaseEntity {
  @Index('idx_approval_rule_company_doc')
  @Column({ name: 'company_id', type: 'varchar', length: 36, comment: '账套ID' })
  companyId: string

  @Column({ name: 'doc_type', type: 'varchar', length: 30, comment: '单据类型：expense_claim / loan（其余预留）' })
  docType: string

  @Column({ name: 'min_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '金额下限（含）' })
  minAmount: number

  @Column({ name: 'max_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '金额上限（含）' })
  maxAmount: number

  @Column({ name: 'department_id', type: 'varchar', length: 64, nullable: true, comment: '限定部门ID（空=不限部门）' })
  departmentId: string | null

  @Column({ name: 'project_id', type: 'varchar', length: 64, nullable: true, comment: '限定项目ID（空=不限项目）' })
  projectId: string | null

  @Column({ name: 'approver_id', type: 'varchar', length: 64, nullable: true, comment: '指定审批人用户ID（与 approverRoleCode 二选一）' })
  approverId: string | null

  @Column({ name: 'approver_role_code', type: 'varchar', length: 50, nullable: true, comment: '指定审批角色 code（与 approverId 二选一）' })
  approverRoleCode: string | null

  @Column({ name: 'step_no', type: 'int', default: 1, comment: '步骤序号（升序）' })
  stepNo: number

  @Column({ type: 'boolean', default: true, comment: '是否启用' })
  enabled: boolean

  @Column({ type: 'int', default: 0, comment: '同步骤排序' })
  sort: number

  @Column({ length: 200, nullable: true, comment: '备注' })
  remark: string | null
}

/**
 * 审批记录（IC-09 / GAP-12）：每一步审批、驳回、无规则直通、单人自审留痕
 */
@Entity('fin_approval_record')
@Index('idx_approval_record_doc', ['companyId', 'docType', 'docId'])
export class ApprovalRecord extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, comment: '账套ID' })
  companyId: string

  @Column({ name: 'doc_type', type: 'varchar', length: 30, comment: '单据类型：expense_claim / loan' })
  docType: string

  @Column({ name: 'doc_id', type: 'varchar', length: 64, comment: '单据ID' })
  docId: string

  @Column({ name: 'rule_id', type: 'varchar', length: 64, nullable: true, comment: '命中的规则ID（无规则/历史快照可为空）' })
  ruleId: string | null

  @Column({ name: 'step_no', type: 'int', default: 0, comment: '步骤序号（无规则为 0）' })
  stepNo: number

  @Column({ name: 'approver_id', type: 'varchar', length: 64, nullable: true, comment: '操作人ID' })
  approverId: string | null

  @Column({ name: 'approver_name', type: 'varchar', length: 50, nullable: true, comment: '操作人姓名快照' })
  approverName: string | null

  @Column({ type: 'varchar', length: 20, comment: '动作：approved / rejected / self_recorded / no_rule' })
  action: string

  @Column({ type: 'text', nullable: true, comment: '审批意见/驳回原因' })
  comment: string | null

  @Column({ type: 'decimal', precision: 18, scale: 2, nullable: true, transformer: decimalTransformer, comment: '审批时单据金额快照' })
  amount: number | null
}