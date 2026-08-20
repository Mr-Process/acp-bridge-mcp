import {
  LifecycleViolation,
  createOperation,
  digestInput,
  findOperationByIdempotency,
  storeOperation,
  transitionOperation,
} from "./lifecycle.js";

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  const traceId = "trc_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const operation = createOperation({
    traceId,
    idempotencyKey: "client-request-001",
    action: "fund_escrow",
    environment: "testnet",
    policyVersion: "policy-1",
    jobId: "job-1",
    inputDigest: await digestInput({ job: "job-1", amount: 5 }),
    now: new Date("2026-08-20T00:00:00.000Z"),
  });

  expect(operation.status === "requested", "New operation must be requested.");
  const awaitingApproval = transitionOperation(operation, "awaiting_approval", { now: new Date("2026-08-20T00:01:00.000Z") });
  const submitted = transitionOperation(awaitingApproval, "submitted");
  const confirmed = transitionOperation(submitted, "confirmed", { externalReference: "0xtest" });
  expect(confirmed.status === "confirmed", "Submitted operation must confirm.");
  expect(confirmed.external_reference === "0xtest", "External reference must be retained.");

  let invalidTransitionRejected = false;
  try { transitionOperation(operation, "confirmed"); } catch (error) { invalidTransitionRejected = error instanceof LifecycleViolation; }
  expect(invalidTransitionRejected, "Invalid transition must be rejected.");

  const operations = storeOperation({}, operation, 1);
  expect(findOperationByIdempotency(operations, "fund_escrow", "client-request-001")?.operation_id === operation.operation_id, "Idempotency lookup must find the stored operation.");
  expect(/^sha256:[a-f0-9]{64}$/.test(operation.input_digest), "Input digest must be a SHA-256 digest.");

  let invalidTraceRejected = false;
  try {
    createOperation({ traceId: "bad", idempotencyKey: "client-request-001", action: "fund_escrow", environment: "testnet", inputDigest: "sha256:test" });
  } catch (error) { invalidTraceRejected = error instanceof LifecycleViolation; }
  expect(invalidTraceRejected, "Invalid trace ID must be rejected.");
  console.log("PASS: ACP lifecycle tests completed");
}

void main();
