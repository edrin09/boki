import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'

/**
 * 项目（辅助核算维度）
 */
@Entity('fin_project')
@Index('uk_project_code', ['companyId', 'code'], { unique: true })
export class Project extends BaseEntity {
  @Index('idx_project_company')
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ length: 30, comment: '编码' })
  code: string

  @Column({ length: 100, comment: '名称' })
  name: string

  /** 客户（往来单位） */
  @Column({ name: 'partner_id', type: 'varchar', length: 36, nullable: true, comment: '客户往来单位ID' })
  partnerId: string | null

  @Column({ length: 200, nullable: true })
  remark: string | null

  /** 1 进行中 / 0 已结束（停用归档） */
  @Column({ type: 'int', default: 1, comment: '1 进行中 / 0 已结束' })
  status: number

  /** 1 收款满额自动结束（回落自动恢复） / 0 手动结束或非自动结束（永不自动恢复） */
  @Column({ name: 'auto_ended', type: 'int', default: 0, comment: '1 自动结束可自动恢复 / 0 手动结束不自动恢复' })
  autoEnded: number
}
