// @ts-nocheck
jest.mock('../../utils/database', () => ({ prisma: {
  employee: { findUnique: jest.fn(), update: jest.fn() },
  employeeCertification: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), create: jest.fn() },
} }));
jest.mock('../../services/RemoteUploadService', () => ({ remoteUploadService: { uploadFiles: jest.fn() } }));

import { prisma } from '../../utils/database';
import { remoteUploadService } from '../../services/RemoteUploadService';
import { CompliancePermissionService } from '../../services/payroll/CompliancePermissionService';
import { PayrollComplianceService } from '../../services/payroll/PayrollComplianceService';

describe('training certification controls', () => {
  beforeEach(() => jest.clearAllMocks());

  it('keeps a shared permission blocked when another course has no current certification', async () => {
    prisma.employeeCertification.findUnique.mockResolvedValue({ id: 'renewed', employeeId: 'employee', courseId: 'course-a', course: { requiredPermissionCodes: ['shared', 'own'] } });
    prisma.employee.findUnique.mockResolvedValue({ complianceBlockedPermissions: ['shared', 'own', 'other'] });
    prisma.employeeCertification.findMany.mockResolvedValue([{ courseId: 'course-b', status: 'EXPIRED', expirationDate: new Date('2020-01-01'), course: { requiredPermissionCodes: ['shared'] } }]);
    await CompliancePermissionService.restoreForCertification('renewed');
    expect(prisma.employee.update).toHaveBeenCalledWith(expect.objectContaining({ data: { complianceBlockedPermissions: ['shared', 'other'] } }));
  });

  it('does not keep a permission blocked for a course with a current replacement certificate', async () => {
    prisma.employeeCertification.findUnique.mockResolvedValue({ id: 'renewed', employeeId: 'employee', courseId: 'course-a', course: { requiredPermissionCodes: ['shared'] } });
    prisma.employee.findUnique.mockResolvedValue({ complianceBlockedPermissions: ['shared'] });
    prisma.employeeCertification.findMany.mockResolvedValue([
      { courseId: 'course-b', status: 'EXPIRED', expirationDate: new Date('2020-01-01'), course: { requiredPermissionCodes: ['shared'] } },
      { courseId: 'course-b', status: 'VALID', expirationDate: new Date('2099-01-01'), course: { requiredPermissionCodes: ['shared'] } },
    ]);
    await CompliancePermissionService.restoreForCertification('renewed');
    expect(prisma.employee.update).toHaveBeenCalledWith(expect.objectContaining({ data: { complianceBlockedPermissions: null } }));
  });

  it('does not renew when evidence upload fails', async () => {
    remoteUploadService.uploadFiles.mockResolvedValue({ success: false });
    await expect(PayrollComplianceService.renewCertification('cert', { issuedDate: new Date(), expirationDate: new Date('2099-01-01') }, { buffer: Buffer.from('evidence') } as any)).rejects.toThrow('not renewed');
    expect(prisma.employeeCertification.update).not.toHaveBeenCalled();
  });
});
