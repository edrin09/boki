import { Module } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'
import { Period } from '../../entities/period.entity'
import { Voucher } from '../../entities/voucher.entity'
import { PeriodController } from './period.controller'
import { PeriodService } from './period.service'

@Module({
  imports: [TypeOrmModule.forFeature([Period, Voucher])],
  controllers: [PeriodController],
  providers: [PeriodService],
  exports: [PeriodService],
})
export class PeriodModule {}
