import { Type } from 'class-transformer'
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator'

/** 新增/编辑审批规则（新增与编辑共用同一套字段校验） */
export class SaveApprovalRuleDto {
  @IsIn(['expense_claim', 'loan'], { message: 'docType 仅支持 expense_claim / loan' })
  docType: string

  @Type(() => Number)
  @IsNumber({}, { message: 'minAmount 必须为数字' })
  @Min(0, { message: 'minAmount 不能小于 0' })
  minAmount: number

  @Type(() => Number)
  @IsNumber({}, { message: 'maxAmount 必须为数字' })
  @Min(0, { message: 'maxAmount 不能小于 0' })
  maxAmount: number

  @IsOptional()
  @IsString()
  @MaxLength(64)
  departmentId?: string | null

  @IsOptional()
  @IsString()
  @MaxLength(64)
  projectId?: string | null

  @IsOptional()
  @IsString()
  @MaxLength(64)
  approverId?: string | null

  @IsOptional()
  @IsString()
  @MaxLength(50)
  approverRoleCode?: string | null

  @Type(() => Number)
  @IsInt({ message: 'stepNo 必须为整数' })
  @Min(1, { message: 'stepNo 不能小于 1' })
  stepNo: number

  @IsOptional()
  @IsBoolean({ message: 'enabled 必须为布尔值' })
  enabled?: boolean

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'sort 必须为整数' })
  sort?: number

  @IsOptional()
  @IsString()
  @MaxLength(200)
  remark?: string | null
}