import { Global, Module } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'
import { AuxDimension } from '../../entities/aux-dimension.entity'
import { VoucherEntryAux, InitialBalanceAux } from '../../entities/aux-value.entity'
import { AuxDimensionRegistry } from './aux-dimension.registry'
import { AuxValueService } from './aux-value.service'
import { AuxController } from './auxiliary.controller'

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([AuxDimension, VoucherEntryAux, InitialBalanceAux])],
  controllers: [AuxController],
  providers: [AuxDimensionRegistry, AuxValueService],
  exports: [AuxDimensionRegistry, AuxValueService],
})
export class AuxModule {}
