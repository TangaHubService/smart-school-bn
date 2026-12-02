/* Compares dashboard figures with direct database counts. Read-only. */
import { prisma } from '../src/db/prisma';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';

type Row = { metric: string; dashboard: unknown; database: unknown; matches: boolean };
const rows: Row[] = [];
const check = (metric: string, dashboard: unknown, database: unknown) =>
  rows.push({ metric, dashboard, database, matches: dashboard === database });

async function main() {
  const svc = new DashboardService();
  const actor = (tenantId: string, sub = 'verify') =>
    ({ sub, tenantId, email: '', roles: [], permissions: [] }) as never;

  // ---------- Super admin ----------
  const sa = await svc.getSuperAdminDashboard(actor('platform'));
  const m = sa.metrics as Record<string, number>;
  const superAdminUserWhere = {
    deletedAt: null,
    OR: [
      { tenant: { code: { not: 'platform' }, isActive: true } },
      { tenant: { code: 'platform' } },
    ],
  };
  check(
    'SA activeSchools',
    m.activeSchools,
    await prisma.tenant.count({
      where: {
        code: { not: 'platform' },
        isActive: true,
        school: { setupCompletedAt: { not: null } },
      },
    })
  );
  check(
    'SA students',
    sa.userOverview.students,
    await prisma.student.count({
      where: { deletedAt: null, tenant: { code: { not: 'platform' }, isActive: true } },
    })
  );
  check('SA totalUsers', m.totalUsers, await prisma.user.count({ where: superAdminUserWhere }));
  check(
    'SA activeAccounts',
    sa.userOverview.activeAccounts,
    await prisma.user.count({ where: { ...superAdminUserWhere, status: 'ACTIVE' } })
  );
  const payments = await prisma.academySubscriptionPayment.findMany({
    where: { status: 'COMPLETED' },
    select: { amount: true, createdAt: true },
  });
  check(
    'SA totalRevenue',
    sa.revenue?.totalRevenue,
    payments.reduce((s, p) => s + p.amount, 0)
  );
  const now = new Date();
  check(
    'SA revenueThisMonth',
    sa.revenue?.revenueThisMonth,
    payments
      .filter(
        p =>
          p.createdAt.getMonth() === now.getMonth() &&
          p.createdAt.getFullYear() === now.getFullYear()
      )
      .reduce((sum, p) => sum + p.amount, 0)
  );

  // ---------- School admin (every school tenant) ----------
  const tenants = await prisma.tenant.findMany({
    where: { code: { not: 'platform' } },
    select: { id: true, code: true },
  });
  for (const t of tenants) {
    let d;
    try {
      d = await svc.getSchoolAdminDashboard(actor(t.id));
    } catch (e) {
      check(`[${t.code}] school-admin`, 'ERROR', (e as Error).message);
      continue;
    }
    const year =
      (await prisma.academicYear.findFirst({
        where: { tenantId: t.id, isCurrent: true, isActive: true },
        orderBy: { startDate: 'desc' },
        select: { id: true },
      })) ??
      (await prisma.academicYear.findFirst({
        where: { tenantId: t.id, isActive: true },
        orderBy: { startDate: 'desc' },
        select: { id: true },
      }));
    const ay = year?.id ? { academicYearId: year.id } : {};
    check(
      `[${t.code}] totalStudents (Students list)`,
      d.metrics.totalStudents,
      await prisma.student.count({ where: { tenantId: t.id, deletedAt: null } })
    );
    if (year?.id) {
      const scoped = await svc.getSchoolAdminDashboard(actor(t.id), { academicYear: year.id });
      check(
        `[${t.code}] totalStudents (active enrollments, selected year)`,
        scoped.metrics.totalStudents,
        await prisma.studentEnrollment.count({
          where: {
            tenantId: t.id,
            academicYearId: year.id,
            isActive: true,
            student: { deletedAt: null },
          },
        })
      );
    }
    check(
      `[${t.code}] teachers (non-deleted TEACHER accounts)`,
      d.metrics.teachers,
      await prisma.user.count({
        where: {
          tenantId: t.id,
          deletedAt: null,
          userRoles: { some: { role: { name: 'TEACHER' } } },
        },
      })
    );
    check(
      `[${t.code}] activeAccounts`,
      d.userOverview.activeAccounts,
      await prisma.user.count({
        where: { tenantId: t.id, deletedAt: null, status: 'ACTIVE' },
      })
    );
    check(
      `[${t.code}] classes`,
      d.metrics.classes,
      await prisma.classRoom.count({
        where: {
          tenantId: t.id,
          isActive: true,
          ...(year?.id
            ? { enrollments: { some: { academicYearId: year.id, isActive: true } } }
            : {}),
        },
      })
    );
    const activeTerm = year?.id
      ? await prisma.term.findFirst({
          where: { tenantId: t.id, academicYearId: year.id, isActive: true },
          orderBy: { sequence: 'asc' },
          select: { id: true },
        })
      : null;
    check(
      `[${t.code}] examsConducted`,
      d.metrics.examsConducted,
      await prisma.exam.count({
        where: {
          tenantId: t.id,
          ...ay,
          ...(activeTerm ? { termId: activeTerm.id } : {}),
          marks: { some: {} },
        },
      })
    );

    try {
      const demo = await svc.getDemographics(actor(t.id));
      const [total, boys, girls] = await Promise.all([
        prisma.student.count({ where: { tenantId: t.id, deletedAt: null } }),
        prisma.student.count({ where: { tenantId: t.id, deletedAt: null, gender: 'MALE' } }),
        prisma.student.count({ where: { tenantId: t.id, deletedAt: null, gender: 'FEMALE' } }),
      ]);
      check(
        `[${t.code}] demographics total/boys/girls`,
        `${demo.totalStudents}/${demo.totalBoys}/${demo.totalGirls}`,
        `${total}/${boys}/${girls}`
      );
    } catch (e) {
      check(`[${t.code}] demographics`, 'ERROR', (e as Error).message);
    }
  }

  console.table(rows);
  const mismatches = rows.filter(row => !row.matches);
  if (mismatches.length) {
    console.error(`${mismatches.length} dashboard figure(s) differ from direct database counts.`);
    process.exitCode = 1;
  }
}

main().finally(() => prisma.$disconnect());
