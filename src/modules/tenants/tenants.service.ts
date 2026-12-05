import { InviteStatus, Prisma } from '@prisma/client';
import bcrypt from 'bcrypt';
import { createHash, randomBytes } from 'crypto';

import { AppError } from '../../common/errors/app-error';
import { JwtUser, RequestAuditContext } from '../../common/types/auth.types';
import { buildPagination } from '../../common/utils/pagination';
import { env } from '../../config/env';
import { AUDIT_EVENT } from '../../constants/audit-events';
import { buildDefaultTenantRoles } from '../../constants/permissions';
import { prisma } from '../../db/prisma';
import { AuditService } from '../audit/audit.service';
import { EmailService } from '../notifications/email.service';
import { resolveSchoolLocation } from '../schools/school-location.util';
import {
  AssignSchoolAdminInput,
  CreateTenantInput,
  InviteTenantAdminInput,
  ListTenantsQueryInput,
  UpdateTenantInput,
  UpdateTenantStatusInput,
} from './tenants.schemas';

export class TenantsService {
  private readonly auditService = new AuditService();
  private readonly emailService = new EmailService();

  private assertSuperAdminCatalog(actor: JwtUser) {
    if (!(actor.roles ?? []).includes('SUPER_ADMIN')) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'Only super admins can manage the academy catalog tenant'
      );
    }
  }

  private async setExclusiveAcademyCatalog(tx: Prisma.TransactionClient, tenantId: string) {
    await tx.tenant.updateMany({
      where: { isAcademyCatalog: true },
      data: { isAcademyCatalog: false },
    });
    await tx.tenant.update({
      where: { id: tenantId },
      data: { isAcademyCatalog: true },
    });
  }

  async listTenants(input: ListTenantsQueryInput, _actor: JwtUser) {
    const where: Prisma.TenantWhereInput = {
      code: { not: 'platform' },
    };

    if (input.search) {
      where.OR = [
        {
          code: {
            contains: input.search,
            mode: 'insensitive',
          },
        },
        {
          name: {
            contains: input.search,
            mode: 'insensitive',
          },
        },
        {
          school: {
            displayName: {
              contains: input.search,
              mode: 'insensitive',
            },
          },
        },
      ];
    }

    // Hierarchical address filters: Country → Province → District → Sector → Cell → Village (Rev #14)
    const schoolAddress: Prisma.SchoolWhereInput = {};
    if (input.country) schoolAddress.country = { equals: input.country, mode: 'insensitive' };
    if (input.province) schoolAddress.province = { equals: input.province, mode: 'insensitive' };
    if (input.district) schoolAddress.district = { equals: input.district, mode: 'insensitive' };
    if (input.sector) schoolAddress.sector = { equals: input.sector, mode: 'insensitive' };
    if (input.cell) schoolAddress.cell = { equals: input.cell, mode: 'insensitive' };
    if (input.village) schoolAddress.village = { equals: input.village, mode: 'insensitive' };
    if (Object.keys(schoolAddress).length) {
      where.AND = [...(Array.isArray(where.AND) ? where.AND : []), { school: schoolAddress }];
    }

    const skip = (input.page - 1) * input.pageSize;

    const [totalItems, items] = await prisma.$transaction([
      prisma.tenant.count({ where }),
      prisma.tenant.findMany({
        where,
        skip,
        take: input.pageSize,
        include: {
          school: {
            select: {
              id: true,
              displayName: true,
              city: true,
              province: true,
              district: true,
              sector: true,
              cell: true,
              village: true,
              country: true,
              setupCompletedAt: true,
            },
          },
          users: {
            select: { id: true, status: true, deletedAt: true },
          },
        },
        orderBy: {
          createdAt: 'desc',
        },
      }),
    ]);

    return {
      items: items.map(tenant => {
        const users = tenant.users;
        const nonDeleted = users.filter(u => u.deletedAt == null);
        const totalUsers = users.length;
        // `activeUsers` = total attached users, ANY status AND any deletedAt
        // (no filtering). Use `activeAccounts`/`inactiveAccounts`/`deletedUsers`
        // for a breakdown. `totalUsers` is kept as an explicit alias.
        const activeUsers = totalUsers;
        const activeAccounts = nonDeleted.filter(u => u.status === 'ACTIVE').length;
        const inactiveAccounts = nonDeleted.filter(u => u.status !== 'ACTIVE').length;
        const deletedUsers = users.filter(u => u.deletedAt != null).length;
        return {
          id: tenant.id,
          code: tenant.code,
          name: tenant.name,
          domain: tenant.domain,
          isActive: tenant.isActive,
          isAcademyCatalog: tenant.isAcademyCatalog,
          createdAt: tenant.createdAt,
          school: tenant.school,
          /** Total attached users, any status, including soft-deleted. */
          activeUsers,
          /** Same as `activeUsers`; explicit alias. */
          totalUsers,
          /** Non-deleted users with status = ACTIVE. */
          activeAccounts,
          /** Non-deleted users with status != ACTIVE. */
          inactiveAccounts,
          /** Users attached to the school that are soft-deleted. */
          deletedUsers,
        };
      }),
      pagination: buildPagination(input.page, input.pageSize, totalItems),
    };
  }

  /**
   * The schools table only lists school tenants, while the super admin "Users"
   * metric counts platform accounts too. Returning both lets the Schools page
   * reconcile the per-school counts with the platform-wide total.
   */
  async getUserSummary() {
    const [schoolUsers, platformUsers] = await Promise.all([
      prisma.user.count({
        where: { tenant: { code: { not: 'platform' } } },
      }),
      prisma.user.count({
        where: { tenant: { code: 'platform' } },
      }),
    ]);

    return {
      schoolUsers,
      platformUsers,
      totalUsers: schoolUsers + platformUsers,
    };
  }

  async createTenant(input: CreateTenantInput, actor: JwtUser, context: RequestAuditContext) {
    if (input.isAcademyCatalog) {
      this.assertSuperAdminCatalog(actor);
    }
    try {
      const result = await prisma.$transaction(async tx => {
        const tenant = await tx.tenant.create({
          data: {
            code: input.code,
            name: input.name,
            domain: input.domain,
          },
        });

        const location = resolveSchoolLocation(input.school ?? {});

        const school = await tx.school.create({
          data: {
            tenantId: tenant.id,
            displayName: input.school?.displayName ?? input.name,
            registrationNumber: input.school?.registrationNumber,
            email: input.school?.email,
            phone: input.school?.phone,
            addressLine1: input.school?.addressLine1,
            addressLine2: input.school?.addressLine2,
            province: location.province,
            city: location.city,
            district: location.district,
            sector: location.sector,
            cell: location.cell,
            village: input.school?.village,
            country: location.country ?? 'Rwanda',
            timezone: location.timezone ?? 'Africa/Kigali',
            adminCountryCode: location.adminCountryCode,
            adminLevel1: location.adminLevel1,
            adminLevel2: location.adminLevel2,
            adminLevel3: location.adminLevel3,
            adminLevel4: location.adminLevel4,
          },
        });

        const roles = [] as { id: string; name: string }[];
        for (const definition of buildDefaultTenantRoles()) {
          const role = await tx.role.create({
            data: {
              tenantId: tenant.id,
              name: definition.name,
              description: definition.description,
              isSystem: definition.isSystem,
              permissions: definition.permissions,
            },
          });

          roles.push({ id: role.id, name: role.name });
        }

        const schoolAdminRole = roles.find(role => role.name === 'SCHOOL_ADMIN');
        if (!schoolAdminRole) {
          throw new AppError(
            500,
            'TENANT_ROLE_BOOTSTRAP_FAILED',
            'SCHOOL_ADMIN role was not created'
          );
        }

        let schoolAdminUser: {
          id: string;
          email: string;
          firstName: string;
          lastName: string;
        } | null = null;

        if (input.schoolAdmin) {
          const schoolAdminPasswordHash = await bcrypt.hash(
            input.schoolAdmin.password,
            env.BCRYPT_ROUNDS
          );

          const createdSchoolAdminUser = await tx.user.create({
            data: {
              tenantId: tenant.id,
              email: input.schoolAdmin.email,
              passwordHash: schoolAdminPasswordHash,
              firstName: input.schoolAdmin.firstName,
              lastName: input.schoolAdmin.lastName,
            },
          });

          await tx.userRole.create({
            data: {
              tenantId: tenant.id,
              userId: createdSchoolAdminUser.id,
              roleId: schoolAdminRole.id,
              assignedById: actor.sub,
            },
          });

          schoolAdminUser = {
            id: createdSchoolAdminUser.id,
            email: createdSchoolAdminUser.email,
            firstName: createdSchoolAdminUser.firstName,
            lastName: createdSchoolAdminUser.lastName,
          };
        }

        if (input.isAcademyCatalog) {
          await this.setExclusiveAcademyCatalog(tx, tenant.id);
        }

        return {
          tenant,
          school,
          schoolAdminUser,
        };
      });

      const createdFlags = await prisma.tenant.findUniqueOrThrow({
        where: { id: result.tenant.id },
        select: { isAcademyCatalog: true },
      });

      await this.auditService.log({
        tenantId: result.tenant.id,
        actorUserId: actor.sub,
        event: AUDIT_EVENT.TENANT_CREATED,
        entity: 'Tenant',
        entityId: result.tenant.id,
        requestId: context.requestId,
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
        payload: {
          code: result.tenant.code,
          schoolAdminEmail: result.schoolAdminUser?.email ?? null,
        },
      });

      return {
        tenant: {
          id: result.tenant.id,
          code: result.tenant.code,
          name: result.tenant.name,
          domain: result.tenant.domain,
          isAcademyCatalog: createdFlags.isAcademyCatalog,
        },
        school: {
          id: result.school.id,
          displayName: result.school.displayName,
        },
        schoolAdmin: result.schoolAdminUser,
      };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new AppError(
          409,
          'TENANT_ALREADY_EXISTS',
          'Tenant code/domain or school admin email already exists',
          error.meta
        );
      }

      throw error;
    }
  }

  async getTenant(tenantId: string, _actor: JwtUser) {
    const tenant = await prisma.tenant.findFirst({
      where: {
        id: tenantId,
        code: { not: 'platform' },
      },
      include: {
        school: true,
        users: {
          where: {
            deletedAt: null,
          },
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            status: true,
          },
        },
        invites: {
          where: {
            status: InviteStatus.PENDING,
          },
          include: {
            role: {
              select: {
                name: true,
              },
            },
          },
          orderBy: {
            createdAt: 'desc',
          },
          take: 5,
        },
      },
    });

    if (!tenant) {
      throw new AppError(404, 'TENANT_NOT_FOUND', 'School not found');
    }

    const schoolAdmins = await prisma.user.findMany({
      where: {
        tenantId: tenant.id,
        deletedAt: null,
        userRoles: {
          some: {
            role: { name: 'SCHOOL_ADMIN' },
          },
        },
      },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        status: true,
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });

    return {
      id: tenant.id,
      code: tenant.code,
      name: tenant.name,
      domain: tenant.domain,
      isActive: tenant.isActive,
      isAcademyCatalog: tenant.isAcademyCatalog,
      createdAt: tenant.createdAt,
      updatedAt: tenant.updatedAt,
      school: tenant.school,
      activeUsers: tenant.users.length,
      pendingInvites: tenant.invites.map(invite => ({
        id: invite.id,
        email: invite.email,
        roleName: invite.role.name,
        expiresAt: invite.expiresAt,
      })),
      users: tenant.users,
      schoolAdmins,
    };
  }

  async assignSchoolAdmin(
    tenantId: string,
    input: AssignSchoolAdminInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        code: true,
        name: true,
        roles: {
          where: { name: 'SCHOOL_ADMIN' },
          select: { id: true },
          take: 1,
        },
      },
    });

    if (!tenant || tenant.code === 'platform') {
      throw new AppError(404, 'TENANT_NOT_FOUND', 'School not found');
    }

    const schoolAdminRole = tenant.roles[0];
    if (!schoolAdminRole) {
      throw new AppError(500, 'TENANT_ROLE_BOOTSTRAP_FAILED', 'SCHOOL_ADMIN role was not created');
    }

    const user = await prisma.user.findFirst({
      where: {
        id: input.userId,
        tenantId,
        deletedAt: null,
      },
      select: { id: true, email: true },
    });

    if (!user) {
      throw new AppError(404, 'USER_NOT_FOUND', 'User not found in this school');
    }

    const existing = await prisma.userRole.findFirst({
      where: {
        tenantId,
        userId: user.id,
        roleId: schoolAdminRole.id,
      },
    });

    if (existing) {
      throw new AppError(
        409,
        'SCHOOL_ADMIN_ALREADY_ASSIGNED',
        'This user is already a school administrator'
      );
    }

    await prisma.userRole.create({
      data: {
        tenantId,
        userId: user.id,
        roleId: schoolAdminRole.id,
        assignedById: actor.sub,
      },
    });

    await this.auditService.log({
      tenantId,
      actorUserId: actor.sub,
      event: AUDIT_EVENT.SCHOOL_ADMIN_ASSIGNED,
      entity: 'UserRole',
      entityId: user.id,
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      payload: {
        email: user.email,
      },
    });

    return {
      userId: user.id,
      email: user.email,
    };
  }

  async inviteSchoolAdmin(
    tenantId: string,
    input: InviteTenantAdminInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        code: true,
        name: true,
        school: {
          select: {
            displayName: true,
          },
        },
        roles: {
          where: {
            name: 'SCHOOL_ADMIN',
          },
          select: {
            id: true,
            name: true,
          },
          take: 1,
        },
      },
    });

    if (!tenant || tenant.code === 'platform') {
      throw new AppError(404, 'TENANT_NOT_FOUND', 'School not found');
    }

    const schoolAdminRole = tenant.roles[0];

    if (!schoolAdminRole) {
      throw new AppError(500, 'TENANT_ROLE_BOOTSTRAP_FAILED', 'SCHOOL_ADMIN role was not created');
    }

    const rawToken = randomBytes(48).toString('hex');
    const tokenHash = this.hashInviteToken(rawToken);
    const expiresAt = new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000);
    const inviteLink = `${env.APP_WEB_URL.replace(/\/$/, '')}/accept-invite?token=${rawToken}`;

    let createdInviteId = '';

    try {
      const invite = await prisma.$transaction(async tx => {
        await tx.invite.deleteMany({
          where: {
            tenantId,
            email: input.email,
            roleId: schoolAdminRole.id,
            status: InviteStatus.PENDING,
          },
        });

        return tx.invite.create({
          data: {
            tenantId,
            email: input.email,
            roleId: schoolAdminRole.id,
            tokenHash,
            status: InviteStatus.PENDING,
            invitedByUserId: actor.sub,
            expiresAt,
          },
        });
      });

      createdInviteId = invite.id;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new AppError(409, 'INVITE_ALREADY_EXISTS', 'Pending invite already exists');
      }

      throw error;
    }

    try {
      await this.emailService.sendStaffInvite({
        toEmail: input.email,
        roleName: schoolAdminRole.name,
        tenantName: tenant.school?.displayName ?? tenant.name,
        inviteLink,
        expiresAt,
      });
    } catch (_error) {
      if (createdInviteId) {
        await prisma.invite.update({
          where: { id: createdInviteId },
          data: {
            status: InviteStatus.REVOKED,
            revokedAt: new Date(),
          },
        });
      }

      throw new AppError(
        502,
        'INVITE_EMAIL_FAILED',
        'Failed to send invite email. Check SMTP settings and retry.'
      );
    }

    await this.auditService.log({
      tenantId,
      actorUserId: actor.sub,
      event: AUDIT_EVENT.STAFF_INVITE_CREATED,
      entity: 'Invite',
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      payload: {
        email: input.email,
        roleName: schoolAdminRole.name,
        expiresAt,
      },
    });

    return {
      tenant: {
        id: tenant.id,
        code: tenant.code,
        name: tenant.name,
      },
      email: input.email,
      roleName: schoolAdminRole.name,
      expiresAt,
      emailSent: true,
    };
  }

  async updateTenant(
    tenantId: string,
    input: UpdateTenantInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    const existing = await prisma.tenant.findFirst({
      where: {
        id: tenantId,
        code: { not: 'platform' },
      },
      include: {
        school: true,
      },
    });

    if (!existing) {
      throw new AppError(404, 'TENANT_NOT_FOUND', 'School not found');
    }

    if (
      input.isAcademyCatalog !== undefined &&
      input.isAcademyCatalog !== existing.isAcademyCatalog
    ) {
      this.assertSuperAdminCatalog(actor);
    }

    try {
      const result = await prisma.$transaction(async tx => {
        const tenant = await tx.tenant.update({
          where: { id: tenantId },
          data: {
            code: input.code,
            name: input.name,
            domain: input.domain || null,
          },
        });

        const school = await tx.school.upsert({
          where: { tenantId },
          update: {
            displayName: input.school.displayName,
            email: input.school.email || null,
            phone: input.school.phone || null,
          },
          create: {
            tenantId,
            displayName: input.school.displayName,
            email: input.school.email || null,
            phone: input.school.phone || null,
            country: 'Rwanda',
            timezone: 'Africa/Kigali',
          },
        });

        if (input.isAcademyCatalog === true) {
          await this.setExclusiveAcademyCatalog(tx, tenantId);
        } else if (input.isAcademyCatalog === false) {
          await tx.tenant.update({
            where: { id: tenantId },
            data: { isAcademyCatalog: false },
          });
        }

        return { tenant, school };
      });

      await this.auditService.log({
        tenantId,
        actorUserId: actor.sub,
        event: AUDIT_EVENT.TENANT_UPDATED,
        entity: 'Tenant',
        entityId: tenantId,
        requestId: context.requestId,
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
        payload: {
          before: {
            code: existing.code,
            name: existing.name,
            domain: existing.domain,
            schoolDisplayName: existing.school?.displayName ?? null,
          },
          after: {
            code: result.tenant.code,
            name: result.tenant.name,
            domain: result.tenant.domain,
            schoolDisplayName: result.school.displayName,
          },
        },
      });

      const refreshed = await prisma.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { isAcademyCatalog: true },
      });

      return {
        id: result.tenant.id,
        code: result.tenant.code,
        name: result.tenant.name,
        domain: result.tenant.domain,
        isActive: result.tenant.isActive,
        isAcademyCatalog: refreshed.isAcademyCatalog,
        school: {
          id: result.school.id,
          displayName: result.school.displayName,
          email: result.school.email,
          phone: result.school.phone,
        },
      };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new AppError(
          409,
          'TENANT_ALREADY_EXISTS',
          'School code or domain already exists',
          error.meta
        );
      }

      throw error;
    }
  }

  async deactivateTenant(tenantId: string, actor: JwtUser, context: RequestAuditContext) {
    return this.updateTenantStatus(tenantId, { isActive: false }, actor, context);
  }

  async updateTenantStatus(
    tenantId: string,
    input: UpdateTenantStatusInput,
    actor: JwtUser,
    context: RequestAuditContext
  ) {
    const existing = await prisma.tenant.findFirst({
      where: {
        id: tenantId,
        code: { not: 'platform' },
      },
    });

    if (!existing) {
      throw new AppError(404, 'TENANT_NOT_FOUND', 'School not found');
    }

    if (existing.isActive === input.isActive) {
      return {
        id: existing.id,
        code: existing.code,
        name: existing.name,
        isActive: existing.isActive,
      };
    }

    const result = await prisma.$transaction(async tx => {
      const tenant = await tx.tenant.update({
        where: { id: tenantId },
        data: {
          isActive: input.isActive,
        },
      });

      if (!input.isActive) {
        await tx.refreshToken.updateMany({
          where: {
            tenantId,
            revokedAt: null,
          },
          data: {
            revokedAt: new Date(),
          },
        });

        await tx.invite.updateMany({
          where: {
            tenantId,
            status: InviteStatus.PENDING,
          },
          data: {
            status: InviteStatus.REVOKED,
            revokedAt: new Date(),
          },
        });
      }

      return tenant;
    });

    await this.auditService.log({
      tenantId,
      actorUserId: actor.sub,
      event: input.isActive ? AUDIT_EVENT.TENANT_ACTIVATED : AUDIT_EVENT.TENANT_DEACTIVATED,
      entity: 'Tenant',
      entityId: tenantId,
      requestId: context.requestId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      payload: {
        code: result.code,
        name: result.name,
        isActive: result.isActive,
      },
    });

    return {
      id: result.id,
      code: result.code,
      name: result.name,
      isActive: result.isActive,
    };
  }

  private hashInviteToken(token: string): string {
    return createHash('sha256').update(`${token}:${env.JWT_REFRESH_SECRET}`).digest('hex');
  }
}
