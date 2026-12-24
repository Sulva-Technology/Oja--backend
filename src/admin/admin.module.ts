import {
  Body, Controller, Delete, Get, HttpCode, Module, Param, ParseEnumPipe, ParseUUIDPipe, Patch, Post, Query, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AccessGuard, AuthUser, CurrentUser, JwtAuthGuard, Roles, Tiers } from '../auth/guards';
import { BookingsModule } from '../bookings/bookings.module';
import {
  CategoryDto, InviteAdminDto, MessageDto, ReportDecisionDto, ResolveDisputeDto, TierDto, TransactionsQuery, UsersQuery,
  UserStatusDto, VerificationDecisionDto,
} from './admin.dto';
import { AdminService } from './admin.service';

enum TransferKind {
  refund = 'refund',
  payout = 'payout',
}

@ApiTags('Admin portal')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AccessGuard)
@Roles('admin')
@Controller('admin')
export class AdminController {
  constructor(private admin: AdminService) {}

  @Get('overview')
  overview() {
    return this.admin.overview();
  }

  @Get('analytics')
  analytics() {
    return this.admin.analytics();
  }

  @Tiers('support_agent', 'moderator', 'finance') @Get('users')
  users(@Query() query: UsersQuery) {
    return this.admin.users(query);
  }

  @Tiers('support_agent', 'moderator') @Post('users/:id/status') @HttpCode(200)
  setUserStatus(@CurrentUser() me: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UserStatusDto) {
    return this.admin.setUserStatus(me, id, dto);
  }

  @Tiers('support_agent', 'moderator') @Get('verifications')
  verifications() {
    return this.admin.verifications();
  }

  @Tiers('support_agent', 'moderator') @Post('verifications/:workerId') @HttpCode(200)
  decideVerification(
    @CurrentUser() me: AuthUser, @Param('workerId', ParseUUIDPipe) id: string, @Body() dto: VerificationDecisionDto,
  ) {
    return this.admin.decideVerification(me, id, dto);
  }

  @Tiers('finance', 'support_agent') @Get('transactions')
  transactions(@Query() query: TransactionsQuery) {
    return this.admin.transactions(query);
  }

  @Tiers('finance') @Post('transfers/:kind/:id/retry') @HttpCode(200)
  retry(
    @CurrentUser() me: AuthUser,
    @Param('kind', new ParseEnumPipe(TransferKind)) kind: TransferKind,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.admin.retry(me, kind, id);
  }

  @Tiers('finance', 'support_agent') @Get('disputes')
  disputes() {
    return this.admin.disputes();
  }

  @Tiers('finance', 'support_agent') @Post('disputes/:id/messages') @HttpCode(200)
  disputeMessage(@CurrentUser() me: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MessageDto) {
    return this.admin.disputeMessage(me, id, dto.content);
  }

  @Tiers('finance') @Post('disputes/:id/resolve') @HttpCode(200)
  resolveDispute(@CurrentUser() me: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ResolveDisputeDto) {
    return this.admin.resolveDispute(me, id, dto);
  }

  @Tiers('moderator', 'support_agent') @Get('reports')
  reports() {
    return this.admin.reports();
  }

  @Tiers('moderator', 'support_agent') @Post('reports/:id') @HttpCode(200)
  decideReport(@CurrentUser() me: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReportDecisionDto) {
    return this.admin.decideReport(me, id, dto);
  }

  @Tiers('support_agent') @Get('support')
  tickets() {
    return this.admin.tickets();
  }

  @Tiers('support_agent') @Post('support/:id/answer') @HttpCode(200)
  answerTicket(@CurrentUser() me: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MessageDto) {
    return this.admin.answerTicket(me, id, dto.content);
  }

  @Get('categories')
  categories() {
    return this.admin.categories();
  }

  @Tiers('super_admin') @Post('categories')
  createCategory(@CurrentUser() me: AuthUser, @Body() dto: CategoryDto) {
    return this.admin.saveCategory(me, dto);
  }

  @Tiers('super_admin') @Patch('categories/:id')
  updateCategory(@CurrentUser() me: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CategoryDto) {
    return this.admin.saveCategory(me, dto, id);
  }

  @Tiers('super_admin') @Delete('categories/:id')
  removeCategory(@CurrentUser() me: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.admin.removeCategory(me, id);
  }

  @Tiers('super_admin') @Get('audit')
  audit() {
    return this.admin.audit();
  }

  @Tiers('super_admin') @Get('team')
  team() {
    return this.admin.team();
  }

  @Tiers('super_admin') @Post('team')
  invite(@CurrentUser() me: AuthUser, @Body() dto: InviteAdminDto) {
    return this.admin.invite(me, dto);
  }

  @Tiers('super_admin') @Patch('team/:id')
  setTier(@CurrentUser() me: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TierDto) {
    return this.admin.setTier(me, id, dto);
  }

  @Tiers('super_admin') @Delete('team/:id')
  removeAdmin(@CurrentUser() me: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.admin.removeAdmin(me, id);
  }
}

@Module({ imports: [BookingsModule], controllers: [AdminController], providers: [AdminService] })
export class AdminModule {}
