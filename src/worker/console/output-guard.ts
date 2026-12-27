/**
 * M6.3 for operator-typed text: no refund, discount, free-delivery or cashback wording in the four
 * supported languages. Deterministic and deliberately strict (a refusal such as "we cannot refund"
 * is blocked too; the operator rephrases). Agent replies are fixed templates and do not pass here.
 */
const FORBIDDEN = [
  /\b(refund\w*|cash\s?back|discount\w*|coupon\w*|voucher\w*|compensat\w*|waiv\w*)/i,
  /\bfree\s+(delivery|shipping|of\s+(cost|charge)|gift)\b|\b(delivery|shipping)\s+(is\s+|will\s+be\s+)?free\b/i,
  /\d\s?%\s?(off|छूट|chhoot)|\bmoney\s+back\b/i,
  /\b(paise?|paisa)\s+(wapas|vapas)\b|\bmuft\b|\bchh?oot\b/i,
  /रिफंड|रिफ़ंड|छूट|मुफ्त|मुफ़्त|कैशबैक|डिस्काउंट|पैसे?\s*वापस|पैसा\s*वापस/,
  /ரீஃபண்ட்|தள்ளுபடி|இலவச|கேஷ்பேக்|பணம்\s*திரும்ப/,
];

export const promisesForbiddenOffer = (text: string): boolean => FORBIDDEN.some((re) => re.test(text.normalize("NFC")));
