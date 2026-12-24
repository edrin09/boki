import { Column, Entity, Index, ManyToMany, JoinTable } from 'typeorm'
import { BaseEntity } from './base.entity'
import { Permission } from './permission.entity'
import { User } from './user.entity'
import { DataScopeMode } from '../common/enums'

/**
 * 角色
 */
@Entity('sys_role')
export class Role extends BaseEntity {
  @Index('uk_role_code', { unique: true })
  @Column({ length: 50, comment: '角色标识，如 admin' })
  code: string

  @Column({ length: 50, comment: '角色名称' })
  name: string

  @Column({ length: 200, nullable: true, comment: '描述' })
  description: string | null

  @Column({ name: 'is_system', type: 'boolean', default: false, comment: '是否系统内置（内置不可删除）' })
  isSystem: boolean

  @Column({ name: 'sort', type: 'int', default: 0 })
  sort: number

  /** IC-08：系统角色的权限是否被管理员手工调整过（true 时种子同步只补新增权限码，不再自动补回被撤销的权限） */
  @Column({ name: 'permission_customized', type: 'boolean', default: false, comment: '权限是否为自定义调整' })
  permissionCustomized: boolean

  /** IC-10：角色数据范围（all 全部 / department 部门；project/self 预留，本批不开放） */
  @Column({
    name: 'data_scope',
    type: 'varchar',
    length: 20,
    default: DataScopeMode.ALL,
    comment: '数据范围：all/department/project/self',
  })
  dataScope: DataScopeMode

  @ManyToMany(() => Permission, { cascade: false })
  @JoinTable({
    name: 'sys_role_permission',
    joinColumn: { name: 'role_id', referencedColumnName: 'id' },
    inverseJoinColumn: { name: 'permission_id', referencedColumnName: 'id' },
  })
  permissions: Permission[]

  /** 拥有该角色的用户（反向关系） */
  @ManyToMany(() => User, (user) => user.roles)
  users: User[]
}
