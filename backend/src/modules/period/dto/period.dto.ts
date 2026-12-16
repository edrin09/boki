import { Type } from 'class-transformer'
import { IsInt, IsOptional, IsString, MaxLength, MinLength } from 'class-validator'

export class ClosePeriodDto {
  @Type(() => Number)
  @IsInt({ message: '会计期间不合法' })
  period: number

  @IsOptional()
  @IsString()
  @MaxLength(200)
  remark?: string
}

export class ReopenPeriodDto {
  @Type(() => Number)
  @IsInt({ message: '会计期间不合法' })
  period: number

  @IsString({ message: '反结账必须填写原因' })
  @MinLength(2, { message: '反结账原因至少 2 个字' })
  @MaxLength(200)
  reason: string
}
