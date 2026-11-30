/**
 * Prevent UAT payroll runs from emailing the employee roster. Any run whose name has "UAT" as its own
 * word (case-insensitive), e.g. "PAY UAT ..." or "UAT-...", sends no payslip email. "uat" inside an
 * ordinary word ("Graduate", "Evaluation") does not count, so real runs with such names still email.
 */
export function shouldSendPayrollPayslipEmail(payrollRunName: unknown): boolean {
  return !/(^|[^a-z0-9])uat([^a-z0-9]|$)/i.test(String(payrollRunName ?? ''));
}
