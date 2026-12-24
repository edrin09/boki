import { Global, Module } from '@nestjs/common'
import { DataScopeService } from './data-scope.service'

/** IC-10：全局数据范围模块，内核与插件均可注入 DataScopeService */
@Global()
@Module({
  providers: [DataScopeService],
  exports: [DataScopeService],
})
export class DataScopeModule {}
