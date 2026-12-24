import { Module } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'
import { ApprovalRecord, ApprovalRule } from '../../entities/approval.entity'
import { companyRepoProviders } from '../../common/company/company-repo.decorator'
import { ApprovalService } from './approval.service'
import { ApprovalController } from './approval.controller'

/**
 * 审批矩阵内核模块（IC-09 / GAP-12）：
 * 提供规则 CRUD、审批记录查询与审批链推进服务，报销单/借款单插件按 @core 路径注入 ApprovalService。
 */
@Module({
  imports: [TypeOrmModule.forFeature([ApprovalRule, ApprovalRecord])],
  controllers: [ApprovalController],
  providers: [ApprovalService, ...companyRepoProviders(ApprovalRule, ApprovalRecord)],
  exports: [ApprovalService],
})
export class ApprovalModule {}