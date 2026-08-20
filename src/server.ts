import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { baseSepolia } from "viem/chains";
import {
  acpInput,
  requireAllowlistedAddress,
  requireSettlementApproval,
  reserveBudget,
  safeErrorMessage,
  type TransactionPolicyEnv,
} from "./policy.js";
import {
  createOperation,
  digestInput,
  findOperationByIdempotency,
  storeOperation,
  transitionOperation,
  type OperationAction,
  type OperationRecord,
  type OperationStatus,
} from "./lifecycle.js";
import {
  AcpAgent,
  PrivyAlchemyEvmProviderAdapter,
  AssetToken,
  type AcpTool,
} from "@virtuals-protocol/acp-node-v2";

// Environment — secrets from `wrangler secret put`, DO binding from wrangler.jsonc
export interface Env extends TransactionPolicyEnv {
  AGENT_WALLET_ADDRESS: string;
  AGENT_PRIVATE_KEY: string;
  RPC_ENDPOINT_URL: string;
  WALLET_ID: string;
  SIGNER_PRIVATE_KEY: string;
  BUILDER_CODE: string;
  MCP_OBJECT: DurableObjectNamespace;
}

// Persistent state in the Durable Object's SQLite storage
type AgentState = {
  nonce: number;
  pendingTxHash: string | null;
  dailySpent: number;
  dailyResetAt: string | null;
  agentStarted: boolean;
  operations: Record<string, OperationRecord>;
};

const BASE_SEPOLIA_CHAIN_ID = 84532;

export class AcpBridgeAgent extends McpAgent<Env, AgentState> {
  server = new McpServer({ name: "Autonomous-ACP-Bridge", version: "2.0.0" });

  initialState: AgentState = {
    nonce: 0,
    pendingTxHash: null,
    dailySpent: 0,
    dailyResetAt: null,
    agentStarted: false,
    operations: {},
  };

  // Lazily-initialized ACP agent — persists across requests within the DO lifecycle
  private acpAgent: AcpAgent | null = null;

  private async getAcpAgent(): Promise<AcpAgent> {
    if (this.acpAgent) return this.acpAgent;

    const provider = await PrivyAlchemyEvmProviderAdapter.create({
      walletAddress: this.env.AGENT_WALLET_ADDRESS as `0x${string}`,
      walletId: this.env.WALLET_ID,
      signerPrivateKey: this.env.SIGNER_PRIVATE_KEY,
      chains: [baseSepolia],
      builderCode: this.env.BUILDER_CODE || undefined,
    });

    this.acpAgent = await AcpAgent.create({
      evmProvider: provider,
    });

    return this.acpAgent;
  }

  private async beginOperation(input: {
    traceId: string;
    idempotencyKey: string;
    action: OperationAction;
    jobId?: string;
    payload: unknown;
  }): Promise<{ operation: OperationRecord; replayed: boolean }> {
    const existing = findOperationByIdempotency(this.state.operations, input.action, input.idempotencyKey);
    if (existing) return { operation: existing, replayed: true };

    const operation = createOperation({
      traceId: input.traceId,
      idempotencyKey: input.idempotencyKey,
      action: input.action,
      environment: this.env.ACP_EXECUTION_MODE === "execute" ? "testnet" : "observation",
      policyVersion: this.env.ACP_POLICY_VERSION,
      jobId: input.jobId,
      inputDigest: await digestInput(input.payload),
    });
    this.setState({ operations: storeOperation(this.state.operations, operation) });
    return { operation, replayed: false };
  }

  private updateOperation(
    operationId: string,
    status: OperationStatus,
    update: { externalReference?: string; note?: string; jobId?: string } = {}
  ): OperationRecord {
    const existing = this.state.operations[operationId];
    if (!existing) throw new Error(`Unknown operation ${operationId}.`);
    const next = transitionOperation(existing, status, update);
    this.setState({ operations: storeOperation(this.state.operations, next) });
    return next;
  }

  private operationResponse(operation: OperationRecord, message: string, isError = false) {
    return {
      content: [{ type: "text" as const, text: `${message}\nTrace: ${operation.trace_id}\nOperation: ${operation.operation_id}\nStatus: ${operation.status}` }],
      ...(isError ? { isError: true } : {}),
    };
  }

  async init() {
    // ─── acp_create_job_by_name ───
    this.server.tool(
      "acp_create_job_by_name",
      "Creates a new ACP job by offering name on Base Sepolia. Returns the on-chain job ID.",
      {
        offeringName: acpInput.offeringName.describe("The offering name to create a job for"),
        providerAddress: acpInput.address.describe("The provider's EVM address (0x...)"),
        requirementData: acpInput.requirementData.describe("Job requirement data as a JSON string"),
        evaluatorAddress: acpInput.address
          .optional()
          .describe("Evaluator EVM address. Omit only where auto-completion is explicitly permitted."),
        traceId: acpInput.traceId.describe("Cross-service trace identifier"),
        idempotencyKey: acpInput.idempotencyKey.describe("Stable key reused only for safe retries of this action"),
      },
      async ({ offeringName, providerAddress, requirementData, evaluatorAddress, traceId, idempotencyKey }) => {
        let operation: OperationRecord | undefined;
        try {
          requireAllowlistedAddress(providerAddress, this.env.ACP_ALLOWED_PROVIDER_ADDRESSES, "provider");
          if (evaluatorAddress) requireAllowlistedAddress(evaluatorAddress, this.env.ACP_ALLOWED_EVALUATOR_ADDRESSES, "evaluator");

          const started = await this.beginOperation({
            traceId,
            idempotencyKey,
            action: "create_job",
            payload: { offeringName, providerAddress, requirementData, evaluatorAddress },
          });
          operation = started.operation;
          if (started.replayed) return this.operationResponse(operation, "Returning existing job-creation operation for this idempotency key.");
          operation = this.updateOperation(operation.operation_id, "submitted", { note: "Job creation submitted to ACP." });

          const agent = await this.getAcpAgent();
          let requirementPayload: Record<string, unknown> | string;
          try { requirementPayload = JSON.parse(requirementData); } catch { requirementPayload = requirementData; }
          const opts: { evaluatorAddress?: string } = evaluatorAddress ? { evaluatorAddress } : {};
          const jobId = await agent.createJobByOfferingName(BASE_SEPOLIA_CHAIN_ID, offeringName, providerAddress, requirementPayload, opts);

          this.setState({ nonce: this.state.nonce + 1 });
          operation = this.updateOperation(operation.operation_id, "confirmed", { externalReference: String(jobId), jobId, note: "ACP job created." });
          return this.operationResponse(operation, `Job created on Base Sepolia. Job ID: ${jobId}.`);
        } catch (error) {
          if (operation?.status === "submitted") operation = this.updateOperation(operation.operation_id, "ambiguous", { note: "Job creation outcome requires reconciliation." });
          return this.formatError(error);
        }
      }
    );

    // ─── acp_propose_budget ───
    this.server.tool(
      "acp_propose_budget",
      "Proposes a budget for an ACP job in USDC. Must be called by the Client before funding.",
      {
        jobId: acpInput.jobId.describe("The unique on-chain ID of the job"),
        amount: acpInput.amount.describe("Budget amount in USDC"),
        traceId: acpInput.traceId.describe("Cross-service trace identifier"),
        idempotencyKey: acpInput.idempotencyKey.describe("Stable key reused only for safe retries of this action"),
      },
      async ({ jobId, amount, traceId, idempotencyKey }) => {
        let operation: OperationRecord | undefined;
        try {
          const agent = await this.getAcpAgent();
          const session = agent.getSession(BASE_SEPOLIA_CHAIN_ID, jobId);

          if (!session) {
            return {
              content: [{ type: "text", text: `No active session for job ${jobId}. Create the job first.` }],
              isError: true,
            };
          }

          const tools = session.availableTools();
          if (!tools.some((t: AcpTool) => t.name === "setBudget")) {
            return {
              content: [{ type: "text", text: "Cannot set budget: agent is not the Client or job is past the budget phase." }],
              isError: true,
            };
          }

          const started = await this.beginOperation({ traceId, idempotencyKey, action: "propose_budget", jobId, payload: { jobId, amount } });
          operation = started.operation;
          if (started.replayed) return this.operationResponse(operation, "Returning existing budget-proposal operation for this idempotency key.");

          // Reserve before the external call; an indeterminate provider response stays reserved.
          const stateBeforeReservation = this.state;
          const reservedState = reserveBudget(stateBeforeReservation, amount, this.env);
          this.setState({ ...reservedState, nonce: stateBeforeReservation.nonce + 1 });
          operation = this.updateOperation(operation.operation_id, "submitted", { note: `Budget reserve of ${amount} USDC submitted.` });

          try {
            const budget = AssetToken.usdc(amount, BASE_SEPOLIA_CHAIN_ID);
            await session.setBudget(budget);
            operation = this.updateOperation(operation.operation_id, "confirmed", { note: `Budget of ${amount} USDC proposed.` });
            return this.operationResponse(operation, `Budget of ${amount} USDC proposed for job ${jobId}.`);
          } catch (error) {
            operation = this.updateOperation(operation.operation_id, "ambiguous", { note: "Budget proposal outcome requires reconciliation; reserve remains held." });
            throw error;
          }
        } catch (error) {
          return this.formatError(error);
        }
      }
    );

    // ─── acp_fund_escrow ───
    this.server.tool(
      "acp_fund_escrow",
      "Authorizes the transfer of USDC into the job's escrow contract. Must be called by the Client after budget is set.",
      {
        jobId: acpInput.jobId.describe("The unique on-chain ID of the job"),
        traceId: acpInput.traceId.describe("Cross-service trace identifier"),
        idempotencyKey: acpInput.idempotencyKey.describe("Stable key reused only for safe retries of this action"),
        approvalCode: acpInput.approvalCode.describe("One-time operator approval for settlement-sensitive actions"),
      },
      async ({ jobId, traceId, idempotencyKey, approvalCode }) => {
        let operation: OperationRecord | undefined;
        try {
          const agent = await this.getAcpAgent();
          const session = agent.getSession(BASE_SEPOLIA_CHAIN_ID, jobId);

          if (!session) {
            return {
              content: [{ type: "text", text: `No active session for job ${jobId}.` }],
              isError: true,
            };
          }

          const tools = session.availableTools();
          if (!tools.some((t: AcpTool) => t.name === "fund")) {
            return {
              content: [{ type: "text", text: "Cannot fund: agent is not the Client or job is not in Budget Set state." }],
              isError: true,
            };
          }

          const started = await this.beginOperation({ traceId, idempotencyKey, action: "fund_escrow", jobId, payload: { jobId } });
          operation = started.operation;
          if (started.replayed) return this.operationResponse(operation, "Returning existing escrow-funding operation for this idempotency key.");
          operation = this.updateOperation(operation.operation_id, "awaiting_approval", { note: "Escrow funding awaiting operator approval." });

          requireSettlementApproval(this.env, approvalCode, "fund");
          operation = this.updateOperation(operation.operation_id, "submitted", { note: "Escrow funding submitted to ACP." });
          await session.fund();
          this.setState({ nonce: this.state.nonce + 1 });
          operation = this.updateOperation(operation.operation_id, "confirmed", { note: "Escrow funding confirmed." });
          return this.operationResponse(operation, `Escrow funded for job ${jobId}. USDC locked in escrow contract.`);
        } catch (error) {
          if (operation?.status === "awaiting_approval") operation = this.updateOperation(operation.operation_id, "failed", { note: "Escrow funding was not approved." });
          else if (operation?.status === "submitted") operation = this.updateOperation(operation.operation_id, "ambiguous", { note: "Escrow funding outcome requires reconciliation." });
          return this.formatError(error);
        }
      }
    );

    // ─── acp_submit_deliverable ───
    this.server.tool(
      "acp_submit_deliverable",
      "Submits a deliverable (URI or hash) to the ACP job. Must be called by the Provider after escrow is funded.",
      {
        jobId: acpInput.jobId.describe("The unique on-chain ID of the job"),
        deliverableUri: acpInput.deliverableUri.describe("URI or hash of the deliverable"),
        traceId: acpInput.traceId.describe("Cross-service trace identifier"),
        idempotencyKey: acpInput.idempotencyKey.describe("Stable key reused only for safe retries of this action"),
      },
      async ({ jobId, deliverableUri, traceId, idempotencyKey }) => {
        let operation: OperationRecord | undefined;
        try {
          const agent = await this.getAcpAgent();
          const session = agent.getSession(BASE_SEPOLIA_CHAIN_ID, jobId);

          if (!session) {
            return {
              content: [{ type: "text", text: `No active session for job ${jobId}.` }],
              isError: true,
            };
          }

          const tools = session.availableTools();
          if (!tools.some((t: AcpTool) => t.name === "submit")) {
            return {
              content: [{ type: "text", text: "Cannot submit: agent is not the Provider or job is not in Funded state." }],
              isError: true,
            };
          }

          const started = await this.beginOperation({ traceId, idempotencyKey, action: "submit_deliverable", jobId, payload: { jobId, deliverableUri } });
          operation = started.operation;
          if (started.replayed) return this.operationResponse(operation, "Returning existing deliverable-submission operation for this idempotency key.");
          operation = this.updateOperation(operation.operation_id, "submitted", { note: "Deliverable submission sent to ACP." });
          await session.submit(deliverableUri);
          this.setState({ nonce: this.state.nonce + 1 });
          operation = this.updateOperation(operation.operation_id, "confirmed", { externalReference: deliverableUri, note: "Deliverable submission confirmed." });
          return this.operationResponse(operation, `Deliverable submitted for job ${jobId}: ${deliverableUri}`);
        } catch (error) {
          if (operation?.status === "submitted") operation = this.updateOperation(operation.operation_id, "ambiguous", { note: "Deliverable submission outcome requires reconciliation." });
          return this.formatError(error);
        }
      }
    );

    // ─── acp_evaluate_job ───
    this.server.tool(
      "acp_evaluate_job",
      "Evaluates a submitted deliverable: approve (complete) or reject. Must be called by the Evaluator.",
      {
        jobId: acpInput.jobId.describe("The unique on-chain ID of the job"),
        approve: z.boolean().describe("true to complete the job (release escrow), false to reject (refund)"),
        reason: acpInput.evaluationReason.describe("Reason for the evaluation decision"),
        traceId: acpInput.traceId.describe("Cross-service trace identifier"),
        idempotencyKey: acpInput.idempotencyKey.describe("Stable key reused only for safe retries of this action"),
        approvalCode: acpInput.approvalCode.describe("One-time operator approval for settlement-sensitive actions"),
      },
      async ({ jobId, approve, reason, traceId, idempotencyKey, approvalCode }) => {
        let operation: OperationRecord | undefined;
        try {
          const agent = await this.getAcpAgent();
          const session = agent.getSession(BASE_SEPOLIA_CHAIN_ID, jobId);

          if (!session) {
            return {
              content: [{ type: "text", text: `No active session for job ${jobId}.` }],
              isError: true,
            };
          }

          const tools = session.availableTools();
          const requiredTool = approve ? "complete" : "reject";

          if (!tools.some((t: AcpTool) => t.name === requiredTool)) {
            return {
              content: [
                {
                  type: "text",
                  text: `Cannot ${requiredTool}: agent is not the Evaluator or job is not in Submitted state.`,
                },
              ],
              isError: true,
            };
          }

          const started = await this.beginOperation({ traceId, idempotencyKey, action: "evaluate_job", jobId, payload: { jobId, approve, reason } });
          operation = started.operation;
          if (started.replayed) return this.operationResponse(operation, "Returning existing evaluation operation for this idempotency key.");
          operation = this.updateOperation(operation.operation_id, "awaiting_approval", { note: "Settlement-sensitive evaluation awaiting operator approval." });

          requireSettlementApproval(this.env, approvalCode, approve ? "complete" : "reject");
          operation = this.updateOperation(operation.operation_id, "submitted", { note: approve ? "Completion submitted to ACP." : "Rejection submitted to ACP." });
          if (approve) await session.complete(reason);
          else await session.reject(reason);

          this.setState({ nonce: this.state.nonce + 1 });
          operation = this.updateOperation(operation.operation_id, "confirmed", { note: approve ? "Job completion confirmed." : "Job rejection confirmed." });
          const action = approve ? "completed (escrow released to Provider)" : "rejected (escrow refunded to Client)";
          return this.operationResponse(operation, `Job ${jobId} ${action}. Reason: ${reason}`);
        } catch (error) {
          if (operation?.status === "awaiting_approval") operation = this.updateOperation(operation.operation_id, "failed", { note: "Evaluation was not approved." });
          else if (operation?.status === "submitted") operation = this.updateOperation(operation.operation_id, "ambiguous", { note: "Evaluation outcome requires reconciliation." });
          return this.formatError(error);
        }
      }
    );

    // ─── acp_get_operation ───
    this.server.tool(
      "acp_get_operation",
      "Returns a redacted, trace-linked ACP operation lifecycle record. This tool performs no external action.",
      { operationId: z.string().trim().regex(/^op_[A-Za-z0-9]{16,128}$/, "Expected an operation ID with the op_ prefix.") },
      async ({ operationId }) => {
        const operation = this.state.operations[operationId];
        if (!operation) {
          return { content: [{ type: "text" as const, text: "Operation record was not found or has aged out of the bounded local history." }], isError: true };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(operation, null, 2) }] };
      }
    );

    // ─── acp_browse_agents ───
    this.server.tool(
      "acp_browse_agents",
      "Browse registered ACP agents by keyword. Returns agent details including offerings.",
      {
        keyword: z.string().describe("Search keyword (e.g. 'translation', 'code review', 'data analysis')"),
      },
      async ({ keyword }) => {
        try {
          const agent = await this.getAcpAgent();
          const results = await agent.browseAgents(keyword);

          if (results.length === 0) {
            return {
              content: [{ type: "text", text: `No agents found for keyword: ${keyword}` }],
            };
          }

          const formatted = results
            .map(
              (a) =>
                `Name: ${a.name}\nAddress: ${a.walletAddress}\nOfferings: ${a.offerings?.map((o) => o.name).join(", ") || "none"}\n`
            )
            .join("\n");

          return {
            content: [{ type: "text", text: `Found ${results.length} agent(s):\n\n${formatted}` }],
          };
        } catch (error) {
          return this.formatError(error);
        }
      }
    );
  }

  // ─── Error formatting ───
  private formatError(error: unknown) {
    const message = safeErrorMessage(error);
    console.error("[acp-bridge] operation failed", error);
    return {
      content: [{ type: "text" as const, text: message }],
      isError: true,
    };
  }
}

export default AcpBridgeAgent.serve("/mcp");
