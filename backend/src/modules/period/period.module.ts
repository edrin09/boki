import { Module, forwardRef } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'
import { Period } from '../../entities/period.entity'
import { Voucher } from '../../entities/voucher.entity'
import { InitialBalanceModule } from '../initial-balance/initial-balance.module'
import { PeriodController } from './period.controller'
import { PeriodService } from './period.service'

@Module({
  imports: [
    TypeOrmModule.forFeature([Period, Voucher]),
    // IB-02：结账时锁定期初余额。PeriodService → InitialBalanceService 单向依赖，
    // InitialBalanceService 不反向依赖 PeriodService，用 forwardRef 兜住模块加载顺序。
    forwardRef(() => InitialBalanceModule),
  ],
  controllers: [PeriodController],
  providers: [PeriodService],
  exports: [PeriodService],
})
export class PeriodModule {}
