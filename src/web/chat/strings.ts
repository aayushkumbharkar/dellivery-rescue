/**
 * Interface text in the four conversation languages (the agent's messages come
 * from the server). Wording needs native-speaker review, like the templates.
 * The yes/no replies must stay within domain/conversation/confirm.ts.
 */
import type { ChatPhase } from "../../shared/contracts/chat";
import type { Language } from "../../shared/contracts/domain";

export interface ChatStrings {
  title: string;
  loading: string;
  conversation: string;
  you: string;
  support: string;
  team: string;
  message: string;
  send: string;
  sending: string;
  yes: string;
  no: string;
  changeAddress: string;
  addressTitle: string;
  line1: string;
  landmark: string;
  pincode: string;
  pincodeHelp: string;
  submitAddress: string;
  cancel: string;
  stop: string;
  stopQuestion: string;
  stopConfirm: string;
  /** Status line per phase; "" shows none. Only "done" may claim a change. */
  status: Record<ChatPhase, string>;
  errors: { linkInvalid: string; linkExpired: string; busy: string; optOutSaved: string; resend: string; generic: string };
}

export const STRINGS: Record<Language, ChatStrings> = {
  en: {
    title: "Delivery support",
    loading: "Loading your chat…",
    conversation: "Conversation",
    you: "You",
    support: "Support",
    team: "Team member",
    message: "Your message",
    send: "Send",
    sending: "Sending…",
    yes: "Yes, correct",
    no: "No",
    changeAddress: "Enter a new address",
    addressTitle: "Delivery address",
    line1: "House / flat number and street",
    landmark: "Nearby landmark",
    pincode: "Pincode",
    pincodeHelp: "6 digits",
    submitAddress: "Check address",
    cancel: "Cancel",
    stop: "Stop messages",
    stopQuestion: "Stop all messages about this order?",
    stopConfirm: "Yes, stop",
    status: {
      open: "",
      collecting: "",
      confirm: "Nothing changes until you confirm.",
      pending: "Not confirmed yet.",
      done: "Confirmed by the delivery system.",
      team_follow_up: "Our team needs to check this. No new change is confirmed.",
      with_team: "A team member is handling this chat.",
      closed: "This chat is closed for changes.",
      stopped: "You have stopped messages for this order.",
    },
    errors: {
      linkInvalid: "This chat link is not valid. Please use the link we sent you.",
      linkExpired: "This chat link has expired.",
      busy: "Your previous message is still being processed. Please try again in a moment.",
      optOutSaved: "Your request to stop is saved. We will not message you about this order.",
      resend: "The chat changed while sending. Nothing was recorded; please send again.",
      generic: "We could not finish that just now. Check the chat, then try again in a minute.",
    },
  },
  hinglish: {
    title: "Delivery support",
    loading: "Aapki chat load ho rahi hai…",
    conversation: "Baatcheet",
    you: "Aap",
    support: "Support",
    team: "Team member",
    message: "Aapka message",
    send: "Bhejein",
    sending: "Bheja ja raha hai…",
    yes: "Haan sahi hai",
    no: "Nahi",
    changeAddress: "Naya address daalein",
    addressTitle: "Delivery address",
    line1: "Ghar / flat number aur street",
    landmark: "Paas ka landmark",
    pincode: "Pincode",
    pincodeHelp: "6 digit",
    submitAddress: "Address check karein",
    cancel: "Cancel",
    stop: "Message band karein",
    stopQuestion: "Is order ke saare message band karein?",
    stopConfirm: "Haan, band karein",
    status: {
      open: "",
      collecting: "",
      confirm: "Aapke confirm karne tak kuch nahi badlega.",
      pending: "Abhi confirm nahi hua hai.",
      done: "Delivery system ne confirm kar diya hai.",
      team_follow_up: "Hamari team ko ise check karna hoga. Koi naya badlaav confirm nahi hua.",
      with_team: "Team member is chat ko dekh rahe hain.",
      closed: "Is chat mein ab badlaav nahi ho sakta.",
      stopped: "Aapne is order ke message band kar diye hain.",
    },
    errors: {
      linkInvalid: "Yeh chat link sahi nahi hai. Kripya hamara bheja hua link kholein.",
      linkExpired: "Yeh chat link expire ho gaya hai.",
      busy: "Aapka pichla message abhi process ho raha hai. Thodi der mein phir koshish karein.",
      optOutSaved: "Aapki stop request save ho gayi hai. Is order ke baare mein ab message nahi aayenge.",
      resend: "Bhejte waqt chat badal gayi. Kuch record nahi hua; dobara bhejein.",
      generic: "Abhi yeh poora nahi ho paya. Chat dekhein, phir ek minute baad koshish karein.",
    },
  },
  hi: {
    title: "डिलीवरी सहायता",
    loading: "आपकी चैट लोड हो रही है…",
    conversation: "बातचीत",
    you: "आप",
    support: "सहायता",
    team: "टीम सदस्य",
    message: "आपका संदेश",
    send: "भेजें",
    sending: "भेजा जा रहा है…",
    yes: "हाँ, सही है",
    no: "नहीं",
    changeAddress: "नया पता भरें",
    addressTitle: "डिलीवरी का पता",
    line1: "मकान / फ्लैट नंबर और गली",
    landmark: "पास का लैंडमार्क",
    pincode: "पिनकोड",
    pincodeHelp: "6 अंक",
    submitAddress: "पता जाँचें",
    cancel: "रद्द करें",
    stop: "संदेश बंद करें",
    stopQuestion: "इस ऑर्डर के सभी संदेश बंद करें?",
    stopConfirm: "हाँ, बंद करें",
    status: {
      open: "",
      collecting: "",
      confirm: "आपकी पुष्टि तक कुछ नहीं बदलेगा।",
      pending: "अभी पुष्टि नहीं हुई है।",
      done: "डिलीवरी सिस्टम ने पुष्टि कर दी है।",
      team_follow_up: "हमारी टीम को इसे जाँचना होगा। किसी नए बदलाव की पुष्टि नहीं हुई है।",
      with_team: "टीम का सदस्य यह चैट देख रहा है।",
      closed: "इस चैट में अब बदलाव नहीं हो सकता।",
      stopped: "आपने इस ऑर्डर के संदेश बंद कर दिए हैं।",
    },
    errors: {
      linkInvalid: "यह चैट लिंक मान्य नहीं है। कृपया हमारा भेजा हुआ लिंक खोलें।",
      linkExpired: "इस चैट लिंक की अवधि समाप्त हो गई है।",
      busy: "आपका पिछला संदेश अभी प्रोसेस हो रहा है। थोड़ी देर में फिर कोशिश करें।",
      optOutSaved: "मैसेज बंद करने का आपका अनुरोध सेव हो गया है। इस ऑर्डर के बारे में अब मैसेज नहीं आएंगे।",
      resend: "भेजते समय चैट बदल गई। कुछ दर्ज नहीं हुआ; कृपया दोबारा भेजें।",
      generic: "अभी यह पूरा नहीं हो पाया। चैट देखें, फिर एक मिनट बाद कोशिश करें।",
    },
  },
  ta: {
    title: "டெலிவரி உதவி",
    loading: "உங்கள் உரையாடல் ஏற்றப்படுகிறது…",
    conversation: "உரையாடல்",
    you: "நீங்கள்",
    support: "உதவி",
    team: "குழு உறுப்பினர்",
    message: "உங்கள் செய்தி",
    send: "அனுப்பு",
    sending: "அனுப்பப்படுகிறது…",
    yes: "ஆம், சரி",
    no: "இல்லை",
    changeAddress: "புதிய முகவரியை உள்ளிடு",
    addressTitle: "டெலிவரி முகவரி",
    line1: "வீடு / பிளாட் எண் மற்றும் தெரு",
    landmark: "அருகிலுள்ள அடையாளம்",
    pincode: "பின்கோடு",
    pincodeHelp: "6 இலக்கங்கள்",
    submitAddress: "முகவரியைச் சரிபார்",
    cancel: "ரத்து",
    stop: "செய்திகளை நிறுத்து",
    stopQuestion: "இந்த ஆர்டர் பற்றிய எல்லா செய்திகளையும் நிறுத்தவா?",
    stopConfirm: "ஆம், நிறுத்து",
    status: {
      open: "",
      collecting: "",
      confirm: "நீங்கள் உறுதிப்படுத்தும் வரை எதுவும் மாறாது.",
      pending: "இன்னும் உறுதிப்படுத்தப்படவில்லை.",
      done: "டெலிவரி அமைப்பு உறுதிப்படுத்தியது.",
      team_follow_up: "எங்கள் குழு இதைச் சரிபார்க்க வேண்டும். புதிய மாற்றம் எதுவும் உறுதிப்படுத்தப்படவில்லை.",
      with_team: "குழு உறுப்பினர் இந்த உரையாடலைக் கவனிக்கிறார்.",
      closed: "இந்த உரையாடலில் இனி மாற்றம் செய்ய முடியாது.",
      stopped: "இந்த ஆர்டருக்கான செய்திகளை நிறுத்தியுள்ளீர்கள்.",
    },
    errors: {
      linkInvalid: "இந்த உரையாடல் இணைப்பு செல்லாது. நாங்கள் அனுப்பிய இணைப்பைத் திறக்கவும்.",
      linkExpired: "இந்த உரையாடல் இணைப்பு காலாவதியாகிவிட்டது.",
      busy: "உங்கள் முந்தைய செய்தி இன்னும் செயலாக்கப்படுகிறது. சிறிது நேரத்தில் மீண்டும் முயலவும்.",
      optOutSaved: "செய்திகளை நிறுத்தும் உங்கள் கோரிக்கை சேமிக்கப்பட்டது. இந்த ஆர்டர் பற்றி இனி செய்திகள் வராது.",
      resend: "அனுப்பும்போது உரையாடல் மாறியது. எதுவும் பதிவாகவில்லை; மீண்டும் அனுப்பவும்.",
      generic: "இப்போது இதை முடிக்க முடியவில்லை. உரையாடலைப் பார்த்து, ஒரு நிமிடம் கழித்து மீண்டும் முயலவும்.",
    },
  },
};

export const htmlLang = (l: Language): string => (l === "hinglish" ? "hi-Latn" : l);
