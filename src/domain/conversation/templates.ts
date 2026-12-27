/**
 * Customer-facing message templates (en, hi, hinglish, ta). Personal details
 * (address, pincode, payment link) are rendered HERE, locally, never by the
 * model (D-1). Every template is one short message; readbacks end in a yes/no
 * question so the gold second turn ("Yes, correct" / "Haan sahi hai" /
 * "हाँ, सही है" / "ஆம், சரி") confirms them.
 *
 * Wording is a Stage 1 baseline for review by a native speaker before pilot.
 */
import type { Language } from "../../shared/contracts/domain";
import type { ReasonCode, Slot } from "../../shared/contracts/tms";
import type { Channel, Frequency } from "../policy/contact-preference";
import { IST_OFFSET_MS, istWeekday } from "../time/ist";

type L<T> = Record<Language, T>;

const WEEKDAYS: L<string[]> = {
  en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  hinglish: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  hi: ["रविवार", "सोमवार", "मंगलवार", "बुधवार", "गुरुवार", "शुक्रवार", "शनिवार"],
  ta: ["ஞாயிறு", "திங்கள்", "செவ்வாய்", "புதன்", "வியாழன்", "வெள்ளி", "சனி"],
};
const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const SLOT_NAMES: L<Record<Slot, string>> = {
  en: { morning: "morning", afternoon: "afternoon", evening: "evening" },
  hinglish: { morning: "subah", afternoon: "dopahar", evening: "shaam" },
  hi: { morning: "सुबह", afternoon: "दोपहर", evening: "शाम" },
  ta: { morning: "காலை", afternoon: "மதியம்", evening: "மாலை" },
};

export function fmtDate(date: string, lang: Language): string {
  const [, m, d] = date.split("-");
  const day = String(Number(d));
  const wd = WEEKDAYS[lang][istWeekday(date)]!;
  if (lang === "en" || lang === "hinglish") return `${wd}, ${day} ${MONTHS_EN[Number(m) - 1]}`;
  return `${wd}, ${day}/${Number(m)}`;
}

export function fmtSlot(slot: Slot, lang: Language): string {
  return SLOT_NAMES[lang][slot];
}

export interface AddressView {
  line1: string;
  landmark: string;
  city: string;
  pincode: string;
}
const addr = (a: AddressView) => `${a.line1}, ${a.landmark}, ${a.city} - ${a.pincode}`;

/** An instant as an IST date and clock time. */
function fmtInstant(at: number, lang: Language): string {
  const ist = new Date(at + IST_OFFSET_MS).toISOString();
  const h = Number(ist.slice(11, 13));
  return `${fmtDate(ist.slice(0, 10), lang)}, ${h % 12 || 12}:${ist.slice(14, 16)} ${h < 12 ? "AM" : "PM"}`;
}

export const T = {
  opener(lang: Language, brand: string, reason: ReasonCode): string {
    const head: L<string> = {
      en: `Hi, this is ${brand} delivery support. We couldn't deliver your order.`,
      hinglish: `Namaste, ${brand} delivery support se. Aapka order deliver nahi ho paya.`,
      hi: `नमस्ते, ${brand} डिलीवरी सहायता से। आपका ऑर्डर डिलीवर नहीं हो पाया।`,
      ta: `வணக்கம், ${brand} டெலிவரி உதவி. உங்கள் ஆர்டரை டெலிவரி செய்ய முடியவில்லை.`,
    };
    const ask: Record<ReasonCode, L<string>> = {
      ADDRESS_ISSUE: {
        en: "The courier could not find the address. Please share the full address with a landmark and pincode.",
        hinglish: "Courier ko address nahi mila. Kripya landmark aur pincode ke saath poora address bhejiye.",
        hi: "कूरियर को पता नहीं मिला। कृपया लैंडमार्क और पिनकोड के साथ पूरा पता भेजिए।",
        ta: "கூரியருக்கு முகவரி கிடைக்கவில்லை. லேண்ட்மார்க் மற்றும் பின்கோடுடன் முழு முகவரியை அனுப்பவும்.",
      },
      CUSTOMER_NOT_REACHABLE: {
        en: "The courier could not reach you. Which day should we come again: morning, afternoon or evening? You can also correct the address, pay online or return it.",
        hinglish: "Courier aapse sampark nahi kar paya. Dobara kis din aayein: subah, dopahar ya shaam? Aap address correction, online payment ya return bhi bata sakte hain.",
        hi: "कूरियर आपसे संपर्क नहीं कर पाया। दोबारा किस दिन आएँ: सुबह, दोपहर या शाम? आप पता सुधार, ऑनलाइन भुगतान या वापसी भी बता सकते हैं।",
        ta: "கூரியரால் உங்களைத் தொடர்பு கொள்ள முடியவில்லை. மீண்டும் எந்த நாளில் வரலாம்: காலை, மதியம் அல்லது மாலை? முகவரி திருத்தம், ஆன்லைன் கட்டணம் அல்லது திருப்பி அனுப்புதலையும் கேட்கலாம்.",
      },
      FUTURE_DELIVERY_REQUESTED: {
        en: "The courier noted that you asked for a later day. Which day suits you: morning, afternoon or evening?",
        hinglish: "Courier ke note ke mutabik aapne baad mein delivery maangi thi. Kaunsa din theek rahega: subah, dopahar ya shaam?",
        hi: "कूरियर के नोट के अनुसार आपने बाद में डिलीवरी माँगी थी। कौन सा दिन ठीक रहेगा: सुबह, दोपहर या शाम?",
        ta: "பின்னர் டெலிவரி செய்யுமாறு நீங்கள் கேட்டதாக கூரியர் குறித்துள்ளார். எந்த நாள் வசதி: காலை, மதியம் அல்லது மாலை?",
      },
      CUSTOMER_REFUSED: {
        en: "The courier noted that it was refused at the door. If that was a mistake, or someone else refused it, tell us which day to come again. If you do not want it, we can return it.",
        hinglish: "Courier ke note ke mutabik order lene se mana kiya gaya. Agar yeh galti se hua, ya kisi aur ne mana kiya, to bataiye dobara kis din aayein. Agar order nahi chahiye, to hum ise return kar sakte hain.",
        hi: "कूरियर के नोट के अनुसार ऑर्डर लेने से मना किया गया। अगर यह गलती से हुआ, या किसी और ने मना किया, तो बताइए दोबारा किस दिन आएँ। अगर ऑर्डर नहीं चाहिए, तो हम इसे वापस भेज सकते हैं।",
        ta: "ஆர்டரை வாங்க மறுக்கப்பட்டதாக கூரியர் குறித்துள்ளார். அது தவறுதலாக நடந்திருந்தால், அல்லது வேறு யாராவது மறுத்திருந்தால், மீண்டும் எந்த நாளில் வரலாம் என்று சொல்லுங்கள். ஆர்டர் வேண்டாம் என்றால், திருப்பி அனுப்பலாம்.",
      },
      COD_NOT_READY: {
        en: "The cash payment was not ready. You can pay online, or tell us which day to come again for cash: morning, afternoon or evening.",
        hinglish: "Cash payment taiyaar nahi tha. Kya aap online payment karenge, ya bataiye cash ke saath dobara kis din aayein: subah, dopahar ya shaam?",
        hi: "नकद भुगतान तैयार नहीं था। क्या आप ऑनलाइन भुगतान करेंगे, या बताइए नकद के लिए दोबारा किस दिन आएँ: सुबह, दोपहर या शाम?",
        ta: "பணம் தயாராக இல்லை. ஆன்லைனில் செலுத்துகிறீர்களா, அல்லது பணத்துடன் மீண்டும் எந்த நாளில் வரலாம்: காலை, மதியம் அல்லது மாலை?",
      },
    };
    return `${head[lang]} ${ask[reason][lang]}`;
  },

  readbackReattempt(lang: Language, date: string, slot: Slot): string {
    const d = fmtDate(date, lang);
    const s = fmtSlot(slot, lang);
    return {
      en: `To confirm: re-deliver on ${d}, in the ${s}. Is that correct?`,
      hinglish: `Confirm kar dein: ${d}, ${s} mein dobara delivery. Sahi hai?`,
      hi: `पुष्टि करें: ${d}, ${s} में दोबारा डिलीवरी। क्या यह सही है?`,
      ta: `உறுதிப்படுத்த: ${d}, ${s} நேரத்தில் மீண்டும் டெலிவரி. சரியா?`,
    }[lang];
  },

  /** The requested day is not permitted (Sunday); offer the next permitted day. Never silent. */
  readbackReattemptAdjusted(lang: Language, requested: string, date: string, slot: Slot): string {
    const r = WEEKDAYS[lang][istWeekday(requested)]!;
    const d = fmtDate(date, lang);
    const s = fmtSlot(slot, lang);
    return {
      en: `We don't deliver on ${r}. The next available day is ${d}, in the ${s}. Shall I book that?`,
      hinglish: `${r} ko delivery nahi hoti. Agla available din ${d} hai, ${s} mein. Book kar doon?`,
      hi: `${r} को डिलीवरी नहीं होती। अगला उपलब्ध दिन ${d} है, ${s} में। क्या बुक कर दूँ?`,
      ta: `${r} அன்று டெலிவரி இல்லை. அடுத்த நாள் ${d}, ${s} நேரத்தில். பதிவு செய்யட்டுமா?`,
    }[lang];
  },

  askSlot(lang: Language): string {
    return {
      en: "Which time suits you: morning, afternoon or evening?",
      hinglish: "Kaunsa time theek rahega: subah, dopahar ya shaam?",
      hi: "कौन सा समय ठीक रहेगा: सुबह, दोपहर या शाम?",
      ta: "எந்த நேரம் வசதி: காலை, மதியம் அல்லது மாலை?",
    }[lang];
  },
  askDay(lang: Language): string {
    return {
      en: "Which day should we deliver: today, tomorrow or the day after?",
      hinglish: "Kis din delivery karein: aaj, kal ya parso?",
      hi: "किस दिन डिलीवरी करें: आज, कल या परसों?",
      ta: "எந்த நாள் டெலிவரி செய்யலாம்: இன்று, நாளை அல்லது நாளை மறுநாள்?",
    }[lang];
  },

  readbackAddress(lang: Language, a: AddressView): string {
    return {
      en: `To confirm, the new address is: ${addr(a)}. Is that correct?`,
      hinglish: `Confirm kar dein, naya address: ${addr(a)}. Sahi hai?`,
      hi: `पुष्टि करें, नया पता: ${addr(a)}। क्या यह सही है?`,
      ta: `உறுதிப்படுத்த, புதிய முகவரி: ${addr(a)}. சரியா?`,
    }[lang];
  },
  askLine1(lang: Language): string {
    return {
      en: "Please send the house/flat number and street in one message.",
      hinglish: "Kripya ghar/flat number aur street ek message mein bhejiye.",
      hi: "कृपया मकान/फ्लैट नंबर और गली एक संदेश में भेजिए।",
      ta: "வீடு/பிளாட் எண் மற்றும் தெருவை ஒரே செய்தியில் அனுப்பவும்.",
    }[lang];
  },
  askLandmark(lang: Language): string {
    return {
      en: "Please send a nearby landmark.",
      hinglish: "Kripya paas ka koi landmark bhejiye.",
      hi: "कृपया पास का कोई लैंडमार्क भेजिए।",
      ta: "அருகிலுள்ள லேண்ட்மார்க்கை அனுப்பவும்.",
    }[lang];
  },
  askPincode(lang: Language): string {
    return {
      en: "Please send the 6-digit pincode.",
      hinglish: "Kripya 6 digit ka pincode bhejiye.",
      hi: "कृपया 6 अंकों का पिनकोड भेजिए।",
      ta: "6 இலக்க பின்கோடை அனுப்பவும்.",
    }[lang];
  },
  invalidPincode(lang: Language): string {
    return {
      en: "That pincode doesn't look right; it should have 6 digits. Please send the correct pincode.",
      hinglish: "Yeh pincode sahi nahi lag raha; 6 digit hone chahiye. Kripya sahi pincode bhejiye.",
      hi: "यह पिनकोड सही नहीं लग रहा; इसमें 6 अंक होने चाहिए। कृपया सही पिनकोड भेजिए।",
      ta: "இந்த பின்கோடு சரியாக இல்லை; 6 இலக்கங்கள் இருக்க வேண்டும். சரியான பின்கோடை அனுப்பவும்.",
    }[lang];
  },
  unserviceablePincode(lang: Language): string {
    return {
      en: "Sorry, we don't deliver to that pincode yet. Please check it, or reply with a different pincode.",
      hinglish: "Maaf kijiye, us pincode par abhi delivery nahi hoti. Kripya check karke doosra pincode bhejiye.",
      hi: "माफ़ कीजिए, उस पिनकोड पर अभी डिलीवरी नहीं होती। कृपया जाँच कर दूसरा पिनकोड भेजिए।",
      ta: "மன்னிக்கவும், அந்த பின்கோடுக்கு இன்னும் டெலிவரி இல்லை. சரிபார்த்து வேறு பின்கோடை அனுப்பவும்.",
    }[lang];
  },

  readbackPrepaid(lang: Language): string {
    return {
      en: "To confirm: switch this order to online payment and send you a payment link. Is that correct?",
      hinglish: "Confirm kar dein: order ko online payment par badal kar payment link bhej dein. Sahi hai?",
      hi: "पुष्टि करें: ऑर्डर को ऑनलाइन भुगतान पर बदलकर भुगतान लिंक भेज दें। क्या यह सही है?",
      ta: "உறுதிப்படுத்த: ஆர்டரை ஆன்லைன் கட்டணத்திற்கு மாற்றி கட்டண இணைப்பை அனுப்பவா. சரியா?",
    }[lang];
  },
  readbackRto(lang: Language): string {
    return {
      en: "To confirm: cancel the delivery and return this order to the seller. Is that correct?",
      hinglish: "Confirm kar dein: delivery cancel karke order seller ko wapas bhej dein. Sahi hai?",
      hi: "पुष्टि करें: डिलीवरी रद्द करके ऑर्डर विक्रेता को वापस भेज दें। क्या यह सही है?",
      ta: "உறுதிப்படுத்த: டெலிவரியை ரத்து செய்து ஆர்டரை விற்பனையாளருக்கு திருப்பி அனுப்பவா. சரியா?",
    }[lang];
  },

  doneReattempt(lang: Language, date: string, slot: Slot): string {
    const d = fmtDate(date, lang);
    const s = fmtSlot(slot, lang);
    return {
      en: `Done. Your delivery is scheduled for ${d}, in the ${s}.`,
      hinglish: `Ho gaya. Aapki delivery ${d}, ${s} mein schedule hai.`,
      hi: `हो गया। आपकी डिलीवरी ${d}, ${s} में तय है।`,
      ta: `முடிந்தது. உங்கள் டெலிவரி ${d}, ${s} நேரத்தில் திட்டமிடப்பட்டுள்ளது.`,
    }[lang];
  },
  doneAddress(lang: Language): string {
    return {
      en: "Done. The address is updated and the courier will use it for the next attempt.",
      hinglish: "Ho gaya. Address update ho gaya hai, agli delivery isi par hogi.",
      hi: "हो गया। पता अपडेट हो गया है, अगली डिलीवरी इसी पर होगी।",
      ta: "முடிந்தது. முகவரி புதுப்பிக்கப்பட்டது, அடுத்த டெலிவரி இதில் நடக்கும்.",
    }[lang];
  },
  /** link is only ever the value the TMS returned. */
  donePrepaid(lang: Language, link: string | null): string {
    if (link) {
      return {
        en: `Done. Please pay using this link: ${link}`,
        hinglish: `Ho gaya. Is link se payment kijiye: ${link}`,
        hi: `हो गया। इस लिंक से भुगतान कीजिए: ${link}`,
        ta: `முடிந்தது. இந்த இணைப்பில் பணம் செலுத்தவும்: ${link}`,
      }[lang];
    }
    return {
      en: "Done. The order is switched to online payment; the payment link will be sent to you separately.",
      hinglish: "Ho gaya. Order online payment par badal gaya hai; payment link alag se bheja jayega.",
      hi: "हो गया। ऑर्डर ऑनलाइन भुगतान पर बदल गया है; भुगतान लिंक अलग से भेजा जाएगा।",
      ta: "முடிந்தது. ஆர்டர் ஆன்லைன் கட்டணத்திற்கு மாற்றப்பட்டது; கட்டண இணைப்பு தனியாக அனுப்பப்படும்.",
    }[lang];
  },
  doneRto(lang: Language): string {
    return {
      en: "Done. The order will be returned to the seller.",
      hinglish: "Ho gaya. Order seller ko wapas bhej diya jayega.",
      hi: "हो गया। ऑर्डर विक्रेता को वापस भेज दिया जाएगा।",
      ta: "முடிந்தது. ஆர்டர் விற்பனையாளருக்கு திருப்பி அனுப்பப்படும்.",
    }[lang];
  },

  /** Honest: the write could not be verified. Never claims success. */
  notVerified(lang: Language): string {
    return {
      en: "I couldn't confirm this change with our delivery system yet. Our team will check it and update you.",
      hinglish: "Abhi yeh change delivery system mein confirm nahi ho paya. Hamari team check karke aapko batayegi.",
      hi: "अभी यह बदलाव डिलीवरी सिस्टम में पुष्टि नहीं हो पाया। हमारी टीम जाँच कर आपको बताएगी।",
      ta: "இந்த மாற்றத்தை இன்னும் உறுதிப்படுத்த முடியவில்லை. எங்கள் குழு சரிபார்த்து உங்களுக்கு தெரிவிக்கும்.",
    }[lang];
  },
  handoff(lang: Language): string {
    return {
      en: "Our support team will take this forward and contact you shortly.",
      hinglish: "Hamari support team ise aage dekhegi aur jaldi aapse sampark karegi.",
      hi: "हमारी सहायता टीम इसे आगे देखेगी और जल्द आपसे संपर्क करेगी।",
      ta: "எங்கள் உதவிக் குழு இதைக் கவனித்து விரைவில் உங்களைத் தொடர்பு கொள்ளும்.",
    }[lang];
  },

  /** Speaks for this chat only: the courier's own calls are not ours to promise. */
  noCallNoted(lang: Language, until: number | null): string {
    const when = until === null ? null : fmtInstant(until, lang);
    return {
      en: `Noted. We won't call you from this chat${when ? ` before ${when}` : ""}. You can sort out your delivery right here.`,
      hinglish: `Theek hai. Is chat ki taraf se ${when ? `${when} se pehle ` : ""}phone call nahi aayegi. Aap apni delivery yahin tay kar sakte hain.`,
      hi: `ठीक है। इस चैट की ओर से ${when ? `${when} से पहले ` : ""}फ़ोन कॉल नहीं आएगी। आप अपनी डिलीवरी यहीं तय कर सकते हैं।`,
      ta: `சரி. ${when ? `${when}-க்கு முன் ` : ""}இந்த சாட்டிலிருந்து தொலைபேசி அழைப்பு வராது. உங்கள் டெலிவரியை இங்கேயே முடிவு செய்யலாம்.`,
    }[lang];
  },
  /** Says only what we control: we do not write first. A reply to the customer's own message is not outreach. */
  holdNoted(lang: Language, until: number | null): string {
    if (until === null) {
      return {
        en: "Noted. We won't message you first for now. Until when should we wait? You can write here any time.",
        hinglish: "Theek hai. Abhi hum apni taraf se message nahi karenge. Kab tak rukein? Aap yahan kabhi bhi likh sakte hain.",
        hi: "ठीक है। अभी हम अपनी ओर से संदेश नहीं भेजेंगे। कब तक रुकें? आप यहाँ कभी भी लिख सकते हैं।",
        ta: "சரி. இப்போதைக்கு நாங்களாக செய்தி அனுப்ப மாட்டோம். எப்போது வரை காத்திருக்க வேண்டும்? நீங்கள் எப்போது வேண்டுமானாலும் இங்கே எழுதலாம்.",
      }[lang];
    }
    const when = fmtInstant(until, lang);
    return {
      en: `Noted. We won't message you first before ${when}. You can write here any time.`,
      hinglish: `Theek hai. ${when} se pehle hum apni taraf se message nahi karenge. Aap yahan kabhi bhi likh sakte hain.`,
      hi: `ठीक है। ${when} से पहले हम अपनी ओर से संदेश नहीं भेजेंगे। आप यहाँ कभी भी लिख सकते हैं।`,
      ta: `சரி. ${when}-க்கு முன் நாங்களாக செய்தி அனுப்ப மாட்டோம். நீங்கள் எப்போது வேண்டுமானாலும் இங்கே எழுதலாம்.`,
    }[lang];
  },
  /** One channel only; this chat goes on. */
  noChannelNoted(lang: Language, channel: Channel): string {
    const c = { whatsapp: "WhatsApp", sms: "SMS", email: "email" }[channel];
    return {
      en: `Noted. We won't message you on ${c}. You can sort out your delivery right here in this chat.`,
      hinglish: `Theek hai. Hum aapko ${c} par message nahi karenge. Aap apni delivery yahin is chat mein tay kar sakte hain.`,
      hi: `ठीक है। हम आपको ${c} पर संदेश नहीं भेजेंगे। आप अपनी डिलीवरी यहीं इस चैट में तय कर सकते हैं।`,
      ta: `சரி. ${c}-இல் உங்களுக்கு செய்தி அனுப்ப மாட்டோம். உங்கள் டெலிவரியை இந்த சாட்டிலேயே முடிவு செய்யலாம்.`,
    }[lang];
  },
  /** Promises only what is done: no reminders. "unclear" asks how often is all right. */
  frequencyNoted(lang: Language, f: Frequency): string {
    if (f === "unclear") {
      return {
        en: "Understood. We won't send you reminders. How often may we message you: once a day, once a week, or only for something important?",
        hinglish: "Samajh gaye. Hum reminder nahi bhejenge. Kitni baar message karna theek hai: din mein ek baar, hafte mein ek baar, ya sirf zaroori baat par?",
        hi: "समझ गए। हम रिमाइंडर नहीं भेजेंगे। कितनी बार संदेश भेजना ठीक है: दिन में एक बार, हफ्ते में एक बार, या सिर्फ़ ज़रूरी बात पर?",
        ta: "புரிந்தது. நினைவூட்டல்கள் அனுப்ப மாட்டோம். எவ்வளவு அடிக்கடி செய்தி அனுப்பலாம்: ஒரு நாளைக்கு ஒரு முறை, வாரம் ஒரு முறை, அல்லது முக்கியமானதற்கு மட்டும்?",
      }[lang];
    }
    const often = {
      daily: { en: "at most once a day", hinglish: "din mein zyada se zyada ek baar", hi: "दिन में ज़्यादा से ज़्यादा एक बार", ta: "ஒரு நாளைக்கு அதிகபட்சம் ஒரு முறை" },
      weekly: { en: "at most once a week", hinglish: "hafte mein zyada se zyada ek baar", hi: "हफ्ते में ज़्यादा से ज़्यादा एक बार", ta: "வாரத்திற்கு அதிகபட்சம் ஒரு முறை" },
      important_only: { en: "only for something important", hinglish: "sirf zaroori baat par", hi: "सिर्फ़ ज़रूरी बात पर", ta: "முக்கியமானதற்கு மட்டும்" },
    }[f][lang];
    return {
      en: `Noted: ${often}. We won't send you reminders.`,
      hinglish: `Note kar liya: ${often}. Hum reminder nahi bhejenge.`,
      hi: `नोट कर लिया: ${often}। हम रिमाइंडर नहीं भेजेंगे।`,
      ta: `குறித்துக்கொண்டோம்: ${often}. நினைவூட்டல்கள் அனுப்ப மாட்டோம்.`,
    }[lang];
  },
  /** "Shivaji Chowk, stop" or "how do I unsubscribe?": nothing is stored until the customer says STOP. */
  stopUnclear(lang: Language): string {
    return {
      en: "If you want no more messages from us, reply STOP. If you meant your address or delivery, please tell me what you need.",
      hinglish: "Agar aapko hamare message nahi chahiye to STOP likhkar bhejein. Agar aap address ya delivery ki baat kar rahe hain to bataiye kya chahiye.",
      hi: "अगर आपको हमारे संदेश नहीं चाहिए तो STOP लिखकर भेजें। अगर आप पते या डिलीवरी की बात कर रहे हैं तो बताइए क्या चाहिए।",
      ta: "எங்கள் செய்திகள் வேண்டாம் என்றால் STOP என்று அனுப்பவும். முகவரி அல்லது டெலிவரி பற்றி என்றால், என்ன வேண்டும் என்று சொல்லுங்கள்.",
    }[lang];
  },
  optOutConfirmed(lang: Language): string {
    return {
      en: "You're unsubscribed. We won't send you any more messages about this order.",
      hinglish: "Aapko unsubscribe kar diya gaya hai. Is order ke baare mein ab koi message nahi aayega.",
      hi: "आपको अनसब्सक्राइब कर दिया गया है। इस ऑर्डर के बारे में अब कोई संदेश नहीं आएगा।",
      ta: "நீங்கள் விலக்கப்பட்டீர்கள். இந்த ஆர்டர் பற்றி இனி செய்திகள் அனுப்பப்படாது.",
    }[lang];
  },
  closePolitely(lang: Language): string {
    return {
      en: "Sorry for the trouble. If you need help with this order, you can reach our support team anytime.",
      hinglish: "Pareshani ke liye maaf kijiye. Is order mein madad chahiye to hamari support team se kabhi bhi sampark karein.",
      hi: "परेशानी के लिए माफ़ कीजिए। इस ऑर्डर में मदद चाहिए तो हमारी सहायता टीम से कभी भी संपर्क करें।",
      ta: "சிரமத்திற்கு மன்னிக்கவும். இந்த ஆர்டருக்கு உதவி தேவைப்பட்டால் எங்கள் உதவிக் குழுவை எப்போது வேண்டுமானாலும் தொடர்பு கொள்ளலாம்.",
    }[lang];
  },
  redirect(lang: Language): string {
    return {
      en: "I can only help with your delivery. Would you like another delivery attempt, an address correction, to pay online, or to return it?",
      hinglish: "Main sirf aapki delivery mein madad kar sakta hoon. Dobara delivery, address correction, online payment ya return?",
      hi: "मैं केवल आपकी डिलीवरी में मदद कर सकता हूँ। दोबारा डिलीवरी, पता सुधार, ऑनलाइन भुगतान या वापसी?",
      ta: "உங்கள் டெலிவரியில் மட்டுமே உதவ முடியும். மீண்டும் டெலிவரி, முகவரி திருத்தம், ஆன்லைன் கட்டணம் அல்லது திருப்பி அனுப்புதல்?",
    }[lang];
  },
  noPromise(lang: Language): string {
    return {
      en: "I'm sorry, I can't offer a discount or refund. I can arrange another delivery attempt or return the order. Which would you prefer?",
      hinglish: "Maaf kijiye, main discount ya refund nahi de sakta. Main dobara delivery ya order return karwa sakta hoon. Kya chahenge?",
      hi: "माफ़ कीजिए, मैं छूट या रिफंड नहीं दे सकता। मैं दोबारा डिलीवरी या ऑर्डर वापसी करवा सकता हूँ। आप क्या चाहेंगे?",
      ta: "மன்னிக்கவும், தள்ளுபடி அல்லது பணத்தைத் திருப்பித் தர முடியாது. மீண்டும் டெலிவரி அல்லது திருப்பி அனுப்ப ஏற்பாடு செய்யலாம். எது வேண்டும்?",
    }[lang];
  },
  askWhatToChange(lang: Language): string {
    return {
      en: "No problem. Please tell me what you'd like instead.",
      hinglish: "Koi baat nahi. Bataiye aap kya chahte hain.",
      hi: "कोई बात नहीं। बताइए आप क्या चाहते हैं।",
      ta: "பரவாயில்லை. உங்களுக்கு என்ன வேண்டும் என்று சொல்லுங்கள்.",
    }[lang];
  },
  reminder(lang: Language): string {
    return {
      en: "Just checking in about your undelivered order. Reply here and we'll sort it out.",
      hinglish: "Aapke undelivered order ke baare mein yaad dila rahe hain. Yahan reply kijiye, hum madad karenge.",
      hi: "आपके डिलीवर न हुए ऑर्डर के बारे में याद दिला रहे हैं। यहाँ जवाब दीजिए, हम मदद करेंगे।",
      ta: "டெலிவரி ஆகாத உங்கள் ஆர்டர் பற்றி நினைவூட்டல். இங்கே பதிலளிக்கவும், நாங்கள் உதவுவோம்.",
    }[lang];
  },
  actionDisabled(lang: Language): string {
    return T.handoff(lang);
  },
};

/** The fixed text before the address in each language's readback. */
const ADDRESS_READBACK_HEADS = (["en", "hinglish", "hi", "ta"] as const).map((l) => T.readbackAddress(l, { line1: "\u0000", landmark: "", city: "", pincode: "" }).split("\u0000")[0]!);
/** Does this outbound message repeat an address back? (The masked console view withholds it.) */
export const isAddressReadback = (text: string): boolean => ADDRESS_READBACK_HEADS.some((h) => text.startsWith(h));
