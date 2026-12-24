import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'

/**
 * 凭证号段表（VO-12）。
 * 每个 (companyId, period, word) 一行；nextNo = 下一个将要分配出去的凭证号，只增不退。
 * 删除/作废/反审核不回收号；并发建单在同一事务内自增行保证不重号。
 */
@Entity('fin_voucher_seq')
@Index('uk_voucher_seq', ['companyId', 'period', 'word'], { unique: true })
export class VoucherSeq extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 64, comment: '账套ID' })
  companyId: string

  @Column({ type: 'int', comment: '会计期间 YYYYMM' })
  period: number

  @Column({ type: 'varchar', length: 10, default: '记', comment: '凭证字' })
  word: string

  @Column({ name: 'next_no', type: 'int', comment: '下一个将分配的凭证号' })
  nextNo: number
}
