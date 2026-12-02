jest.mock('../../src/db/prisma', () => ({
  prisma: {
    student: {
      findMany: jest.fn(),
    },
  },
}));

import { prisma } from '../../src/db/prisma';
import { DashboardService } from '../../src/modules/dashboard/dashboard.service';

describe('DashboardService.getDemographics', () => {
  const findStudents = jest.mocked(prisma.student.findMany);
  const dashboardService = new DashboardService();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('includes all non-deleted student records, matching the Students list', async () => {
    findStudents.mockResolvedValue([
      {
        gender: 'MALE',
        hasDisability: false,
        disabilityType: null,
        enrollments: [],
      },
      {
        gender: 'FEMALE',
        hasDisability: false,
        disabilityType: null,
        enrollments: [],
      },
    ] as never);

    const result = await dashboardService.getDemographics({
      sub: 'admin',
      tenantId: 'school-1',
      email: '',
      roles: [],
      permissions: [],
    });

    expect(findStudents).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: 'school-1', deletedAt: null },
      })
    );
    expect(result).toMatchObject({
      totalStudents: 2,
      totalBoys: 1,
      totalGirls: 1,
    });
  });
});
