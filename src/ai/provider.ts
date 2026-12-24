/**
 * AI provider abstraction (decision D-4). Providers receive ONLY sanitized,
 * placeholder-tokenized text and return a typed RecoveryProposal. They never
 * perform side effects and never see customer PII.
 *
 * Stage 1 ships MockProvider only. An Anthropic provider (model
 * "claude-haiku-5-5") is added in Stage 4 behind this same interface, reading
 * ANTHROPIC_API_KEY from platform secrets.
 */
import type { ConversationStateName, Language } from "../shared/contracts/domain";
import type { ReasonCode } from "../shared/contracts/tms";

export interface LlmRequest {
  /** Opaque reference; never an AWB, phone or name. */
  conversationRef: string;
  reasonCode: ReasonCode;
  state: ConversationStateName;
  languageHint: Language;
  sanitizedText: string;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  /** Returns an UNVALIDATED proposal; the gateway validates it. */
  propose(req: LlmRequest): Promise<{ proposal: unknown; usage: LlmUsage }>;
}
