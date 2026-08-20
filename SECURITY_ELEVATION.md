# ACP Bridge Security Elevation

This elevation adds **transaction-policy controls** around the bridge’s existing ACP tooling. It does not alter the selected network, provider, or wallet configuration, and it does not publish or execute any on-chain action.

## Changes Applied

| Area | Previous behavior | Elevated behavior |
|---|---|---|
| Budget limit | The check compared only historical daily spending to the limit. A single request larger than the remaining allowance could pass. | `reserveBudget()` evaluates **current spend + requested amount** before `setBudget()` and reserves the amount first. |
| Input validation | Job IDs, addresses, requirements, amounts, URIs, and evaluation reasons were largely unconstrained strings. | Bounded schemas validate EVM-address shape, positive finite USDC amounts, bounded identifiers, payloads, URIs, and reasons. |
| Counterparties | Any syntactically supplied provider/evaluator address could be accepted. | Optional exact address allowlists can constrain providers and evaluators. |
| Settlement actions | Funding, completion, and rejection relied only on ACP session tools. | These actions default to disabled and require an explicit execution mode plus an operator approval code. |
| Failure response | Raw exception messages were returned to the MCP caller. | Policy errors remain actionable while provider/internal errors are logged server-side and redacted from the caller. |

## Required Policy Configuration

All values below are configuration names only. Store real secrets through the platform’s secret mechanism rather than committing them.

| Variable | Default | Purpose |
|---|---|---|
| `ACP_DAILY_SPENDING_LIMIT_USDC` | `100` | Maximum daily USDC reserve. Must be a positive finite number. |
| `ACP_EXECUTION_MODE` | Observation-only | Set to `execute` only during a deliberately approved settlement window. |
| `ACP_ACTION_APPROVAL_CODE` | Unset | Server-held code required for `fund`, `complete`, and `reject`. Rotate it for every operating window. |
| `ACP_ALLOWED_PROVIDER_ADDRESSES` | Unset | Optional comma-separated exact provider-address allowlist. |
| `ACP_ALLOWED_EVALUATOR_ADDRESSES` | Unset | Optional comma-separated exact evaluator-address allowlist. |

The approval code must not be placed in a prompt, chat transcript, tool description, client-side application, or repository. The current implementation supports a server-held code as an interim safety gate. For production monetary flows, replace it with an authenticated local approval service that produces short-lived, action-bound approvals.

## Validation Performed

The new `src/policy.ts` passed strict standalone TypeScript compilation. A project-wide type check remains blocked by pre-existing framework/API typing incompatibilities in the installed dependency set, including missing recognized `McpAgent` state APIs and incompatible generated declarations. This should be resolved separately before deployment; it is not caused solely by the new policy module.

## Required Runtime Tests

1. Submit an amount that exactly fits the remaining daily budget and one that exceeds it by a minimal amount. The second request must be denied before calling the provider.
2. Verify a rejected provider call rolls back only a confirmed failed reservation; retain ambiguous failures for reconciliation.
3. Confirm that `fund`, `complete`, and `reject` fail when `ACP_EXECUTION_MODE` is not `execute` or no valid approval code is present.
4. Confirm a non-allowlisted provider/evaluator is rejected when the relevant allowlist is configured.
5. Confirm provider SDK/network errors do not appear in MCP responses but remain available in protected runtime logs.
