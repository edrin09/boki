import { Type } from 'class-transformer'
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator'

export class TaxReturnQueryDto {
  @IsString()
  @IsNotEmpty({ message: '请选择申报期间（YYYYMM）' })
  period: string
}

export class AccrueSurchargeDto {
  @IsString()
  @IsNotEmpty({ message: '请选择申报期间（YYYYMM）' })
  period: string
}

export class UpdateTaxConfigDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsIn([1, 5, 7], { message: '城市维护建设税税率仅支持 7%、5%、1%' })
  urbanMaintenanceRate?: number

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  educationSurchargeRate?: number

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  localEducationSurchargeRate?: number

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(28)
  declareDeadlineDay?: number

  /** 公司默认增值税税率（%），写入 sys_company.vat_rate */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  vatRate?: number

  /** 申报周期：month 按月 / quarter 按季 */
  @IsOptional()
  @IsIn(['month', 'quarter'], { message: '申报周期仅支持 month（按月）或 quarter（按季）' })
  taxDeclareCycle?: string
}

export class TaxPaymentItemDto {
  @IsString()
  @IsNotEmpty({ message: '请选择应缴税费科目' })
  accountCode: string

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: '金额最多两位小数' })
  @Min(0.01, { message: '金额必须大于 0' })
  amount: number

  @IsOptional()
  @IsString()
  summary?: string
}

export class GenerateTaxPaymentDto {
  @IsString()
  @IsNotEmpty({ message: '请选择税款所属期间（YYYYMM）' })
  period: string

  @IsOptional()
  @IsString()
  bankAccountId?: string

  @IsOptional()
  @IsString()
  paymentDate?: string

  @IsOptional()
  @IsBoolean()
  includeVat?: boolean

  @IsOptional()
  @IsBoolean()
  includeSurcharge?: boolean

  /** 完税凭证列明的税种金额；传入时按此生成借贷方，不再按底稿推导 */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TaxPaymentItemDto)
  items?: TaxPaymentItemDto[]

  @IsOptional()
  @IsString()
  remark?: string
}
