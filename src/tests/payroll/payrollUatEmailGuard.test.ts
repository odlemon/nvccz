import { shouldSendPayrollPayslipEmail } from '../../services/payroll/payrollUatEmailGuard';

describe('payroll UAT email guard', () => {
  it('suppresses email for any run whose name contains UAT', () => {
    expect(shouldSendPayrollPayslipEmail('UAT-PAY-2027-01')).toBe(false);
    expect(shouldSendPayrollPayslipEmail(' uat: payroll dry run ')).toBe(false);
    expect(shouldSendPayrollPayslipEmail('PAY UAT E2E 2089-02')).toBe(false);
    expect(shouldSendPayrollPayslipEmail('January 2027 Monthly Staff')).toBe(true);
    expect(shouldSendPayrollPayslipEmail('')).toBe(true);
  });
});
