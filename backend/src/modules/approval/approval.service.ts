import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { CompanyScopedRepository } from '../../common/company/company.repository'
import { InjectCompanyRepo } from '../../common/company/company-repo.decorator'
import { requireCompanyId } from '../../common/company/company-context'
import { ApprovalRecord, ApprovalRule } from '../../entities/approval.entity'
import { Company } from '../../entities/company.entity'
import { User } from '../../entities/user.entity'
import { toCents } from '../../common/utils/money.util'
import type { Operator } from '../../common/types/operator'
import type { SaveApprovalRuleDto } from './dto/approval.dto'

/** 审批链步骤快照（存 approval_steps） */
export interface ApprovalStepSnapshot {
  stepNo: number
  ruleId: string
  approverId: string | null
  approverRoleCode: string | null
  status: 'pending' | 'approved' | 'rejected'
  actedBy: string | null
  actedByName: string | null
  actedAt: string | null
  comment: string | null
}

/** 待审批单据的业务维度（由报销单/借款单传入） */
export interface ApprovalDocInfo {
  id: string
  amount: number
  departmentId?: string | null
  projectId?: string | null
  createdBy?: string | null
}

/** 单据上可持久化审批快照的字段 */
export interface ApprovalEntityShape {
  approvalSteps?: string | null
  approvalStep?: number | null
}

/** 审批推进结果：pending=true 表示尚未到末级步骤，单据应保持原状态 */
export interface ApprovalDecision {
  pending: boolean
  approvalSteps: string | null
  approvalStep: number
}

/** 允许接入审批矩阵的单据类型（工资单/付款/采购等预留，后续批次扩展） */
export const APPROVAL_DOC_TYPES = ['expense_claim', 'loan'] as const

function round2(value: number): number {
  return toCents(Number(value ?? 0)) / 100
}

@Injectable()
export class ApprovalService {
  constructor(
    @InjectCompanyRepo(ApprovalRule) private readonly ruleRepo: CompanyScopedRepository<ApprovalRule>,
    @InjectCompanyRepo(ApprovalRecord) private readonly recordRepo: CompanyScopedRepository<ApprovalRecord>,
  ) {}

  // ==================== 规则 CRUD ====================

  async listRules(docType?: string): Promise<ApprovalRule[]> {
    const where: Record<string, unknown> = {}
    if (docType) where.docType = docType
    return this.ruleRepo.find({
      where,
      order: { docType: 'ASC', stepNo: 'ASC', sort: 'ASC', createdAt: 'ASC' },
    })
  }

  async createRule(dto: SaveApprovalRuleDto): Promise<ApprovalRule> {
    const data = this.normalizeRule(dto)
    const rule = this.ruleRepo.create(data)
    return this.ruleRepo.save(rule)
  }

  async updateRule(id: string, dto: SaveApprovalRuleDto): Promise<ApprovalRule> {
    const rule = await this.findRule(id)
    Object.assign(rule, this.normalizeRule(dto))
    return this.ruleRepo.save(rule)
  }

  async removeRule(id: string): Promise<{ id: string; deleted: boolean }> {
    await this.findRule(id)
    await this.ruleRepo.delete({ id })
    return { id, deleted: true }
  }

  // ==================== 审批记录 ====================

  async listRecords(docType?: string, docId?: string): Promise<ApprovalRecord[]> {
    const where: Record<string, unknown> = {}
    if (docType) where.docType = docType
    if (docId) where.docId = docId
    return this.recordRepo.find({ where, order: { createdAt: 'DESC' }, take: 500 })
  }

  // ==================== 审批推进 ====================

  /**
   * 审核前调用：懒初始化审批链快照并推进当前步骤。
   * - 无匹配规则：写 no_rule 记录，不阻断原流程（pending=false）
   * - 未到末级步骤：写记录并返回 pending=true，调用方保存快照字段并保持单据 draft
   * - 末级步骤：写记录并返回 pending=false，调用方继续走原有审核逻辑
   */
  async approve(
    docType: string,
    doc: ApprovalDocInfo,
    entity: ApprovalEntityShape,
    operator: Operator,
  ): Promise<ApprovalDecision> {
    const companyId = requireCompanyId()
    let steps = this.parseSteps(entity.approvalSteps)
    const initialized = !steps
    if (!steps) {
      const rules = await this.matchRules(docType, doc.amount, doc.departmentId ?? null, doc.projectId ?? null)
      if (!rules.length) {
        await this.writeRecord(docType, doc, null, 0, operator, 'no_rule', '未匹配审批规则，按原流程通过')
        return { pending: false, approvalSteps: null, approvalStep: 0 }
      }
      steps = rules.map((r) => this.stepOf(r))
    }
    const currentIndex = initialized ? 0 : Number(entity.approvalStep ?? 0)
    if (currentIndex < 0 || currentIndex >= steps.length) {
      throw new BadRequestException('该单据的审批流程已完成，无需重复审批')
    }
    const step = steps[currentIndex]
    if (step.status !== 'pending') {
      throw new BadRequestException('当前审批步骤状态异常，无法审批')
    }
    await this.assertApprover(step, operator)
    const selfCheck = await this.checkSelfApproval(doc, operator, companyId)
    step.status = 'approved'
    step.actedBy = operator.id
    step.actedByName = operator.nickname
    step.actedAt = new Date().toISOString()
    step.comment = null
    const nextIndex = currentIndex + 1
    await this.writeRecord(
      docType,
      doc,
      step.ruleId,
      step.stepNo,
      operator,
      selfCheck ? 'self_recorded' : 'approved',
      `第 ${currentIndex + 1}/${steps.length} 步审批通过`,
    )
    return {
      pending: nextIndex < steps.length,
      approvalSteps: JSON.stringify(steps),
      approvalStep: nextIndex,
    }
  }

  /**
   * 驳回前调用：同步标记当前步骤 rejected 并写审批记录；
   * 已发起单据（已有快照）沿用快照步骤，未发起单据按当前规则命中结果确定当前步骤；无规则写 no_rule。
   */
  async reject(
    docType: string,
    doc: ApprovalDocInfo,
    entity: ApprovalEntityShape,
    operator: Operator,
    reason: string | null | undefined,
  ): Promise<{ approvalSteps: string | null; approvalStep: number }> {
    const comment = reason?.trim() ? reason.trim() : null
    let steps = this.parseSteps(entity.approvalSteps)
    let currentIndex = Number(entity.approvalStep ?? 0)
    if (!steps) {
      const rules = await this.matchRules(docType, doc.amount, doc.departmentId ?? null, doc.projectId ?? null)
      if (!rules.length) {
        await this.writeRecord(
          docType,
          doc,
          null,
          0,
          operator,
          'no_rule',
          comment ? `无匹配审批规则，直接驳回：${comment}` : '无匹配审批规则，直接驳回',
        )
        return { approvalSteps: null, approvalStep: 0 }
      }
      steps = rules.map((r) => this.stepOf(r))
      currentIndex = 0
    }
    if (currentIndex < 0 || currentIndex >= steps.length) {
      throw new BadRequestException('该单据的审批流程已完成，无法驳回')
    }
    const step = steps[currentIndex]
    step.status = 'rejected'
    step.actedBy = operator.id
    step.actedByName = operator.nickname
    step.actedAt = new Date().toISOString()
    step.comment = comment
    await this.writeRecord(docType, doc, step.ruleId, step.stepNo, operator, 'rejected', comment)
    return { approvalSteps: JSON.stringify(steps), approvalStep: currentIndex }
  }

  // ==================== 内部 ====================

  private async findRule(id: string): Promise<ApprovalRule> {
    const rule = await this.ruleRepo.findOne({ where: { id } })
    if (!rule) throw new NotFoundException('审批规则不存在')
    return rule
  }

  private normalizeRule(dto: SaveApprovalRuleDto) {
    if (!(APPROVAL_DOC_TYPES as readonly string[]).includes(dto.docType)) {
      throw new BadRequestException('docType 仅支持 expense_claim / loan')
    }
    const minCents = toCents(dto.minAmount)
    const maxCents = toCents(dto.maxAmount)
    if (minCents < 0 || maxCents < 0) throw new BadRequestException('金额区间不能为负数')
    if (minCents > maxCents) throw new BadRequestException('最小金额不能大于最大金额')
    const approverId = dto.approverId?.trim() || null
    const approverRoleCode = dto.approverRoleCode?.trim() || null
    if ((approverId && approverRoleCode) || (!approverId && !approverRoleCode)) {
      throw new BadRequestException('审批人 approverId 与审批角色 approverRoleCode 必须且只能填写一个')
    }
    if (!Number.isInteger(dto.stepNo) || dto.stepNo < 1) {
      throw new BadRequestException('步骤序号 stepNo 必须为正整数')
    }
    return {
      docType: dto.docType,
      minAmount: round2(dto.minAmount),
      maxAmount: round2(dto.maxAmount),
      departmentId: dto.departmentId?.trim() || null,
      projectId: dto.projectId?.trim() || null,
      approverId,
      approverRoleCode,
      stepNo: dto.stepNo,
      enabled: dto.enabled ?? true,
      sort: dto.sort ?? 0,
      remark: dto.remark?.trim() || null,
    }
  }

  /**
   * 规则匹配：启用、单据类型一致、金额命中闭区间、部门/项目为空或与单据相等；
   * 先取维度具体度（部门、项目限制个数）最高的一组，再按 stepNo 升序（同级按 sort、创建时间）形成审批链。
   */
  private async matchRules(
    docType: string,
    amount: number,
    departmentId: string | null,
    projectId: string | null,
  ): Promise<ApprovalRule[]> {
    const rules = await this.ruleRepo.find({ where: { docType, enabled: true } })
    if (!rules.length) return []
    const cents = toCents(amount)
    const matched = rules.filter((r) => {
      if (cents < toCents(Number(r.minAmount)) || cents > toCents(Number(r.maxAmount))) return false
      if (r.departmentId && r.departmentId !== departmentId) return false
      if (r.projectId && r.projectId !== projectId) return false
      return true
    })
    if (!matched.length) return []
    const specificity = (r: ApprovalRule) => (r.departmentId ? 1 : 0) + (r.projectId ? 1 : 0)
    const max = Math.max(...matched.map(specificity))
    return matched
      .filter((r) => specificity(r) === max)
      .sort(
        (a, b) =>
          a.stepNo - b.stepNo ||
          (a.sort ?? 0) - (b.sort ?? 0) ||
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
      )
  }

  private stepOf(r: ApprovalRule): ApprovalStepSnapshot {
    return {
      stepNo: r.stepNo,
      ruleId: r.id,
      approverId: r.approverId ?? null,
      approverRoleCode: r.approverRoleCode ?? null,
      status: 'pending',
      actedBy: null,
      actedByName: null,
      actedAt: null,
      comment: null,
    }
  }

  private parseSteps(raw: string | null | undefined): ApprovalStepSnapshot[] | null {
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as ApprovalStepSnapshot[]
      return Array.isArray(parsed) && parsed.length > 0 ? parsed : null
    } catch {
      return null
    }
  }

  private async assertApprover(step: ApprovalStepSnapshot, operator: Operator): Promise<void> {
    if (step.approverId) {
      if (operator.id !== step.approverId) {
        throw new BadRequestException('当前步骤审批人不匹配，请由指定审批人处理')
      }
      return
    }
    if (step.approverRoleCode) {
      const user = await this.ruleRepo.manager.getRepository(User).findOne({
        where: { id: operator.id },
        relations: { roles: true },
      })
      const codes = new Set((user?.roles ?? []).map((r) => r.code))
      if (!codes.has(step.approverRoleCode)) {
        throw new BadRequestException(`当前步骤审批人不匹配，审批人缺少指定角色：${step.approverRoleCode}`)
      }
      return
    }
    throw new BadRequestException('审批步骤未指定审批人，请检查审批规则')
  }

  /** 制单人自审校验：非单人账套拒绝，单人账套（allowSelfApproval=1）放行并返回 true（记 self_recorded） */
  private async checkSelfApproval(
    doc: ApprovalDocInfo,
    operator: Operator,
    companyId: string,
  ): Promise<boolean> {
    if (!doc.createdBy || operator.id !== doc.createdBy) return false
    const company = await this.ruleRepo.manager.getRepository(Company).findOne({ where: { id: companyId } })
    const allowSelf = Number(company?.allowSelfApproval) === 1
    if (!allowSelf) {
      throw new BadRequestException('审批人不能是单据创建人，请由他人审批；单人账套可开启允许制单人自审')
    }
    return true
  }

  private async writeRecord(
    docType: string,
    doc: ApprovalDocInfo,
    ruleId: string | null,
    stepNo: number,
    operator: Operator,
    action: 'approved' | 'rejected' | 'self_recorded' | 'no_rule',
    comment: string | null,
  ): Promise<void> {
    const record = this.recordRepo.create({
      docType,
      docId: doc.id,
      ruleId,
      stepNo,
      approverId: operator.id,
      approverName: operator.nickname,
      action,
      comment,
      amount: round2(doc.amount),
    })
    await this.recordRepo.save(record)
  }
}