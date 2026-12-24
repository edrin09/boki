import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'

/** 辅助核算维度注册表（全局定义，code 全局唯一） */
@Entity('fin_aux_dimension')
@Index('uk_aux_dimension_code', ['code'], { unique: true })
export class AuxDimension extends BaseEntity {
  @Column({ length: 50, comment: '维度编码（全局唯一）' })
  code: string

  @Column({ length: 100, comment: '维度名称' })
  name: string

  @Column({ name: 'entity_type', length: 50, comment: '档案实体类型（用于选项 provider 匹配）' })
  entityType: string

  @Column({ type: 'boolean', default: true, comment: '是否启用' })
  enabled: boolean

  @Column({ type: 'int', default: 0, comment: '排序' })
  sort: number

  @Column({ length: 30, default: 'core', comment: '来源：core / plugin:<id>' })
  source: string
}
