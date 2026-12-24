import { Module } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'
import { InputVatLedger } from '../../entities/input-vat-ledger.entity'
import { Receipt } from '../../entities/receipt.entity'
import { Voucher } from '../../entities/voucher.entity'
import { VoucherEntry } from '../../entities/voucher-entry.entity'
import { companyRepoProviders } from '../../common/company/company-repo.decorator'
import { InputVatLedgerService } from './input-vat-ledger.service'

@Module({
  imports: [TypeOrmModule.forFeature([InputVatLedger, Receipt, Voucher, VoucherEntry])],
  providers: [InputVatLedgerService, ...companyRepoProviders(InputVatLedger, Receipt, Voucher, VoucherEntry)],
  exports: [InputVatLedgerService],
})
export class InputVatModule {}
