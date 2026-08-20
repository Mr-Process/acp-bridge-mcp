# ACP Exception and Trace Remediation

This release hardens the bridge against unsafe retry reuse, uncorrelated failures, unreconciled external uncertainty, incomplete trace delivery, and silent operation eviction. It does not change the default non-execution posture and does not authorize a wallet or ACP transaction.

## Required Configuration

| Variable | Purpose | Requirement |
|---|---|---|
| `ACP_ACTOR_ID` | Stable policy subject for idempotency and audit scope. | Set explicitly in every deployed environment. |
| `ACP_TENANT_ID` | Stable tenant boundary for operation and retry scope. | Set explicitly in every deployed environment. |
| `ACP_ENVIRONMENT` | Human-readable network/environment label. | Set explicitly; do not infer a production network from execution mode. |
| `ACP_POLICY_VERSION` | Version of the policy decision used for an action. | Set for all consequential deployments. |
| `DECISION_LOG_URL` | Authenticated decision-log `/log` endpoint. | Optional; when absent, audit events remain in the durable outbox. |
| `DECISION_LOG_API_KEY` | Secret used only for the decision-log API. | Required whenever `DECISION_LOG_URL` is set. |

Store values that authorize external services as deployment secrets. Never place wallet keys, approval codes, or API tokens in operation notes, audit metadata, evidence references, or reconciliation comments.

## Behavioral Changes

| Area | Remediation |
|---|---|
| Idempotency | A retry is replayed only when actor, tenant, action, key, trace, job, and canonical input digest match. A mismatch returns `idempotency_conflict`. |
| Failure records | Operations carry a bounded structured failure category and code. Operation-aware errors return the trace, operation ID, and persisted status. |
| Ambiguity | An ambiguous operation cannot be marked directly confirmed or failed. It must reach `reconciled` with an operator identity, external evidence reference, resolution outcome, and timestamp. |
| Trace delivery | Every state change emits a redacted audit event. It is retained locally, delivered best-effort when configured, and may be retried with `acp_flush_audit_outbox`. Audit failure never repeats an ACP action. |
| Retention | Local lifecycle storage no longer silently evicts records after 100 entries. Plan a Durable Object export/archive policy before production scale. |

## Operator Procedure for an Ambiguous Action

1. Use `acp_get_operation` and retrieve the operation record, trace ID, input digest, and existing external reference.
2. Independently inspect the ACP/provider state using a read-only procedure appropriate to the selected network.
3. Obtain a stable evidence reference, such as a testnet receipt identifier or a provider query record. Do not use an approval code as evidence.
4. Use `acp_reconcile_operation` with `confirmed` or `failed`, the evidence reference, and a safe short note.
5. Use `acp_flush_audit_outbox` if the decision-log integration was temporarily unavailable, then confirm the trace timeline contains the reconciliation event.

## Important Limits

The in-state operation map is durable within the agent but is not an archival database. The branch intentionally does not auto-release or mutate budget accounting on reconciliation because the existing state lacks a verified reserved-amount ledger. Add a separately audited reserve ledger before automating reserve release.

The full project type check remains blocked by existing Agent/Cloudflare module-resolution configuration and Worker global type declarations. The remediation lifecycle module is independently compiled and exercised under Worker-compatible declarations; resolve the project configuration before deployment.
