import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AdminService } from './admin.service';
import { AnalyticsDto, CreateAdminDto, ListByStatusDto, ListUsersDto, ReviewReportDto, ReviewVerificationDto, SuspendUserDto, UpdateRoleDto } from './dto/admin.dto';
import { CategoriesService, CategoryDto, UpdateCategoryDto } from '../categories/categories.service';
import { DisputesService } from '../bookings/disputes.service';
import { ResolveDisputeDto } from '../bookings/dto/booking.dto';
import { PaymentsService } from '../payments/payments.service';
import { AuditService } from '../audit/audit.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { AdminTiers, Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthUser } from '../auth/auth.types';

/** Tier cheat-sheet: finance = money, moderator/support_agent = people & content, super_admin = everything. */
@ApiTags('Admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly categories: CategoriesService,
    private readonly disputes: DisputesService,
    private readonly payments: PaymentsService,
    private readonly audit: AuditService,
  ) {}

  @Get('overview') overview() { return this.admin.overview(); }
  @Get('analytics') analytics(@Query() q: AnalyticsDto) { return this.admin.analytics(q); }

  // ── users ──
  @Get('users') users(@Query() q: ListUsersDto) { return this.admin.listUsers(q); }
  @Get('users/:id') user(@Param('id', ParseUUIDPipe) id: string) { return this.admin.getUser(id); }

  @Patch('users/:id/status')
  @AdminTiers('moderator', 'support_agent')
  @ApiOperation({ summary: 'Suspend / unsuspend an account (blocks login immediately)' })
  suspend(@CurrentUser() admin: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SuspendUserDto) {
    return this.admin.setSuspended(admin, id, dto.suspended, dto.reason);
  }

  @Patch('users/:id/role')
  @AdminTiers() // super_admin only
  setRole(@CurrentUser() admin: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateRoleDto) {
    return this.admin.setRole(admin, id, dto.role, dto.tier);
  }

  @Post('admins')
  @AdminTiers() // super_admin only
  createAdmin(@CurrentUser() admin: AuthUser, @Body() dto: CreateAdminDto) {
    return this.admin.createAdmin(admin, dto);
  }

  // ── verification queue ──
  @Get('verifications') verifications(@Query() q: ListByStatusDto) { return this.admin.listVerifications(q); }

  @Get('verifications/:userId/document')
  @AdminTiers('moderator', 'support_agent')
  @ApiOperation({ summary: 'View the uploaded KYC document' })
  async document(@CurrentUser() admin: AuthUser, @Param('userId', ParseUUIDPipe) userId: string, @Res() res: Response) {
    const doc = await this.admin.getVerificationDocument(userId);
    await this.audit.record(admin.userId, 'verification.view_document', 'worker', userId);
    res.set({ 'Content-Type': doc.mimeType, 'Content-Length': String(doc.sizeBytes), 'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'", 'Cross-Origin-Resource-Policy': 'cross-origin' });
    res.end(doc.data);
  }

  @Patch('verifications/:userId')
  @AdminTiers('moderator', 'support_agent')
  review(@CurrentUser() admin: AuthUser, @Param('userId', ParseUUIDPipe) userId: string, @Body() dto: ReviewVerificationDto) {
    return this.admin.reviewVerification(admin, userId, dto);
  }

  // ── categories ──
  @Get('categories') listCategories() { return this.categories.listAll(); }

  @Post('categories')
  @AdminTiers('moderator')
  async createCategory(@CurrentUser() admin: AuthUser, @Body() dto: CategoryDto) {
    const c = await this.categories.create(dto);
    await this.audit.record(admin.userId, 'category.create', 'category', c.id, { ...dto });
    return c;
  }

  @Patch('categories/:id')
  @AdminTiers('moderator')
  async updateCategory(@CurrentUser() admin: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCategoryDto) {
    const c = await this.categories.update(id, dto);
    await this.audit.record(admin.userId, 'category.update', 'category', id, { ...dto });
    return c;
  }

  @Delete('categories/:id')
  @AdminTiers('moderator')
  async deleteCategory(@CurrentUser() admin: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const r = await this.categories.remove(id);
    await this.audit.record(admin.userId, 'category.delete', 'category', id, { deactivated: r.deactivated });
    return r;
  }

  // ── disputes (finance/super_admin resolve; any admin may read) ──
  @Get('disputes') listDisputes(@Query() q: ListByStatusDto) { return this.disputes.list(q.status); }

  @Patch('disputes/:id/resolve')
  @AdminTiers('finance')
  @ApiOperation({ summary: 'Rule on a dispute: release to worker or refund buyer' })
  resolveDispute(@CurrentUser() admin: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ResolveDisputeDto) {
    return this.disputes.resolve(id, admin, dto);
  }

  // ── money ──
  @Get('transactions')
  @AdminTiers('finance')
  transactions(@Query() q: ListByStatusDto) { return this.admin.listTransactions(q); }

  @Post('transactions/:id/retry')
  @AdminTiers('finance')
  @ApiOperation({ summary: 'Retry a failed payout or refund' })
  async retry(@CurrentUser() admin: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const tx = await this.payments.retryTransaction(id);
    await this.audit.record(admin.userId, 'transaction.retry', 'transaction', id, { type: tx.type });
    return tx;
  }

  // ── trust & safety ──
  @Get('reports') reports(@Query() q: ListByStatusDto) { return this.admin.listReports(q); }

  @Patch('reports/:id')
  @AdminTiers('moderator', 'support_agent')
  reviewReport(@CurrentUser() admin: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReviewReportDto) {
    return this.admin.reviewReport(admin, id, dto.status);
  }

  @Get('audit-log')
  @AdminTiers() // super_admin only
  auditLog(@Query() q: ListByStatusDto) { return this.admin.auditLog(q); }
}
