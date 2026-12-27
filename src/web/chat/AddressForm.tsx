import { useState, type FormEvent } from "react";
import { MAX_ADDRESS_FIELD_CHARS, type AddressField, type ChatAddressRequest } from "../../shared/contracts/chat";
import type { ChatStrings } from "./strings";

interface Props {
  t: ChatStrings;
  fields: readonly AddressField[];
  busy: boolean;
  /** Resolves true when the server accepted it; values are kept otherwise. */
  onSubmit: (a: ChatAddressRequest) => Promise<boolean>;
  onCancel?: (() => void) | undefined;
}

export function AddressForm({ t, fields, busy, onSubmit, onCancel }: Props) {
  const [values, setValues] = useState({ line1: "", landmark: "", pincode: "" });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const address = Object.fromEntries(fields.map((f) => [f, values[f].trim()])) as ChatAddressRequest;
    await onSubmit(address);
  };

  return (
    <form className="chat-address" onSubmit={(e) => void submit(e)} aria-labelledby="address-title">
      <h2 id="address-title">{t.addressTitle}</h2>
      {fields.map((f) => (
        <label key={f}>
          <span>
            {t[f]}
            {f === "pincode" && <small> ({t.pincodeHelp})</small>}
          </span>
          <input
            name={f}
            required
            value={values[f]}
            onChange={(e) => setValues((v) => ({ ...v, [f]: e.target.value }))}
            {...(f === "pincode"
              ? { inputMode: "numeric" as const, pattern: "\\d{6}", maxLength: 6, autoComplete: "postal-code" }
              : { maxLength: MAX_ADDRESS_FIELD_CHARS, autoComplete: f === "line1" ? "address-line1" : "address-line2" })}
          />
        </label>
      ))}
      <div className="chat-row">
        <button type="submit" disabled={busy}>
          {t.submitAddress}
        </button>
        {onCancel && (
          <button type="button" className="secondary" onClick={onCancel}>
            {t.cancel}
          </button>
        )}
      </div>
    </form>
  );
}
