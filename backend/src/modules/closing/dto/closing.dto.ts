import { IsInt, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator'
import { Type } from 'class-transformer'

/** 期末结转查询参数 */
export class ClosingQueryDto {
  /** 会计期间 YYYYMM，缺省为当前期间 */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: '会计期间不合法' })
  period?: number
}

/** 执行结转参数 */
export class ClosingExecuteDto {
  @Type(() => Number)
  @IsInt({ message: '会计期间不合法' })
  period: number

  /** 结转凭证日期，缺省为期间最后一天 */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: '凭证日期格式应为 YYYY-MM-DD' })
  voucherDate?: string

  /** 备注（可选，追加到凭证说明） */
  @IsOptional()
  @IsString()
  remark?: string

  /**
   * 预览指纹（CL-09）：preview 返回的 fingerprint 原样回传。
   * 传了就必须与当前数据重算的指纹一致，否则拒绝执行；不传则跳过校验（兼容旧调用）。
   */
  @IsOptional()
  @IsString()
  fingerprint?: string
}

/**
 * 反结账（取消期末结转）参数。
 * 反结账会删掉已审核的结转凭证、把损益余额退回损益类科目，
 * 属于对已封账期间的破坏性操作，必须留下原因（CL-11）。
 */
export class ClosingRollbackDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: '会计期间不合法' })
  period?: number

  @IsString({ message: '反结账必须填写原因' })
  @MinLength(2, { message: '反结账原因至少 2 个字' })
  @MaxLength(200, { message: '反结账原因最多 200 个字' })
  reason: string
}
