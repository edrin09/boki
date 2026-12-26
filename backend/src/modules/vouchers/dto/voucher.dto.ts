import { Type } from 'class-transformer'
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  IsUUID,
  ValidateNested,
} from 'class-validator'

/** 凭证分录 DTO */
export class VoucherEntryDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  summary?: string

  @IsString()
  @IsNotEmpty({ message: '请选择会计科目' })
  accountId: string

  @IsOptional()
  @IsString()
  partnerId?: string

  @IsOptional()
  @IsString()
  departmentId?: string

  @IsOptional()
  @IsString()
  projectId?: string

  @IsOptional()
  @IsString()
  employeeId?: string

  /** 通用辅助核算结构：维度编码 -> 档案 ID（也支持 [{dimensionCode,valueId}]） */
  @IsOptional()
  aux?: Record<string, string | null> | Array<{ dimensionCode: string; valueId?: string | null }>

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: '借方金额最多两位小数' })
  debit?: number

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: '贷方金额最多两位小数' })
  credit?: number

  /** 价税分离税率（%），如 13 表示 13%；显式传入优先于科目税率与公司默认税率 */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 }, { message: '税率最多四位小数' })
  @Min(0)
  taxRate?: number

  /** 票面税额（元），用于记录及与按税率计算结果比对提示偏差 */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: '税额最多两位小数' })
  taxAmount?: number

  /** 分录金额是否含税，默认 true；false 表示借贷金额已是未税金额，仅落税信息不拆分 */
  @IsOptional()
  taxInclusive?: boolean
}

/** 新增/编辑凭证 DTO */
export class SaveVoucherDto {
  @IsString()
  @IsNotEmpty({ message: '请选择凭证字' })
  @MaxLength(10)
  word: string

  @IsDateString({}, { message: '凭证日期格式不正确' })
  voucherDate: string

  @IsArray({ message: '请至少录入两条分录' })
  @ArrayMinSize(2, { message: '记账凭证至少需要两条分录' })
  @ArrayMaxSize(200, { message: '单张凭证分录过多' })
  @ValidateNested({ each: true })
  @Type(() => VoucherEntryDto)
  entries: VoucherEntryDto[]

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  attachments?: number

  /** 关联合同ID（收款凭证关联合同后计入合同累计收款） */
  @IsOptional()
  @IsString()
  @MaxLength(36)
  contractId?: string

  @IsOptional()
  @IsString()
  @MaxLength(200)
  remark?: string
}

/** 红字冲销 DTO */
export class ReverseVoucherDto {
  @IsOptional()
  @IsDateString({}, { message: '红冲日期格式不正确' })
  reversalDate?: string

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string
}
/** 批量记账 / 批量取消记账 */
export class BatchPostDto {
  @IsArray()
  @ArrayMinSize(1, { message: '请至少选择一张凭证' })
  @ArrayMaxSize(200, { message: '单次最多操作 200 张凭证' })
  @IsUUID('all', { each: true, message: '凭证 ID 不合法' })
  ids: string[]
}

/** 批量审核（复用 BatchPostDto 的 ids 校验规则，上限 200） */
export class BatchApproveDto extends BatchPostDto {}

/** 导出 / 打印凭证选择条件（VO-15）：ids 优先，否则按当前列表筛选条件 */
export class ExportVouchersDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000, { message: '单次最多选择 1000 张凭证' })
  @IsUUID('all', { each: true, message: '凭证 ID 不合法' })
  ids?: string[]

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  period?: number

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  startPeriod?: number

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  endPeriod?: number

  @IsOptional()
  @IsString()
  @MaxLength(10)
  word?: string

  @IsOptional()
  @IsString()
  @MaxLength(20)
  status?: string

  @IsOptional()
  @IsString()
  accountId?: string

  @IsOptional()
  @IsString()
  @MaxLength(100)
  keyword?: string

  /** AU-07：打印模板标识（standard / 凭证明细 / 金额大写等，前端传入） */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  template?: string
}

/** 关联已有票据 */
export class AttachReceiptDto {
  @IsUUID('all', { message: '票据 ID 不合法' })
  receiptId: string

  @IsOptional()
  @IsString()
  @MaxLength(20)
  relationType?: string
}
