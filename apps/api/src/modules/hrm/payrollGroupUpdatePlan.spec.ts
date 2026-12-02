import { planPayrollGroupUpdate } from './payrollGroupUpdatePlan';
import { BULK_PAYLOAD_KEYS } from './payrollGroupBulkWrites';

function payroll(overrides: Record<string, unknown> = {}) {
  return {
    id: 'p1',
    employeeName: 'Ada',
    employeeRecordId: 'emp1',
    payrollMonth: new Date('2026-06-01'),
    grossPay: 100_000,
    totalAllowance: 0,
    totalDeduction: 0,
    netPay: 100_000,
    note: null,
    status: 'draft',
    paymentStatus: 'due',
    ...overrides,
  };
}

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inv1',
    payrollId: 'p1',
    total: 100_000,
    subtotal: 100_000,
    notes: null,
    contactName: 'Ada',
    employeeRecordId: 'emp1',
    status: 'draft',
    paymentStatus: 'due',
    payments: [],
    ...overrides,
  };
}

/** Same payload as the edit page sends when nothing has been touched. */
function runPlan(overrides: Record<string, unknown> = {}) {
  return planPayrollGroupUpdate({
    group: { name: 'June 2026', locationCode: null, status: 'draft' },
    dto: { employees: [{ payrollId: 'p1', grossPay: 100_000 }] },
    payrolls: [payroll()],
    invoices: [invoice()],
    expenseByPayrollId: new Map(),
    ...overrides,
  });
}

describe('planPayrollGroupUpdate', () => {
  it('plans no writes when the payload matches what is stored', () => {
    const plan = runPlan();
    expect(plan.groupPatch).toEqual({});
    expect(plan.rows).toHaveLength(1);
    expect(plan.rows[0].payrollChanged).toBe(false);
    expect(plan.rows[0].invoice?.changed).toBe(false);
    expect(plan.rows[0].expense).toBeNull();
  });

  it('writes only the rows whose values actually changed', () => {
    const plan = runPlan({
      dto: {
        employees: [{ payrollId: 'p1', grossPay: 120_000, note: '  bumped  ' }],
      },
    });
    const row = plan.rows[0];
    expect(row.payrollChanged).toBe(true);
    expect(row.target).toMatchObject({
      grossPay: 120_000,
      netPay: 120_000,
      note: 'bumped',
    });
    expect(row.invoice?.changed).toBe(true);
    expect(row.invoice?.target).toMatchObject({
      total: 120_000,
      subtotal: 120_000,
      notes: 'bumped',
    });
  });

  it('leaves payrolls that are missing from the payload alone', () => {
    const plan = runPlan({
      payrolls: [payroll(), payroll({ id: 'p2', employeeName: 'Bob' })],
      invoices: [
        invoice(),
        invoice({ id: 'inv2', payrollId: 'p2', contactName: 'Bob' }),
      ],
      dto: { employees: [{ payrollId: 'p1', grossPay: 100_000 }] },
    });
    expect(plan.rows.map((row) => row.id)).toEqual(['p1']);
  });

  it('skips payload entries without a payroll id', () => {
    const plan = runPlan({ dto: { employees: [{ grossPay: 1 }] } });
    expect(plan.rows).toEqual([]);
  });

  describe('group header', () => {
    it('patches only the fields that changed', () => {
      const plan = runPlan({
        dto: { name: 'June 2026', status: 'final', employees: [] },
      });
      expect(plan.groupPatch).toEqual({ status: 'final' });
    });

    it('trims a rename and clears an empty location code', () => {
      const plan = runPlan({
        group: { name: 'Old name', locationCode: 'LAG', status: 'draft' },
        dto: { name: '  New name  ', locationCode: '   ', employees: [] },
      });
      expect(plan.groupPatch).toEqual({
        name: 'New name',
        locationCode: null,
      });
    });
  });

  describe('validation', () => {
    it('rejects a payroll that is not in the group', () => {
      expect(() =>
        runPlan({ dto: { employees: [{ payrollId: 'nope', grossPay: 1 }] } }),
      ).toThrow('Payroll nope not found in group');
    });

    it('rejects negative amounts', () => {
      expect(() =>
        runPlan({ dto: { employees: [{ payrollId: 'p1', grossPay: -1 }] } }),
      ).toThrow('Payroll amounts must be non-negative for Ada');
    });

    it('rejects a negative net pay', () => {
      expect(() =>
        runPlan({
          dto: {
            employees: [
              { payrollId: 'p1', grossPay: 1_000, totalDeduction: 2_000 },
            ],
          },
        }),
      ).toThrow('Net pay cannot be negative for Ada');
    });

    it('rejects net pay below everything already paid out', () => {
      expect(() =>
        runPlan({
          invoices: [
            invoice({ payments: [{ amount: 40_000 }, { amount: 20_000 }] }),
          ],
          dto: { employees: [{ payrollId: 'p1', grossPay: 55_000 }] },
        }),
      ).toThrow('Net pay cannot be less than the 60000 already paid to Ada');
    });

    it('accepts net pay within a kobo of what was paid', () => {
      const plan = runPlan({
        invoices: [invoice({ payments: [{ amount: 60_000 }] })],
        dto: { employees: [{ payrollId: 'p1', grossPay: 60_000 }] },
      });
      expect(plan.rows[0].target.paymentStatus).toBe('paid');
    });
  });

  describe('payment state', () => {
    it('is due when nothing has been paid', () => {
      const plan = runPlan();
      expect(plan.rows[0].target.paymentStatus).toBe('due');
      expect(plan.rows[0].target.status).toBe('draft');
    });

    it('is partial when some money is in', () => {
      const plan = runPlan({
        invoices: [invoice({ payments: [{ amount: 40_000 }] })],
        dto: { employees: [{ payrollId: 'p1', grossPay: 100_000 }] },
      });
      expect(plan.rows[0].target.paymentStatus).toBe('partial');
    });

    it('is paid — and stamps the row paid — when net is fully covered', () => {
      const plan = runPlan({
        invoices: [invoice({ payments: [{ amount: 100_000 }] })],
        dto: { employees: [{ payrollId: 'p1', grossPay: 100_000 }] },
      });
      expect(plan.rows[0].target.paymentStatus).toBe('paid');
      expect(plan.rows[0].target.status).toBe('paid');
      expect(plan.rows[0].invoice?.target.paymentStatus).toBe('paid');
    });

    it('finalises unpaid rows when the group is finalised', () => {
      const plan = runPlan({
        dto: {
          status: 'final',
          employees: [{ payrollId: 'p1', grossPay: 100_000 }],
        },
      });
      expect(plan.rows[0].target.status).toBe('final');
      expect(plan.rows[0].payrollChanged).toBe(true);
    });
  });

  describe('notes', () => {
    it('keeps the stored note when the payload omits it', () => {
      const plan = runPlan({
        payrolls: [payroll({ note: 'VPR-2026/1419' })],
        invoices: [invoice({ notes: 'VPR-2026/1419' })],
        dto: { employees: [{ payrollId: 'p1', grossPay: 100_000 }] },
      });
      expect(plan.rows[0].target.note).toBe('VPR-2026/1419');
      expect(plan.rows[0].payrollChanged).toBe(false);
      expect(plan.rows[0].invoice?.changed).toBe(false);
    });

    it('rewrites a legacy note once the form sends the rebuilt one', () => {
      const rebuilt = 'Basic: 1 Month × 100000 · VPR-2026/1419';
      const plan = runPlan({
        payrolls: [payroll({ note: 'VPR-2026/1419' })],
        invoices: [invoice({ notes: 'VPR-2026/1419' })],
        dto: {
          employees: [
            { payrollId: 'p1', grossPay: 100_000, note: `  ${rebuilt}  ` },
          ],
        },
      });
      expect(plan.rows[0].target.note).toBe(rebuilt);
      expect(plan.rows[0].payrollChanged).toBe(true);
      expect(plan.rows[0].invoice?.changed).toBe(true);
    });

    it('stores an emptied note as null', () => {
      const plan = runPlan({
        payrolls: [payroll({ note: 'old' })],
        invoices: [invoice({ notes: 'old' })],
        dto: {
          employees: [{ payrollId: 'p1', grossPay: 100_000, note: '   ' }],
        },
      });
      expect(plan.rows[0].target.note).toBeNull();
      expect(plan.rows[0].payrollChanged).toBe(true);
    });
  });

  describe('bulk payload contract', () => {
    // The writers read payload keys by name; a planner field that is renamed
    // (or emitted as `undefined`, which jsonb turns into SQL NULL) would
    // silently blank a column. These pin planner output to the writer's spec.
    function expectCompletePayload(
      payload: Record<string, unknown>,
      required: readonly string[],
    ) {
      expect(Object.keys(payload).sort()).toEqual([...required].sort());
      for (const value of Object.values(payload)) {
        expect(value).not.toBeUndefined();
      }
    }

    it('emits exactly the keys the bulk writers require', () => {
      const plan = runPlan({
        dto: {
          employees: [
            { payrollId: 'p1', grossPay: 100_000, note: ' rebuilt ' },
          ],
        },
        expenseByPayrollId: new Map([
          [
            'p1',
            {
              id: 'exp1',
              totalAmount: 90_000,
              paymentDue: 90_000,
              paymentStatus: 'due',
            },
          ],
        ]),
      });
      const row = plan.rows[0];
      expect(row.payrollChanged).toBe(true);
      expect(row.invoice?.changed).toBe(true);
      expect(row.expense?.changed).toBe(true);

      expectCompletePayload(
        { id: row.id, ...row.target },
        BULK_PAYLOAD_KEYS.payroll,
      );
      expectCompletePayload(
        { id: row.invoice!.id, ...row.invoice!.target },
        BULK_PAYLOAD_KEYS.invoice,
      );
      expectCompletePayload(
        { id: row.expense!.id, ...row.expense!.target },
        BULK_PAYLOAD_KEYS.expense,
      );
    });

    it('keeps cleared notes as explicit nulls, never undefined', () => {
      const plan = runPlan({
        payrolls: [payroll({ note: 'old' })],
        invoices: [invoice({ notes: 'old' })],
        dto: {
          employees: [{ payrollId: 'p1', grossPay: 100_000, note: '  ' }],
        },
      });
      const row = plan.rows[0];
      expect(row.target.note).toBeNull();
      expect(Object.hasOwn(row.target, 'note')).toBe(true);
      expect(row.invoice!.target.notes).toBeNull();
    });
  });

  describe('linked records', () => {
    it('flags payrolls that still need an invoice materialised', () => {
      const plan = runPlan({
        invoices: [],
        dto: { employees: [{ payrollId: 'p1', grossPay: 100_000 }] },
      });
      expect(plan.rows[0].invoice).toBeNull();
      expect(plan.rows[0].payrollChanged).toBe(false);
    });

    it('re-derives the wage expense when one exists', () => {
      const plan = runPlan({
        expenseByPayrollId: new Map([
          [
            'p1',
            {
              id: 'exp1',
              totalAmount: 100_000,
              paymentDue: 100_000,
              paymentStatus: 'due',
            },
          ],
        ]),
        dto: { employees: [{ payrollId: 'p1', grossPay: 90_000 }] },
      });
      expect(plan.rows[0].expense).toEqual({
        id: 'exp1',
        changed: true,
        target: {
          totalAmount: 90_000,
          paymentDue: 90_000,
          paymentStatus: 'due',
        },
      });
    });

    it('caps the expense payment due at zero once settled', () => {
      const plan = runPlan({
        invoices: [invoice({ payments: [{ amount: 100_000 }] })],
        expenseByPayrollId: new Map([
          [
            'p1',
            {
              id: 'exp1',
              totalAmount: 100_000,
              paymentDue: 0,
              paymentStatus: 'paid',
            },
          ],
        ]),
        dto: { employees: [{ payrollId: 'p1', grossPay: 100_000 }] },
      });
      expect(plan.rows[0].expense).toEqual({
        id: 'exp1',
        changed: false,
        target: { totalAmount: 100_000, paymentDue: 0, paymentStatus: 'paid' },
      });
    });

    it('ignores expenses linked to other payrolls', () => {
      const plan = runPlan({
        expenseByPayrollId: new Map([
          [
            'someone-else',
            {
              id: 'exp2',
              totalAmount: 1,
              paymentDue: 1,
              paymentStatus: 'due',
            },
          ],
        ]),
        dto: { employees: [{ payrollId: 'p1', grossPay: 100_000 }] },
      });
      expect(plan.rows[0].expense).toBeNull();
    });
  });
});
