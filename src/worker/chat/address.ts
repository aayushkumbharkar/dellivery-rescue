/**
 * Structured address form -> the existing deterministic engine paths. Nothing here
 * sends form text to a model.
 *
 *  1. ONE turn: the fields are composed into the address form the local cue grammar
 *     understands ("line1, near landmark, 560001", in the conversation's language)
 *     and used only when parseAddress reads back exactly the submitted values and
 *     the language does not change.
 *  2. Otherwise (or when the engine is already asking for a field): one turn per
 *     field, each sent only while the stored conversation is asking for exactly that
 *     field, so extract.ts captures it locally. If the engine is not asking yet, the
 *     pincode alone goes first: bare digits are withheld as address-like text (so
 *     the engine asks for line1) and do not switch the language. This costs four
 *     turns of TMS budget; an interrupted submission resumes at the missing field.
 *
 * Every turn runs with the LOCAL rule classifier instead of the configured provider,
 * so form text cannot reach a model even if a concurrent turn moved the conversation.
 */
import { MockProvider } from "../../ai/mock-provider";
import type { AddressField, ChatAddressRequest } from "../../shared/contracts/chat";
import { handleMessage, type ServiceDeps, type ServiceError } from "../conversations/service";
import type { ConversationRepository, ConversationRow } from "../db/conversation-repo";
import type { AppEnv } from "../env";
import { composeAddress } from "./compose";

export async function submitAddress(
  env: AppEnv,
  deps: ServiceDeps,
  repo: ConversationRepository,
  row: ConversationRow,
  fields: readonly AddressField[],
  values: ChatAddressRequest,
): Promise<ServiceError | null> {
  const local: ServiceDeps = { ...deps, provider: new MockProvider() };
  const say = async (text: string): Promise<ServiceError | null> => {
    const res = await handleMessage(env, local, row.tenant_id, row.id, text);
    return res.kind === "error" ? res : null;
  };
  if (!(row.state === "collecting_fields" && row.awaiting_field)) {
    const whole = composeAddress(row.language, values as Required<ChatAddressRequest>);
    if (whole !== null) return say(whole);
    const failed = await say(values.pincode);
    if (failed) return failed;
  }
  for (const field of fields) {
    const now = await repo.get(row.tenant_id, row.id);
    // Stop as soon as the engine is no longer asking for this field (handed off, closed, ...).
    if (now?.state !== "collecting_fields" || now.awaiting_field !== field) break;
    const failed = await say(values[field]!);
    if (failed) return failed;
  }
  return null;
}
