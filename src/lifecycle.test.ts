import {
  LifecycleViolation,
  auditEvent,
  createOperation,
  digestInput,
  evaluateIdempotency,
  failOperation,
  reconcileOperation,
  storeOperation,
  transitionOperation,
} from "./lifecycle.js";

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  const traceId = "trc_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const payload = { job: "job-1", amount: 5 };
  const digest = await digestInput(payload);
  const operation = createOperation({
    traceId, idempotencyKey: "client-request-001", action: "fund_escrow", environment: "testnet", policyVersion: "policy-1",
    jobId: "job-1", inputDigest: digest, actorId: "operator-1", tenantId: "tenant-1", now: new Date("2026-08-20T00:00:00.000Z"),
  });

  expect(operation.status === "requested", "New operation must be requested.");
  const same = evaluateIdempotency({ [operation.operation_id]: operation }, {
    actorId: "operator-1", tenantId: "tenant-1", action: "fund_escrow", idempotencyKey: "client-request-001", traceId, inputDigest: digest, jobId: "job-1",
  });
  expect(same.kind === "replay", "An identical scoped retry must replay.");
  const changedTrace = evaluateIdempotency({ [operation.operation_id]: operation }, {
    actorId: "operator-1", tenantId: "tenant-1", action: "fund_escrow", idempotencyKey: "client-request-001", traceId: "trc_02ARZ3NDEKTSV4RRFFQ69G5FAV", inputDigest: digest, jobId: "job-1",
  });
  expect(changedTrace.kind === "conflict", "A changed trace must conflict rather than replay.");
  const changedActor = evaluateIdempotency({ [operation.operation_id]: operation }, {
    actorId: "operator-2", tenantId: "tenant-1", action: "fund_escrow", idempotencyKey: "client-request-001", traceId, inputDigest: digest, jobId: "job-1",
  });
  expect(changedActor.kind === "new", "A different actor scope must not see another actor's idempotency key.");

  const awaiting = transitionOperation(operation, "awaiting_approval");
  const denied = failOperation(awaiting, { category: "policy_denied", code: "approval_denied", message: "Approval was denied." });
  expect(denied.status === "failed" && denied.failure?.code === "approval_denied", "Approval denial must be a structured failure.");

  const submitted = transitionOperation(awaiting, "submitted");
  const ambiguous = transitionOperation(submitted, "ambiguous", { note: "External response was uncertain." });
  const reconciled = reconcileOperation(ambiguous, { outcome: "confirmed", resolverId: "operator-1", evidenceReference: "receipt/testnet-42", note: "Receipt confirmed by operator." });
  expect(reconciled.status === "reconciled" && reconciled.resolution?.outcome === "confirmed", "Ambiguity must resolve only with proof-bearing reconciliation.");
  const event = auditEvent(reconciled, "ambiguous", "reconciled_confirmed");
  expect(event.operation_id === operation.operation_id && event.trace_id === traceId, "Audit event must preserve operation and trace correlation.");

  const records = storeOperation({}, operation);
  for (let index = 0; index < 150; index += 1) {
    const extra = createOperation({ traceId, idempotencyKey: `client-extra-${String(index).padStart(3, "0")}`, action: "submit_deliverable", environment: "testnet", inputDigest: digest, actorId: "operator-1", tenantId: "tenant-1" });
    Object.assign(records, storeOperation(records, extra));
  }
  expect(Object.keys(records).length === 151, "Durable record storage must not silently evict operation history.");

  let invalidTransitionRejected = false;
  try { transitionOperation(operation, "confirmed"); } catch (error) { invalidTransitionRejected = error instanceof LifecycleViolation; }
  expect(invalidTransitionRejected, "Invalid transition must be rejected.");
  console.log("PASS: ACP remediation lifecycle tests completed");
}

void main();
