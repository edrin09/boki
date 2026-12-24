import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'

/** 凭证实际附件（VO-07）：文件落在 uploads 根目录下，storage_path 为相对路径 */
@Entity('fin_voucher_attachment')
@Index('idx_voucher_attachment_voucher', ['companyId', 'voucherId'])
export class VoucherAttachment extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'voucher_id', type: 'varchar', length: 36 })
  voucherId: string

  @Column({ name: 'file_name', length: 255 })
  fileName: string

  @Column({ name: 'mime_type', length: 100, default: 'application/octet-stream' })
  mimeType: string

  @Column({ name: 'file_hash', length: 64, comment: '文件 sha256' })
  fileHash: string

  @Column({ name: 'file_size', type: 'int', default: 0 })
  fileSize: number

  @Column({ name: 'storage_path', length: 500, comment: '相对 uploads 根目录的存储路径' })
  storagePath: string

  @Column({ name: 'uploaded_by', type: 'varchar', length: 36, nullable: true })
  uploadedBy: string | null

  @Column({ name: 'uploaded_at', type: 'datetime', nullable: true })
  uploadedAt: Date | null
}
