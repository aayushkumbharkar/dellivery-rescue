/**
 * The ONLY path to an AI provider. Enforces the privacy boundary (fails closed),
 * validates output against RecoveryProposalSchema and reports usage for cost
 * accounting. It never forwards raw text and has no raw-text fallback.
 */
import { RecoveryProposalSchema, type RecoveryProposal } from "../shared/contracts/domain";
import { assertSafeForLlm, PrivacyBoundaryError } from "../domain/privacy/llm-guard";
import type { LlmProvider, LlmRequest, LlmUsage } from "./provider";

export interface GatewayInput extends LlmRequest {
  /** true when the privacy layer withheld the message (unparsed address-like text). */
  withheld: boolean;
  /** Every known sensitive value for this conversation (protected record + vault). */
  sensitiveValues: readonly string[];
}

export type GatewayResult =
  | { kind: "ok"; proposal: RecoveryProposal; usage: LlmUsage; provider: string; model: string }
  | { kind: "skipped_withheld" }
  | { kind: "blocked_privacy"; finding: PrivacyBoundaryError["finding"] }
  | { kind: "invalid_output" }
  | { kind: "provider_error" };

export class LlmGateway {
  constructor(private readonly provider: LlmProvider) {}

  async propose(input: GatewayInput): Promise<GatewayResult> {
    if (input.withheld) return { kind: "skipped_withheld" };
    const request: LlmRequest = {
      conversationRef: input.conversationRef,
      reasonCode: input.reasonCode,
      state: input.state,
      languageHint: input.languageHint,
      sanitizedText: input.sanitizedText,
    };
    try {
      assertSafeForLlm(JSON.stringify(request), input.sensitiveValues);
    } catch (e) {
      if (e instanceof PrivacyBoundaryError) return { kind: "blocked_privacy", finding: e.finding };
      throw e;
    }
    let raw: { proposal: unknown; usage: LlmUsage };
    try {
      raw = await this.provider.propose(request);
    } catch {
      return { kind: "provider_error" };
    }
    const parsed = RecoveryProposalSchema.safeParse(raw.proposal);
    if (!parsed.success) return { kind: "invalid_output" };
    return { kind: "ok", proposal: parsed.data, usage: raw.usage, provider: this.provider.name, model: this.provider.model };
  }
}
