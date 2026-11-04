import {
  configuredChartOfAccountsNumber,
  COA_KEYS,
  reportingBucketAccountNo,
} from '../../config/chartOfAccountsMapping';

describe('chart of accounts mapping', () => {
  const original = { ...process.env };

  afterEach(() => {
    process.env = { ...original };
  });

  it('uses an explicit semantic account-number override', () => {
    process.env.ACCOUNTS_RECEIVABLE_ACCOUNT_NO = '1320';
    expect(
      configuredChartOfAccountsNumber(COA_KEYS.ACCOUNTS_RECEIVABLE, '1200')
    ).toBe('1320');
  });

  it('falls back to the supplied legacy number when no override exists', () => {
    delete process.env.ACCOUNTS_PAYABLE_ACCOUNT_NO;
    expect(
      configuredChartOfAccountsNumber(COA_KEYS.ACCOUNTS_PAYABLE, '2000')
    ).toBe('2000');
  });

  it('keeps reporting-bucket configuration separate from posting-account mappings', () => {
    process.env.REPORTING_CASH_ACCOUNT_NO = '1000';
    process.env.CASH_AND_CASH_EQUIVALENTS_ACCOUNT_NO = '1100';
    expect(reportingBucketAccountNo()).toBe('1000');
    expect(
      configuredChartOfAccountsNumber(COA_KEYS.CASH_AND_CASH_EQUIVALENTS, '1100')
    ).toBe('1100');
  });
});
