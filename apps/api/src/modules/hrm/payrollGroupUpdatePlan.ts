import { BadRequestException } from '@nestjs/common';
import { toNumber } from '../../common/utils/serializers';

/**
 * Planning half of `PUT payroll-groups/:id/payrolls` — kept pure so the rules
 * are unit-testable without a database.
 *
 * The endpoint used to validate and write one payroll at a time (~13 queries
 * per row), so a 117-row department needed ~1,500 round trips ≈ 50s. Here the
 * whole group is validated and diffed in memory against batched reads, which
 * lets the caller issue a single UPDATE per table.
 *
 * Every rule mirrors the old per-row flow exactly — error strings included —
 * so only the number of round trips changes, never the behaviour.
 */

type Money = number | { toString(): string };

export type PayrollGroupEmployeeInput = {
  payrollId?: string;
  grossPay?: number;
  totalAllowance?: number;
  totalDeduction?: number;
  note?: string;
};

/** Values a payroll row should hold after the payload is applied. */
export type PayrollRowTarget = {
  grossPay: number;
  totalAllowance: number;
  totalDeduction: number;
  netPay: number;
  note: string | null;
  status: string;
  paymentStatus: string;
};

export type PlannedInvoice = {
  id: string;
  changed: boolean;
  target: {
    total: number;
    subtotal: number;
    notes: string | null;
    contactName: string | null;
    employeeRecordId: string | null;
    status: string;
    paymentStatus: string;
  };
};

export type PlannedExpense = {
  id: string;
  changed: boolean;
  target: {
    totalAmount: number;
    paymentDue: number;
    paymentStatus: string;
  };
};

export type PlannedPayrollRow = {
  id: string;
  employeeName: string;
  employeeRecordId: string | null;
  payrollMonth: Date;
  target: PayrollRowTarget;
  /** The payroll row itself needs writing. */
  payrollChanged: boolean;
  /** `null` means no live invoice — the caller must materialise one. */
  invoice: PlannedInvoice | null;
  /** `null` means no linked wage expense — nothing to re-sync. */
  expense: PlannedExpense | null;
};

export type PayrollGroupUpdatePlan = {
  /** Only the header fields that actually changed (empty object = no write). */
  groupPatch: {
    name?: string;
    locationCode?: string | null;
    status?: string;
  };
  rows: PlannedPayrollRow[];
};

export type PayrollGroupUpdatePlanInput = {
  group: {
    name: string;
    locationCode: string | null;
    status: string;
  };
  dto: {
    name?: string;
    /** Null-tolerant: the old flow used `?.` here, and raw JSON can send null. */
    locationCode?: string | null;
    status?: string;
    employees: PayrollGroupEmployeeInput[];
  };
  payrolls: Array<{
    id: string;
    employeeName: string;
    employeeRecordId: string | null;
    payrollMonth: Date;
    grossPay: Money;
    totalAllowance: Money;
    totalDeduction: Money;
    netPay: Money;
    note: string | null;
    status: string;
    paymentStatus: string;
  }>;
  invoices: Array<{
    id: string;
    payrollId: string | null;
    total: Money;
    subtotal: Money | null;
    notes: string | null;
    contactName: string | null;
    employeeRecordId: string | null;
    status: string;
    paymentStatus: string | null;
    payments: Array<{ amount: Money }>;
  }>;
  expenseByPayrollId: ReadonlyMap<
    string,
    {
      id: string;
      totalAmount: Money;
      paymentDue: Money;
      paymentStatus: string;
    }
  >;
};

/** Kobo-accurate rounding, matching the paid-to-date guard it feeds. */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function planPayrollGroupUpdate(
  input: PayrollGroupUpdatePlanInput,
): PayrollGroupUpdatePlan {
  const { group, dto } = input;

  const payrollsById = new Map(input.payrolls.map((row) => [row.id, row]));
  const invoicesByPayrollId = new Map(
    input.invoices
      .filter((invoice) => invoice.payrollId)
      .map((invoice) => [invoice.payrollId as string, invoice]),
  );

  // Header: write only what the payload actually changes.
  const groupPatch: PayrollGroupUpdatePlan['groupPatch'] = {};
  if (dto.name !== undefined && dto.name.trim() !== group.name) {
    groupPatch.name = dto.name.trim();
  }
  if (dto.locationCode !== undefined) {
    const locationCode = dto.locationCode?.trim() || null;
    if (locationCode !== (group.locationCode ?? null)) {
      groupPatch.locationCode = locationCode;
    }
  }
  if (dto.status !== undefined && dto.status !== group.status) {
    groupPatch.status = dto.status;
  }

  const rows: PlannedPayrollRow[] = [];

  for (const emp of dto.employees) {
    const payrollId = emp.payrollId?.trim();
    if (!payrollId) continue;

    const existing = payrollsById.get(payrollId);
    if (!existing) {
      throw new BadRequestException(`Payroll ${payrollId} not found in group`);
    }

    const allowance = emp.totalAllowance ?? toNumber(existing.totalAllowance);
    const deduction = emp.totalDeduction ?? toNumber(existing.totalDeduction);
    const grossPay = emp.grossPay ?? toNumber(existing.grossPay);
    if (grossPay < 0 || allowance < 0 || deduction < 0) {
      throw new BadRequestException(
        `Payroll amounts must be non-negative for ${existing.employeeName}`,
      );
    }
    const netPay = grossPay + allowance - deduction;
    if (netPay < 0) {
      throw new BadRequestException(
        `Net pay cannot be negative for ${existing.employeeName}`,
      );
    }

    // Money already out there caps how low net pay may go.
    const invoice = invoicesByPayrollId.get(payrollId) ?? null;
    const paidToDate = invoice
      ? round2(
          invoice.payments.reduce(
            (sum, payment) => sum + toNumber(payment.amount),
            0,
          ),
        )
      : 0;
    if (netPay < paidToDate - 0.01) {
      throw new BadRequestException(
        `Net pay cannot be less than the ${paidToDate} already paid to ${existing.employeeName}`,
      );
    }

    const paymentStatus =
      netPay - paidToDate <= 0.01
        ? 'paid'
        : paidToDate > 0.005
          ? 'partial'
          : 'due';
    const note =
      emp.note !== undefined ? emp.note?.trim() || null : existing.note;
    // A settled row always reads "paid"; otherwise a finalised group wins and
    // anything else keeps its current status.
    const status =
      paymentStatus === 'paid'
        ? 'paid'
        : dto.status === 'final'
          ? 'final'
          : existing.status;

    const target: PayrollRowTarget = {
      grossPay,
      totalAllowance: allowance,
      totalDeduction: deduction,
      netPay,
      note,
      status,
      paymentStatus,
    };

    const payrollChanged =
      toNumber(existing.grossPay) !== grossPay ||
      toNumber(existing.totalAllowance) !== allowance ||
      toNumber(existing.totalDeduction) !== deduction ||
      toNumber(existing.netPay) !== netPay ||
      (existing.note ?? null) !== note ||
      existing.status !== status ||
      existing.paymentStatus !== paymentStatus;

    let plannedInvoice: PlannedInvoice | null = null;
    if (invoice) {
      const invoiceTarget = {
        total: netPay,
        subtotal: grossPay,
        notes: note,
        contactName: existing.employeeName,
        employeeRecordId: existing.employeeRecordId,
        status,
        paymentStatus,
      };
      plannedInvoice = {
        id: invoice.id,
        changed:
          toNumber(invoice.total) !== netPay ||
          // A null subtotal is rewritten the way the old flow did (it always
          // wrote the value), so "null vs 0" counts as a change.
          invoice.subtotal === null ||
          toNumber(invoice.subtotal) !== grossPay ||
          (invoice.notes ?? null) !== note ||
          (invoice.contactName ?? null) !== existing.employeeName ||
          (invoice.employeeRecordId ?? null) !== existing.employeeRecordId ||
          invoice.status !== status ||
          (invoice.paymentStatus ?? null) !== paymentStatus,
        target: invoiceTarget,
      };
    }

    let plannedExpense: PlannedExpense | null = null;
    const expense = input.expenseByPayrollId.get(payrollId);
    if (expense) {
      const paymentDue = Math.max(0, round2(netPay - paidToDate));
      plannedExpense = {
        id: expense.id,
        changed:
          toNumber(expense.totalAmount) !== netPay ||
          toNumber(expense.paymentDue) !== paymentDue ||
          expense.paymentStatus !== paymentStatus,
        target: { totalAmount: netPay, paymentDue, paymentStatus },
      };
    }

    rows.push({
      id: payrollId,
      employeeName: existing.employeeName,
      employeeRecordId: existing.employeeRecordId,
      payrollMonth: existing.payrollMonth,
      target,
      payrollChanged,
      invoice: plannedInvoice,
      expense: plannedExpense,
    });
  }

  return { groupPatch, rows };
}
