import { Type } from 'class-transformer'
import { IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, MaxLength, Min, ValidateIf } from 'class-validator'

export class ReportNoteQueryDto {
  @IsString()
  @IsIn(['balance-sheet', 'profit-loss', 'cash-flow'], { message: '报表编码不合法' })
  reportCode: string

  @Type(() => Number)
  @IsInt({ message: '期间不合法' })
  @Min(190001)
  period: number
}

export class CreateReportNoteDto extends ReportNoteQueryDto {
  @IsString()
  @MaxLength(40)
  @Matches(/^[A-Za-z0-9_-]+$/, { message: '附注编码不合法' })
  noteCode!: string

  @IsString()
  @MaxLength(200)
  title!: string

  @IsOptional()
  @IsString()
  content?: string

  @IsOptional()
  @ValidateIf((o) => o.refItemCode !== null && o.refItemCode !== undefined && o.refItemCode !== '')
  @IsString()
  @MaxLength(60)
  refItemCode?: string | null

  @IsOptional()
  @ValidateIf((o) => o.refAmount !== null && o.refAmount !== undefined)
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: '引用金额不合法' })
  refAmount?: number | null

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sort?: number
}

export class UpdateReportNoteDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string

  @IsOptional()
  @IsString()
  content?: string

  @IsOptional()
  @ValidateIf((o) => o.refItemCode !== null && o.refItemCode !== undefined && o.refItemCode !== '')
  @IsString()
  @MaxLength(60)
  refItemCode?: string | null

  @IsOptional()
  @ValidateIf((o) => o.refAmount !== null && o.refAmount !== undefined)
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: '引用金额不合法' })
  refAmount?: number | null

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sort?: number
}
