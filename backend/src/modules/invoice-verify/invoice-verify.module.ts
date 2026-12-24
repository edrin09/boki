import { Module } from '@nestjs/common'
import { InvoiceVerifyService } from './invoice-verify.service'

@Module({
  providers: [InvoiceVerifyService],
  exports: [InvoiceVerifyService],
})
export class InvoiceVerifyModule {}
