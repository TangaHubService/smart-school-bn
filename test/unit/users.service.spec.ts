jest.mock('../../src/db/prisma', () => ({
  prisma: {
    user: {
      count: jest.fn(),
      findMany: jest.fn(),
    },
    $transaction: jest.fn(),
  },
}));

import { prisma } from '../../src/db/prisma';
import { UsersService } from '../../src/modules/users/users.service';
import { listUsersQuerySchema } from '../../src/modules/users/users.schemas';

const mockedPrisma = prisma as unknown as {
  user: { count: jest.Mock; findMany: jest.Mock };
  $transaction: jest.Mock;
};

describe('UsersService.listUsers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedPrisma.user.findMany.mockResolvedValue([]);
    mockedPrisma.$transaction.mockImplementation((operations: Promise<unknown>[]) =>
      Promise.all(operations)
    );
  });

  it('counts LEARNER and PUBLIC_LEARNER accounts in one learner total', async () => {
    const countResults = [3, 0, 0, 0, 1, 0, 2];
    mockedPrisma.user.count.mockImplementation(() => Promise.resolve(countResults.shift()));

    const result = await new UsersService().listUsers(
      {
        sub: 'admin-1',
        tenantId: 'tenant-1',
        email: 'admin@example.com',
        roles: ['SUPER_ADMIN'],
        permissions: [],
      },
      listUsersQuerySchema.parse({})
    );

    expect(result.metrics).toMatchObject({ total: 3, students: 1, learners: 2 });
    expect(mockedPrisma.user.count).toHaveBeenLastCalledWith({
      where: {
        deletedAt: null,
        userRoles: {
          some: {
            role: { name: { in: ['LEARNER', 'PUBLIC_LEARNER'] } },
          },
        },
      },
    });
  });
});
