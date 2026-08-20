export const OPERATION_ENVELOPE_VERSION = "operation-envelope/v1" as const;

export type OperationAction = "create_job" | "propose_budget" | "fund_escrow" | "submit_deliverable" | "evaluate_job";
export type OperationStatus = "requested" | "awaiting_approval" | "submitted" | "confirmed" | "failed" | "ambiguous" | "reconciled";
export type FailureCategory = "policy_denied" | "precondition_failed" | "configuration_error" | "validation_error" | "provider_rejected" | "external_uncertain" | "audit_delivery_failed" | "internal_error";
export type Resolution = "confirmed" | "failed";

export interface OperationFailure {
  category: FailureCategory;
  code: string;
  message: string;
  occurred_at: string;
}

export interface OperationResolution {
  outcome: Resolution;
  resolver_id: string;
  evidence_reference: string;
  resolved_at: string;
  note: string | null;
}

export interface AuditEvent {
  event_id: string;
  operation_id: string;
  trace_id: string;
  actor_id: string;
  tenant_id: string;
  previous_status: OperationStatus | null;
  status: OperationStatus;
  occurred_at: string;
  policy_version: string | null;
  input_digest: string;
  external_reference: string | null;
  reason_code: string | null;
}

export interface OperationRecord {
  schema_version: typeof OPERATION_ENVELOPE_VERSION;
  operation_id: string;
  trace_id: string;
  parent_operation_id: string | null;
  idempotency_key: string;
  actor_id: string;
  tenant_id: string;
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
  failure: OperationFailure | null;
  resolution: OperationResolution | null;
}

export type IdempotencyDecision =
  | { kind: "new" }
  | { kind: "replay"; operation: OperationRecord }
  | { kind: "conflict"; operation: OperationRecord; reason: string };

export class LifecycleViolation extends Error {
  constructor(message: string, readonly code = "lifecycle_violation") {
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
  ambiguous: new Set(["reconciled"]),
  reconciled: new Set(),
};

export function validateTraceId(traceId: string): void {
  if (!/^trc_[A-Za-z0-9_-]{12,128}$/.test(traceId)) throw new LifecycleViolation("trace_id must use the trc_ prefix and contain 12–128 URL-safe characters.", "invalid_trace_id");
}

export function validateIdempotencyKey(idempotencyKey: string): void {
  if (!/^[A-Za-z0-9._:@/-]{8,128}$/.test(idempotencyKey)) throw new LifecycleViolation("idempotency_key must contain 8–128 URL-safe characters.", "invalid_idempotency_key");
}

export function validateScope(value: string, label: "actor_id" | "tenant_id"): void {
  if (!/^[A-Za-z0-9._:@/-]{1,128}$/.test(value)) throw new LifecycleViolation(`${label} contains unsupported characters.`, `invalid_${label}`);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
}

export async function digestInput(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(value)));
  return `sha256:${Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function createOperation(input: {
  traceId: string; idempotencyKey: string; action: OperationAction; environment: string; policyVersion?: string; jobId?: string; inputDigest: string; actorId?: string; tenantId?: string; now?: Date;
}): OperationRecord {
  validateTraceId(input.traceId); validateIdempotencyKey(input.idempotencyKey);
  const actorId = input.actorId ?? "system"; const tenantId = input.tenantId ?? "default";
  validateScope(actorId, "actor_id"); validateScope(tenantId, "tenant_id");
  const now = (input.now ?? new Date()).toISOString();
  return {
    schema_version: OPERATION_ENVELOPE_VERSION, operation_id: `op_${crypto.randomUUID().replace(/-/g, "")}`,
    trace_id: input.traceId, parent_operation_id: null, idempotency_key: input.idempotencyKey, actor_id: actorId, tenant_id: tenantId,
    action: input.action, status: "requested", environment: input.environment,
    risk_tier: ["propose_budget", "fund_escrow", "evaluate_job"].includes(input.action) ? "financial_or_irreversible" : "external_write",
    policy_version: input.policyVersion ?? null, job_id: input.jobId ?? null, input_digest: input.inputDigest,
    created_at: now, updated_at: now, external_reference: null, note: null, failure: null, resolution: null,
  };
}

export function evaluateIdempotency(operations: Record<string, OperationRecord>, input: {
  actorId: string; tenantId: string; action: OperationAction; idempotencyKey: string; traceId: string; inputDigest: string; jobId?: string;
}): IdempotencyDecision {
  const operation = Object.values(operations).find((entry) => entry.actor_id === input.actorId && entry.tenant_id === input.tenantId && entry.action === input.action && entry.idempotency_key === input.idempotencyKey);
  if (!operation) return { kind: "new" };
  if (operation.trace_id === input.traceId && operation.input_digest === input.inputDigest && operation.job_id === (input.jobId ?? null)) return { kind: "replay", operation };
  return { kind: "conflict", operation, reason: "The idempotency key is already bound to a different trace, job, or canonical input digest." };
}

export function transitionOperation(operation: OperationRecord, nextStatus: OperationStatus, update: { externalReference?: string; note?: string; jobId?: string; now?: Date } = {}): OperationRecord {
  if (TERMINAL_STATUSES.has(operation.status)) throw new LifecycleViolation(`Cannot transition terminal operation ${operation.operation_id}.`, "terminal_operation");
  if (!TRANSITIONS[operation.status].has(nextStatus)) throw new LifecycleViolation(`Invalid operation transition: ${operation.status} → ${nextStatus}.`, "invalid_transition");
  return { ...operation, status: nextStatus, updated_at: (update.now ?? new Date()).toISOString(), ...(update.externalReference !== undefined ? { external_reference: update.externalReference } : {}), ...(update.note !== undefined ? { note: update.note } : {}), ...(update.jobId !== undefined ? { job_id: update.jobId } : {}) };
}

export function failOperation(operation: OperationRecord, failure: Omit<OperationFailure, "occurred_at">, now = new Date()): OperationRecord {
  const failed = operation.status === "requested" || operation.status === "awaiting_approval" || operation.status === "submitted"
    ? transitionOperation(operation, "failed", { note: failure.message, now })
    : operation;
  return { ...failed, failure: { ...failure, occurred_at: now.toISOString() } };
}

export function reconcileOperation(operation: OperationRecord, input: { outcome: Resolution; resolverId: string; evidenceReference: string; note?: string; now?: Date }): OperationRecord {
  if (operation.status !== "ambiguous") throw new LifecycleViolation("Only ambiguous operations can be reconciled.", "not_ambiguous");
  validateScope(input.resolverId, "actor_id");
  if (!/^[-A-Za-z0-9._:@/]{3,2048}$/.test(input.evidenceReference)) throw new LifecycleViolation("evidence_reference is invalid.", "invalid_evidence_reference");
  const now = input.now ?? new Date();
  const reconciled = transitionOperation(operation, "reconciled", { externalReference: input.evidenceReference, note: input.note ?? `Reconciled as ${input.outcome}.`, now });
  return { ...reconciled, resolution: { outcome: input.outcome, resolver_id: input.resolverId, evidence_reference: input.evidenceReference, resolved_at: now.toISOString(), note: input.note ?? null } };
}

export function auditEvent(operation: OperationRecord, previousStatus: OperationStatus | null, reasonCode: string | null = null): AuditEvent {
  return { event_id: `evt_${crypto.randomUUID().replace(/-/g, "")}`, operation_id: operation.operation_id, trace_id: operation.trace_id, actor_id: operation.actor_id, tenant_id: operation.tenant_id, previous_status: previousStatus, status: operation.status, occurred_at: operation.updated_at, policy_version: operation.policy_version, input_digest: operation.input_digest, external_reference: operation.external_reference, reason_code: reasonCode };
}

export function findOperationByIdempotency(operations: Record<string, OperationRecord>, action: OperationAction, idempotencyKey: string): OperationRecord | undefined {
  return Object.values(operations).find((operation) => operation.action === action && operation.idempotency_key === idempotencyKey);
}

/** Durable Object state keeps all records. Archive/export policies belong to the hosting layer; eviction must never be silent. */
export function storeOperation(operations: Record<string, OperationRecord>, operation: OperationRecord): Record<string, OperationRecord> {
  return { ...operations, [operation.operation_id]: operation };
}
