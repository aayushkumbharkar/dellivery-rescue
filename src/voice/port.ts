/**
 * Voice (bonus scope). Telephony, ASR and TTS are separate, replaceable
 * interfaces. Stage 1 ships NO implementation and no provider. The fallback
 * is a clearly labelled simulation: a voice turn is text through the same
 * ConversationEngine, and every simulated artefact carries SIMULATION_LABEL.
 *
 * Voice is subject to the same opt-out suppression as chat (D-2): callers MUST
 * check SuppressionStore before placing any call.
 */
import type { Language } from "../shared/contracts/domain";

export const SIMULATION_LABEL = "SIMULATED VOICE — no real call was placed";

export interface TelephonyPort {
  readonly simulated: boolean;
  /** `toRef` is an opaque contact reference resolved inside the adapter, never a raw phone in logs. */
  placeCall(p: { toRef: string; callbackRef: string }): Promise<{ callId: string }>;
  hangUp(callId: string): Promise<void>;
}

export interface AsrPort {
  readonly simulated: boolean;
  transcribe(p: { audio: ArrayBuffer; languageHint: Language }): Promise<{ text: string; language: Language | null; confidence: number }>;
}

export interface TtsPort {
  readonly simulated: boolean;
  synthesize(p: { text: string; language: Language }): Promise<{ audio: ArrayBuffer; mimeType: string }>;
}
