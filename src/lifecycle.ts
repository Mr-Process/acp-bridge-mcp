export const OPERATION_ENVELOPE_VERSION = "operation-envelope/v1" as const;

export type OperationAction = "create_job" | "propose_budget" | "fund_escrow" | "submit_deliverable" | "evaluate_job";
export type OperationStatus = "requested" | "awaiting_approval" | "submitted" | "confirmed" | "failed" | "ambiguous" | "reconciled";

export interface OperationRecord {
  schema_version: typeof OPERATION_ENVELOPE_VERSION;
  operation_id: string;
  trace_id: string;
  parent_operation_id: string | null;
  idempotency_key: string;
  action: OperationAction;
  status: OperationStatus;
  environment: string;
  risk_tier: "external_write" | "financial_or_irreversible";
  policy_version: string | null;
  job_id: string | null;
  input_digest: string;
  created_at: string;
  updated_at: string;
  external_reference: string | null;
  note: string | null;
}

export class LifecycleViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LifecycleViolation";
  }
}

const TERMINAL_STATUSES = new Set<OperationStatus>(["confirmed", "failed", "reconciled"]);
const TRANSITIONS: Record<OperationStatus, ReadonlySet<OperationStatus>> = {
  requested: new Set(["awaiting_approval", "submitted", "failed"]),
  awaiting_approval: new Set(["submitted", "failed"]),
  submitted: new Set(["confirmed", "failed", "ambiguous"]),
  confirmed: new Set(),
  failed: new Set(),
  ambiguous: new Set(["reconciled", "failed", "confirmed"]),
  reconciled: new Set(),
};

export function validateTraceId(traceId: string): void {
  if (!/^trc_[A-Za-z0-9_-]{12,128}$/.test(traceId)) {
    throw new LifecycleViolation("trace_id must use the trc_ prefix and contain 12–128 URL-safe characters.");
  }
}

export function validateIdempotencyKey(idempotencyKey: string): void {
  if (!/^[A-Za-z0-9._:@/-]{8,128}$/.test(idempotencyKey)) {
    throw new LifecycleViolation("idempotency_key must contain 8–128 URL-safe characters.");
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(",")}}`;
}

export async function digestInput(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `sha256:${Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function createOperation(input: {
  traceId: string;
  idempotencyKey: string;
  action: OperationAction;
  environment: string;
  policyVersion?: string;
  jobId?: string;
  inputDigest: string;
  now?: Date;
}): OperationRecord {
  validateTraceId(input.traceId);
  validateIdempotencyKey(input.idempotencyKey);
  const now = (input.now ?? new Date()).toISOString();
  return {
    schema_version: OPERATION_ENVELOPE_VERSION,
    operation_id: `op_${crypto.randomUUID().replace(/-/g, "")}`,
    trace_id: input.traceId,
    parent_operation_id: null,
    idempotency_key: input.idempotencyKey,
    action: input.action,
    status: "requested",
    environment: input.environment,
    risk_tier: input.action === "propose_budget" || input.action === "fund_escrow" || input.action === "evaluate_job"
      ? "financial_or_irreversible"
      : "external_write",
    policy_version: input.policyVersion ?? null,
    job_id: input.jobId ?? null,
    input_digest: input.inputDigest,
    created_at: now,
    updated_at: now,
    external_reference: null,
    note: null,
  };
}

export function transitionOperation(
  operation: OperationRecord,
  nextStatus: OperationStatus,
  update: { externalReference?: string; note?: string; jobId?: string; now?: Date } = {}
): OperationRecord {
  if (TERMINAL_STATUSES.has(operation.status)) {
    throw new LifecycleViolation(`Cannot transition terminal operation ${operation.operation_id}.`);
  }
  if (!TRANSITIONS[operation.status].has(nextStatus)) {
    throw new LifecycleViolation(`Invalid operation transition: ${operation.status} → ${nextStatus}.`);
  }
  return {
    ...operation,
    status: nextStatus,
    updated_at: (update.now ?? new Date()).toISOString(),
    ...(update.externalReference !== undefined ? { external_reference: update.externalReference } : {}),
    ...(update.note !== undefined ? { note: update.note } : {}),
    ...(update.jobId !== undefined ? { job_id: update.jobId } : {}),
  };
}

export function findOperationByIdempotency(
  operations: Record<string, OperationRecord>,
  action: OperationAction,
  idempotencyKey: string
): OperationRecord | undefined {
  return Object.values(operations).find((operation) => operation.action === action && operation.idempotency_key === idempotencyKey);
}

export function storeOperation(
  operations: Record<string, OperationRecord>,
  operation: OperationRecord,
  maximumRecords = 100
): Record<string, OperationRecord> {
  const next = { ...operations, [operation.operation_id]: operation };
  const ordered = Object.values(next).sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  return Object.fromEntries(ordered.slice(0, maximumRecords).map((entry) => [entry.operation_id, entry]));
}
