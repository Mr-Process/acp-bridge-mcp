# Cross-Project Integration Foundation

This bridge is the canonical home for the first version of the shared agent-operation contract. It connects `mcp-validator`, `acp-bridge-mcp`, and `agent-decision-log` without granting a validated capability authority to execute a consequential action.

## End-to-End Contract

```text
Capability discovery and bounded validation
  → capability-evidence artifact with trace_id
  → policy evaluation and ACP request with same trace_id
  → action-bound approval and idempotency key
  → ACP lifecycle record
  → decision-log events with the same trace_id
  → per-trace timeline and exception queue
```

Every cross-service participant uses `operation-envelope/v1` semantics:

| Field | Requirement |
|---|---|
| `trace_id` | Starts with `trc_`; create it at the user-intent boundary and preserve it across all services. |
| `operation_id` | Starts with `op_`; assigned by the ACP bridge for one stateful external operation. |
| `idempotency_key` | Required for each ACP action. Reuse it only when retrying the identical action. |
| `risk_tier` | The validator labels evidence; downstream policy decides whether execution is allowed. |
| `policy_version` | Identifies the operator policy used to evaluate a consequential action. |
| `input_digest` | SHA-256 digest of canonical action input; do not put credentials or private payloads in trace context. |

## Recommended Integration Flow

### 1. Validate the MCP Capability

Run the validator against an approved target. It generates a trace ID by default or accepts a caller-provided one. Persist the capability-evidence JSON from `--write-evidence`; it contains target identity, schema fingerprints, test policy, freshness, and a report digest.

```bash
npx mcp-validate https://example.test/mcp \
  --trace-id trc_01ARZ3NDEKTSV4RRFFQ69G5FAV \
  --environment staging \
  --risk-tier external_write \
  --write-evidence capability-evidence.json
```

Evidence is advisory. A policy gate must verify the target, tool, risk tier, schema fingerprint, and expiration before allowing the next step.

### 2. Request the ACP Action

Send the same trace ID and a stable idempotency key to an ACP tool. Do not derive the idempotency key from a timestamp or model output. For repeated user clicks or network retries of the same action, reuse the same key.

```json
{
  "jobId": "job-123",
  "amount": 25,
  "traceId": "trc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  "idempotencyKey": "client-request-20260820-001"
}
```

The bridge persists bounded operation history and returns the operation ID and status. A repeated request with the same action and idempotency key returns the existing record rather than triggering a duplicate action.

### 3. Record Lifecycle Events

Log lifecycle events in `agent-decision-log` with the trace ID. Include a redacted status in metadata; never include approval codes, private keys, tokens, or raw external error payloads.

```json
{
  "agent_id": "acp-operator",
  "session_id": "session-42",
  "trace_id": "trc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  "tool_name": "acp_fund_escrow",
  "result_status": "success",
  "metadata": {
    "operation_id": "op_...",
    "operation_status": "submitted"
  }
}
```

### 4. Investigate and Reconcile

Use `acp_get_operation` to retrieve the bridge’s bounded record, then request the agent-specific timeline from:

```text
GET /traces/{trace_id}?agent_id={agent_id}
GET /exceptions?agent_id={agent_id}
```

An `ambiguous` operation is intentionally not a failure to retry automatically. Reconcile it against the external ACP state first, record the reconciliation event under the same trace, and only then consider a new action.

## Integration Test Scenario

1. Run a discovery-only validator scan with a generated trace and write the evidence artifact.
2. Verify the evidence records `discovered_only` and does not authorize execution by itself.
3. Use a testnet ACP action with the same trace and a fresh idempotency key.
4. Repeat the same request and verify the bridge returns the same operation instead of resubmitting.
5. Submit a decision-log event with the trace ID and query its timeline.
6. Force a safe test failure or timeout and verify it appears in `/exceptions` for the selected agent shard.
7. For any externally uncertain state, verify the ACP operation is `ambiguous` and the reserve remains held until reconciliation.
