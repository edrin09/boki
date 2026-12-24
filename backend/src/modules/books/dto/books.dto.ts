import { Transform, Type } from 'class-transformer'
import { IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString } from 'class-validator'
import { ToArray } from '../../../common/decorators/to-array.decorator'

/** 账簿通用查询 DTO */
export class BooksQueryDto {
  /** 起始期间 YYYYMM */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: '起始期间不合法' })
  startPeriod?: number

  /** 结束期间 YYYYMM */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: '结束期间不合法' })
  endPeriod?: number

  /** 会计年度（期初余额所属年度） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  fiscalYear?: number

  /** 指定科目（含下级汇总），支持逗号分隔 */
  @IsOptional()
  @ToArray()
  @IsArray()
  accountIds?: string[]

  /** 科目编码，支持逗号分隔 */
  @IsOptional()
  @ToArray()
  @IsArray()
  accountCodes?: string[]

  /** 是否包含未审核凭证 */
  @IsOptional()
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  includeUnapproved?: boolean
}

/** 总账 / 明细账查询 DTO */
export class LedgerQueryDto extends BooksQueryDto {
  /** 往来单位过滤 */
  @IsOptional()
  @ToArray()
  @IsArray()
  partnerIds?: string[]

  /** 部门过滤 */
  @IsOptional()
  @ToArray()
  @IsArray()
  departmentIds?: string[]

  /** 项目过滤 */
  @IsOptional()
  @ToArray()
  @IsArray()
  projectIds?: string[]

  /** 员工过滤 */
  @IsOptional()
  @ToArray()
  @IsArray()
  employeeIds?: string[]

  /** 通用维度过滤：可重复/逗号分隔，每项格式 code:valueId（任意已注册维度） */
  @IsOptional()
  @ToArray()
  @IsArray()
  @IsString({ each: true })
  aux?: string[]
}

/** GAP-18 科目汇总表 / 凭证汇总表查询 DTO */
export class SummaryQueryDto {
  /** 起始期间 YYYYMM */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: '起始期间不合法' })
  startPeriod?: number

  /** 结束期间 YYYYMM */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: '结束期间不合法' })
  endPeriod?: number

  /** 是否包含未审核凭证 */
  @IsOptional()
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  includeUnapproved?: boolean

  /** 会计年度（期初余额所属年度，辅助核算余额表使用） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  fiscalYear?: number
}

/** GAP-17 辅助核算余额表查询 DTO */
export class AuxBalanceQueryDto extends SummaryQueryDto {
  /** 辅助核算维度 */
  @IsString({ message: '辅助核算维度不合法' })
  dimension: string

  /** 指定科目（含下级汇总），支持逗号分隔 */
  @IsOptional()
  @ToArray()
  @IsArray()
  @IsString({ each: true })
  accountIds?: string[]

  /** 按维度值筛选（支持逗号分隔） */
  @IsOptional()
  @ToArray()
  @IsArray()
  @IsString({ each: true })
  auxIds?: string[]
}
