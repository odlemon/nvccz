// @ts-nocheck
jest.mock('../../utils/database', () => ({ prisma: {
  employee: { findMany: jest.fn() }, currency: { findFirst: jest.fn() },
  allowanceTypes: { findFirst: jest.fn() }, deductionTypes: { findFirst: jest.fn() },
  salaryStructure: { findFirst: jest.fn(), createMany: jest.fn() },
  employeeDeduction: { findFirst: jest.fn(), createMany: jest.fn() },
} }));
import { prisma } from '../../utils/database';
import { PayrollController } from '../../controllers/PayrollController';

const response = () => {
  const res: any = { status: jest.fn() };
  res.status.mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe('pay component assignment', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.employee.findMany.mockResolvedValue([{ id: 'e1' }, { id: 'e2' }]);
    prisma.allowanceTypes.findFirst.mockResolvedValue({ id: 'bonus', calculationMethod: 'PERCENT_BASIC' });
    prisma.salaryStructure.findFirst.mockResolvedValue(null);
    prisma.salaryStructure.createMany.mockResolvedValue({ count: 2 });
  });

  it('assigns a percentage earning to selected employees with a dated salary structure', async () => {
    const res = response();
    await PayrollController.assignComponent({ body: { kind: 'EARNING', componentId: 'bonus', employeeIds: ['e1', 'e2'], effectiveDate: '2026-10-01' } } as any, res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(prisma.salaryStructure.createMany).toHaveBeenCalledWith({ data: expect.arrayContaining([
      expect.objectContaining({ employeeId: 'e1', allowanceTypeId: 'bonus', amount: 0 }),
      expect.objectContaining({ employeeId: 'e2', allowanceTypeId: 'bonus', amount: 0 }),
    ]) });
  });

  it('rejects overlapping assignments without creating any rows', async () => {
    prisma.salaryStructure.findFirst.mockResolvedValue({ id: 'existing' });
    const res = response();
    await PayrollController.assignComponent({ body: { kind: 'EARNING', componentId: 'bonus', employeeIds: ['e1', 'e2'], effectiveDate: '2026-10-01' } } as any, res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(prisma.salaryStructure.createMany).not.toHaveBeenCalled();
  });
});
