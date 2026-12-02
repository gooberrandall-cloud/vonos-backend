import { Prisma } from '@prisma/client';

/**
 * Bulk writers for the payroll-group edit — one UPDATE per table instead of
 * one per row.
 *
 * `jsonb_to_recordset` turns a single JSON payload into rows, so saving a
 * 117-row department costs three round trips instead of ~350. The payload
 * travels as one bound parameter (never interpolated into the SQL), and every
 * statement is pinned to the tenant and to live rows — the same guards the
 * Prisma model API applies via the tenant-scoping / soft-delete extensions,
 * which raw SQL would otherwise bypass.
 *
 * `updatedAt` is set explicitly because raw SQL skips Prisma's `@updatedAt`.
 *
 * Contract: a payload row MUST carry every key below. A key that is merely
 * missing (rather than misnamed) would come back as SQL NULL and quietly
 * blank the column, so `assertCompletePayload` fails loudly instead.
 */

type ColumnSpec = { column: string; key: string; type: 'text' | 'numeric' };

type BulkRow = Record<string, string | number | null | undefined>;

const PAYROLL_COLUMNS: ColumnSpec[] = [
  { column: '"grossPay"', key: 'grossPay', type: 'numeric' },
  { column: '"totalAllowance"', key: 'totalAllowance', type: 'numeric' },
  { column: '"totalDeduction"', key: 'totalDeduction', type: 'numeric' },
  { column: '"netPay"', key: 'netPay', type: 'numeric' },
  { column: '"note"', key: 'note', type: 'text' },
  { column: '"status"', key: 'status', type: 'text' },
  { column: '"paymentStatus"', key: 'paymentStatus', type: 'text' },
];

const INVOICE_COLUMNS: ColumnSpec[] = [
  { column: '"total"', key: 'total', type: 'numeric' },
  { column: '"subtotal"', key: 'subtotal', type: 'numeric' },
  { column: '"notes"', key: 'notes', type: 'text' },
  { column: '"contactName"', key: 'contactName', type: 'text' },
  { column: '"employeeRecordId"', key: 'employeeRecordId', type: 'text' },
  { column: '"status"', key: 'status', type: 'text' },
  { column: '"paymentStatus"', key: 'paymentStatus', type: 'text' },
];

const EXPENSE_COLUMNS: ColumnSpec[] = [
  { column: '"totalAmount"', key: 'totalAmount', type: 'numeric' },
  { column: '"paymentDue"', key: 'paymentDue', type: 'numeric' },
  { column: '"paymentStatus"', key: 'paymentStatus', type: 'text' },
];

/**
 * Keys each table's payload must carry (plus `id`). Asserted against the
 * planner's output so the two sides cannot drift apart unnoticed.
 */
export const BULK_PAYLOAD_KEYS = {
  payroll: ['id', ...PAYROLL_COLUMNS.map((c) => c.key)],
  invoice: ['id', ...INVOICE_COLUMNS.map((c) => c.key)],
  expense: ['id', ...EXPENSE_COLUMNS.map((c) => c.key)],
} as const;

function assertCompletePayload(
  table: string,
  columns: ColumnSpec[],
  rows: BulkRow[],
): void {
  const required = ['id', ...columns.map((c) => c.key)];
  for (const row of rows) {
    for (const key of required) {
      if (row[key] === undefined) {
        throw new Error(
          `Bulk update ${table}: payload for "${String(row.id ?? '?')}" is missing "${key}"`,
        );
      }
    }
  }
}

async function bulkUpdateById(
  db: Prisma.TransactionClient,
  tenantId: string,
  table: '"Payroll"' | '"Invoice"' | '"Expense"',
  columns: ColumnSpec[],
  rows: BulkRow[],
): Promise<number> {
  if (rows.length === 0) return 0;
  assertCompletePayload(table, columns, rows);

  const setSql = columns.map((c) => `${c.column} = v.${c.column}`).join(', ');
  const recordSql = [
    'id text',
    ...columns.map((c) => `${c.column} ${c.type}`),
  ].join(', ');
  return db.$executeRaw(
    Prisma.sql`
      UPDATE ${Prisma.raw(table)} AS t
      SET ${Prisma.raw(setSql)},
          "updatedAt" = NOW()
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS v(${Prisma.raw(recordSql)})
      WHERE t."id" = v.id
        AND t."tenantId" = ${tenantId}
        AND t."deletedAt" IS NULL`,
  );
}

export function bulkUpdatePayrolls(
  db: Prisma.TransactionClient,
  tenantId: string,
  rows: BulkRow[],
): Promise<number> {
  return bulkUpdateById(db, tenantId, '"Payroll"', PAYROLL_COLUMNS, rows);
}

export function bulkUpdateInvoices(
  db: Prisma.TransactionClient,
  tenantId: string,
  rows: BulkRow[],
): Promise<number> {
  return bulkUpdateById(db, tenantId, '"Invoice"', INVOICE_COLUMNS, rows);
}

export function bulkUpdateExpenses(
  db: Prisma.TransactionClient,
  tenantId: string,
  rows: BulkRow[],
): Promise<number> {
  return bulkUpdateById(db, tenantId, '"Expense"', EXPENSE_COLUMNS, rows);
}
