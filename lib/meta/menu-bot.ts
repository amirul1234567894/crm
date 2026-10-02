// lib/meta/menu-bot.ts  (v3 — CRM edition)
// ============================================================================
// INSTANT WhatsApp menu bot — runs INSIDE the CRM webhook (Vercel), replies in
// ~1-2 seconds. n8n/Render is only used for tricky free-text (Groq classify)
// and the Click-to-WhatsApp ad message ("Hello! Can I get more info on this?").
//
// v3 changes:
//   * Problem list now has Thyroid (prob_thyroid_xx)
//   * Problem reply = "Yes we treat X" + Ayushman Bharat (MJPJAY / PMJAY) line
//     + full clinic block (Google Location, Dr. Amol Lahoti, hospital numbers,
//     YouTube, Website). Varicose Veins / Thyroid also get their video link.
//   * Old number 9971121273 and "necessary documents" text removed everywhere.
//
// Wiring (see webhook.ts): called from handleWhatsApp() AFTER insertInbound()
// succeeded — so wamid dedupe is already done by the messages table's unique
// constraint. No extra dedupe needed here.
//
// Handles instantly:
//   greeting          -> welcome + language buttons
//   lang_xx tapped    -> problem list (in that language)
//   prob_x_yy tapped  -> clinic info + govt-scheme reply
//   keyword intents   -> canned reply (location/contact/timings/cost/
//                        treatment/appointment/thanks) in user's language
// Returns "forward_ai" for anything else -> n8n handles it.
//
// Every outbound bot message is ALSO logged into the messages table, so the
// CRM inbox shows the full conversation (including the interactive menus).
// Language memory lives in Supabase table wa_bot_lang (service role only).
// ============================================================================

import { sendText } from "@/lib/meta/whatsapp";
import type { OrgCredentials } from "@/lib/tenant";

export type MenuBotResult = "handled" | "forward_ai" | "ignore";

type Lang = "en" | "hi" | "mr";
const GRAPH = "https://graph.facebook.com/v21.0";

// ====== EDIT CLIENT DETAILS HERE ======
const LINKS = {
  google: "https://g.co/kgs/J7RW2B",
  youtube: "https://youtube.com/@healthylegsforhealthylifeb6496",
  website: "https://dramollahoti.com/",
  vvVideo: "https://youtu.be/rFfVhTIPeos?si=ybgn5oqxdl0KKGxJ",
  thyroidVideo: "https://youtu.be/q-6GFLWkrvk?si=gvhtEK6F8Opt3HN6",
};

const PHONES: Record<Lang, string> = {
  en: "96995 59301, 8668799301 or 8805789301",
  hi: "96995 59301, 8668799301 या 8805789301",
  mr: "96995 59301, 8668799301 किंवा 8805789301",
};

const SCHEME: Record<Lang, string> = {
  en: "🏥 With an Ayushman Bharat (MJPJAY / PMJAY) card, treatment is COMPLETELY FREE under the government scheme.",
  hi: "🏥 आयुष्मान भारत (MJPJAY / PMJAY) कार्ड से सरकारी योजना के तहत इलाज पूरी तरह मुफ़्त है।",
  mr: "🏥 आयुष्मान भारत (MJPJAY / PMJAY) कार्डद्वारे सरकारी योजनेअंतर्गत उपचार पूर्णपणे मोफत आहेत.",
};

const CLINIC_BLOCK =
  "📍 Google Location: " + LINKS.google + "\n\n" +
  "👨‍⚕️ Dr. Amol Lahoti\n" +
  "🏥 सेंचुरी हॉस्पिटल (96995 59301, 8668799301, 8805789301)\n" +
  "सेंट्रल बस स्टँडच्या समोर\n" +
  "The Vascular Center - Vascular Surgeon in Aurangabad | Varicose vein treatment\n" +
  "Chhatrapati Sambhaji Nagar (Aurangabad - Maharashtra). Century Hospital\n\n" +
  "▶️ YouTube: " + LINKS.youtube + "\n" +
  "🌐 Website: " + LINKS.website;

// ---------------------------- canned content ----------------------------

const CANNED: Record<Lang, Record<string, string>> = {
  en: {
    fear: `💙 Don't worry — in most cases modern treatment is possible without a big operation. Dr. Amol Lahoti will examine you first and explain everything clearly before any procedure.\n${SCHEME.en}\n\n📞 Call/WhatsApp: ${PHONES.en}`,
    location: `📍 The Vascular Center — Dr. Amol Lahoti\nCentury Hospital, Opposite Central Bus Stand, Chhatrapati Sambhaji Nagar (Aurangabad), Maharashtra.\n📍 Google Location: ${LINKS.google}\n\n📞 Call/WhatsApp: ${PHONES.en}`,
    contact: `📞 Call/WhatsApp: ${PHONES.en}\n\n📍 Century Hospital, Opposite Central Bus Stand, Chhatrapati Sambhaji Nagar (Aurangabad), Maharashtra.\n📍 Google Location: ${LINKS.google}`,
    timings: `🕐 For today's OPD timing please call/WhatsApp: ${PHONES.en}.\n\n📍 Century Hospital, Opposite Central Bus Stand, Chhatrapati Sambhaji Nagar (Aurangabad).`,
    cost: `${SCHEME.en}\n\n📞 Call/WhatsApp: ${PHONES.en} for details.`,
    treatment: `✅ We treat leg pain, heaviness, swelling, varicose veins and thyroid.\n${SCHEME.en}\n\n📞 Call/WhatsApp: ${PHONES.en}`,
    appointment: `📅 To book an appointment, please call/WhatsApp: ${PHONES.en}.\n\n📍 Century Hospital, Opposite Central Bus Stand, Chhatrapati Sambhaji Nagar (Aurangabad).`,
    thanks: `🙏 Thank you! For anything else, call/WhatsApp ${PHONES.en}. Send *Hi* anytime to see the menu.`,
    other: `🙏 Thanks for your message! Our team will help you — please call/WhatsApp: ${PHONES.en}.\n\nSend *Hi* to see the menu.`,
  },
  hi: {
    fear: `💙 घबराइए नहीं — ज़्यादातर मामलों में बिना बड़े ऑपरेशन के आधुनिक इलाज संभव है। डॉ. अमोल लहोटी पहले जांच करेंगे और हर चीज़ अच्छे से समझाएंगे।\n${SCHEME.hi}\n\n📞 कॉल/WhatsApp: ${PHONES.hi}`,
    location: `📍 The Vascular Center — Dr. Amol Lahoti\nसेंचुरी हॉस्पिटल, सेंट्रल बस स्टैंड के सामने, छत्रपति संभाजीनगर (औरंगाबाद), महाराष्ट्र।\n📍 Google Location: ${LINKS.google}\n\n📞 कॉल/WhatsApp: ${PHONES.hi}`,
    contact: `📞 कॉल/WhatsApp: ${PHONES.hi}\n\n📍 सेंचुरी हॉस्पिटल, सेंट्रल बस स्टैंड के सामने, छत्रपति संभाजीनगर (औरंगाबाद)।\n📍 Google Location: ${LINKS.google}`,
    timings: `🕐 OPD समय जानने के लिए कृपया कॉल/WhatsApp करें: ${PHONES.hi}।\n\n📍 सेंचुरी हॉस्पिटल, सेंट्रल बस स्टैंड के सामने, छत्रपति संभाजीनगर।`,
    cost: `${SCHEME.hi}\n\n📞 जानकारी के लिए कॉल/WhatsApp: ${PHONES.hi}`,
    treatment: `✅ हम पैर के दर्द, भारीपन, सूजन, वैरिकोज़ वेन्स और थायरॉइड का इलाज करते हैं।\n${SCHEME.hi}\n\n📞 कॉल/WhatsApp: ${PHONES.hi}`,
    appointment: `📅 अपॉइंटमेंट के लिए कृपया कॉल/WhatsApp करें: ${PHONES.hi}।\n\n📍 सेंचुरी हॉस्पिटल, सेंट्रल बस स्टैंड के सामने, छत्रपति संभाजीनगर।`,
    thanks: `🙏 धन्यवाद! किसी भी जानकारी के लिए कॉल/WhatsApp करें ${PHONES.hi}। मेनू के लिए कभी भी *Hi* भेजें।`,
    other: `🙏 आपके संदेश के लिए धन्यवाद! हमारी टीम आपकी मदद करेगी — कृपया कॉल/WhatsApp करें: ${PHONES.hi}।\n\nमेनू के लिए *Hi* भेजें।`,
  },
  mr: {
    fear: `💙 काळजी करू नका — बहुतेक वेळा मोठ्या ऑपरेशनशिवाय आधुनिक उपचार शक्य असतात. डॉ. अमोल लहोटी आधी तपासणी करतील आणि सर्व काही नीट समजावून सांगतील.\n${SCHEME.mr}\n\n📞 कॉल/WhatsApp: ${PHONES.mr}`,
    location: `📍 The Vascular Center — Dr. Amol Lahoti\nसेंच्युरी हॉस्पिटल, सेंट्रल बस स्टँड समोर, छत्रपती संभाजीनगर (औरंगाबाद), महाराष्ट्र.\n📍 Google Location: ${LINKS.google}\n\n📞 कॉल/WhatsApp: ${PHONES.mr}`,
    contact: `📞 कॉल/WhatsApp: ${PHONES.mr}\n\n📍 सेंच्युरी हॉस्पिटल, सेंट्रल बस स्टँड समोर, छत्रपती संभाजीनगर (औरंगाबाद).\n📍 Google Location: ${LINKS.google}`,
    timings: `🕐 OPD वेळ जाणून घेण्यासाठी कृपया कॉल/WhatsApp करा: ${PHONES.mr}.\n\n📍 सेंच्युरी हॉस्पिटल, सेंट्रल बस स्टँड समोर, छत्रपती संभाजीनगर.`,
    cost: `${SCHEME.mr}\n\n📞 माहितीसाठी कॉल/WhatsApp: ${PHONES.mr}`,
    treatment: `✅ आम्ही पायाचे दुखणे, जडपणा, सूज, व्हेरिकोज व्हेन्स आणि थायरॉईडवर उपचार करतो.\n${SCHEME.mr}\n\n📞 कॉल/WhatsApp: ${PHONES.mr}`,
    appointment: `📅 अपॉइंटमेंटसाठी कृपया कॉल/WhatsApp करा: ${PHONES.mr}.\n\n📍 सेंच्युरी हॉस्पिटल, सेंट्रल बस स्टँड समोर, छत्रपती संभाजीनगर.`,
    thanks: `🙏 धन्यवाद! कोणत्याही माहितीसाठी कॉल/WhatsApp करा ${PHONES.mr}. मेनूसाठी केव्हाही *Hi* पाठवा.`,
    other: `🙏 तुमच्या मेसेजबद्दल धन्यवाद! आमची टीम तुम्हाला मदत करेल — कृपया कॉल/WhatsApp करा: ${PHONES.mr}.\n\nमेनूसाठी *Hi* पाठवा.`,
  },
};

const PROB: Record<string, Record<Lang, string>> = {
  pain: { en: "Leg Pain", hi: "पैर दर्द", mr: "पायात वेदना" },
  heavy: { en: "Heaviness", hi: "भारीपन", mr: "जडपणा" },
  swell: { en: "Leg Swelling", hi: "पैर सूजन", mr: "पायावर सूज" },
  vv: { en: "Varicose Veins", hi: "वैरिकोज़ वेन्स", mr: "व्हेरिकोज व्हेन्स" },
  thyroid: { en: "Thyroid", hi: "थायरॉइड", mr: "थायरॉईड" },
};

function schemeText(prob: string, lang: Lang): string {
  const p = (PROB[prob] || PROB.pain)[lang] || PROB.pain.en;
  const YES: Record<Lang, string> = {
    en: `✅ Yes, we treat ${p} at The Vascular Center — Dr. Amol Lahoti.`,
    hi: `✅ जी हां, ${p} का इलाज The Vascular Center — Dr. Amol Lahoti में किया जाता है।`,
    mr: `✅ होय, ${p} वर The Vascular Center — Dr. Amol Lahoti येथे उपचार केले जातात.`,
  };
  const VIDEO_LABEL: Record<Lang, string> = {
    en: "🎥 Watch this video for full information:",
    hi: "🎥 पूरी जानकारी के लिए यह वीडियो देखें:",
    mr: "🎥 संपूर्ण माहितीसाठी हा व्हिडिओ पहा:",
  };
  let video = "";
  if (prob === "thyroid") video = `\n\n${VIDEO_LABEL[lang]}\n${LINKS.thyroidVideo}`;
  else if (prob === "vv") video = `\n\n${VIDEO_LABEL[lang]}\n${LINKS.vvVideo}`;
  return `${YES[lang]}\n\n${SCHEME[lang]}${video}\n\n${CLINIC_BLOCK}`;
}

// ---------------------------- routing ----------------------------

const GREET = /^(hi+|hii+|hey+|hello+|hlo|helo|hola|hai+|namaste+|namaskar+|namashkar|menu|start|good\s*(morning|afternoon|evening|night)|नमस्ते|नमस्कार|हाय|हॅलो|हेलो|हैलो|👋|🙏)[\s!.,👋🙏]*$/i;

const INTENTS: Array<[string, RegExp]> = [
  ["fear", /\b(darr?|scared?|fear|afraid|tension|ghabra\w*|bhiti)\b|डर|घबरा|भीती|भिती/i],
  ["location", /(location|address|addres|map|kaha\b|kahan|kaha hai|kidhar|kothe|kuthe|pata\b|पता|कहां|कहाँ|कुठे|पत्ता)/i],
  ["contact", /(number|contact|phone|mobile|call\s*(kar|me|us)?|नंबर|संपर्क|फोन)/i],
  ["timings", /(timing|time\b|opd|open|close|kab\s|kitne baje|समय|वेळ|कब\b|कधी)/i],
  ["cost", /(cost|price|fees?|charge|kharcha|kitna|free|scheme|yojana|ayushman|खर्च|फीस|पैसे|कितना|किती|मुफ़?्?त|मोफत|योजना|योजने|आयुष्मान)/i],
  ["appointment", /(appointment|apointment|booking|book\b|milna|milne|bhet|अपॉइंटमेंट|बुक|भेट)/i],
  ["treatment", /(treatment|ilaj|ilaaj|upchar|operation|surgery|varicose|vein|dard|sujan|suja|sujha|bhari(pan)?|jad(pana)?|swelling|pain|heaviness|इलाज|उपचार|ऑपरेशन|सर्जरी|दर्द|सूजन|सूज|वेदना|जडपणा|भारीपन)/i],
  ["thanks", /^(thank(s| you)?|thx|tnx|dhanyavad|dhanyawad|shukriya|ok(ay)? thanks?|धन्यवाद|शुक्रिया)[\s!.🙏]*$/i],
];
const MR_HINT = /(कुठे|कधी|आहे|किती|मोफत|कागदपत्र|तुम्ह|माझ|वेळ|पाठव)/;
const DEVA = /[\u0900-\u097F]/;
// Roman-script language hints: "mujhe dar lagta hai" -> Hindi, "mala tras ahe" -> Marathi
const HI_ROMAN = /\b(mujhe|mujhko|mera|meri|mere|hamko|hume|kya|kaise|kyu|kyun|kyon|nahi|nahin|hai|hain|hoga|hota|hoti|lagta|lagti|chahiye|karna|karana|karwana|batao|bataiye|bataye|kab|ilaj|ilaaj|dard|sujan|paisa|paise)\b/i;
const MR_ROMAN = /\b(mala|majha|mazha|maza|amhala|tumhala|ahe|aahe|nahi ahe|kasa|kashi|kuthe|kiti|pahije|hoto|hote|karaycha|karayche|dukhte|dukhtay|sujali|payat|tras)\b/i;

function localIntent(t: string): string {
  for (const [name, re] of INTENTS) if (re.test(t)) return name;
  return "";
}

// ---------------------------- language memory (Supabase) ----------------------------

async function setLang(db: any, userId: string, lang: Lang): Promise<void> {
  try {
    await db.from("wa_bot_lang").upsert(
      { user_id: userId, lang, updated_at: new Date().toISOString() },
      { onConflict: "user_id" }
    );
  } catch { /* non-fatal */ }
}

async function getLang(db: any, userId: string): Promise<Lang | ""> {
  try {
    const { data } = await db.from("wa_bot_lang").select("lang").eq("user_id", userId).maybeSingle();
    const l = data?.lang;
    return l === "en" || l === "hi" || l === "mr" ? l : "";
  } catch {
    return "";
  }
}

// ---------------------------- senders ----------------------------

/** Send an interactive (buttons/list) payload directly via Graph. Returns provider msg id. */
async function sendInteractive(creds: OrgCredentials, payload: Record<string, unknown>): Promise<string | undefined> {
  const res = await fetch(`${GRAPH}/${creds.waPhoneNumberId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${creds.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ messaging_product: "whatsapp", ...payload }),
    signal: AbortSignal.timeout(10000),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok) {
    console.error("menu-bot sendInteractive failed:", JSON.stringify(j?.error ?? j));
    return undefined;
  }
  return j?.messages?.[0]?.id;
}

/** Log an outbound bot message into the inbox (mirrors deliver() in webhook.ts). */
async function logOutbound(db: any, creds: OrgCredentials, conv: any, text: string, providerId?: string) {
  try {
    await db.from("messages").insert({
      org_id: creds.orgId,
      conversation_id: conv.id,
      direction: "out",
      body: text,
      msg_type: "text",
      provider_msg_id: providerId,
      is_automated: true,
      status: "sent",
      source: "automation",
    });
    await db
      .from("conversations")
      .update({ last_message_at: new Date().toISOString(), last_message_text: text.slice(0, 200) })
      .eq("id", conv.id);
  } catch (e) {
    console.error("menu-bot logOutbound failed:", e);
  }
}

// ---------------------------- payload builders ----------------------------

function languageMenuPayload(to: string, profileName: string) {
  const first = profileName ? profileName.split(" ")[0] : "";
  const hello = first ? `Hi ${first}! 🙏` : "Hi! 🙏";
  return {
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: `${hello} Welcome to The Vascular Center — Dr. Amol Lahoti.\n\nPlease choose your language\nकृपया अपनी भाषा चुनें\nकृपया तुमची भाषा निवडा 👇` },
      action: {
        buttons: [
          { type: "reply", reply: { id: "lang_en", title: "English" } },
          { type: "reply", reply: { id: "lang_hi", title: "हिंदी" } },
          { type: "reply", reply: { id: "lang_mr", title: "मराठी" } },
        ],
      },
    },
  };
}

function problemListPayload(to: string, lang: Lang) {
  const T: Record<Lang, { body: string; btn: string; sec: string; rows: [string, string][] }> = {
    en: {
      body: "What problem are you facing?", btn: "Select", sec: "Problems",
      rows: [["prob_pain_en", "Leg Pain"], ["prob_heavy_en", "Heaviness"], ["prob_swell_en", "Leg Swelling"], ["prob_vv_en", "Varicose Veins"], ["prob_thyroid_en", "Thyroid"]],
    },
    hi: {
      body: "आपको क्या समस्या हो रही है?", btn: "चुनें", sec: "समस्याएं",
      rows: [["prob_pain_hi", "पैर दर्द"], ["prob_heavy_hi", "भारीपन"], ["prob_swell_hi", "पैर सूजन"], ["prob_vv_hi", "वैरिकोज़ वेन्स"], ["prob_thyroid_hi", "थायरॉइड"]],
    },
    mr: {
      body: "तुम्हाला कोणती समस्या आहे?", btn: "निवडा", sec: "समस्या",
      rows: [["prob_pain_mr", "पायात वेदना"], ["prob_heavy_mr", "जडपणा"], ["prob_swell_mr", "पायावर सूज"], ["prob_vv_mr", "व्हेरिकोज व्हेन्स"], ["prob_thyroid_mr", "थायरॉईड"]],
    },
  };
  const cfg = T[lang] || T.en;
  return {
    to,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: cfg.body },
      action: { button: cfg.btn, sections: [{ title: cfg.sec, rows: cfg.rows.map((r) => ({ id: r[0], title: r[1] })) }] },
    },
  };
}

// ---------------------------- main entry ----------------------------

/**
 * Call from handleWhatsApp() for each message AFTER insertInbound() succeeded
 * (so duplicates never reach here).
 *   "handled"    => bot replied instantly from Vercel.
 *   "forward_ai" => free text / ad message; n8n will answer.
 *   "ignore"     => media/unsupported; nothing to do.
 */
export async function handleMenuBot(
  db: any,
  creds: OrgCredentials,
  conv: any,
  lead: any,
  msg: any,
  profileName: string
): Promise<MenuBotResult> {
  try {
    if (!msg?.from || !creds.accessToken || !creds.waPhoneNumberId) return "forward_ai";
    if (lead?.is_blocked || lead?.is_spam) return "ignore";

    const from: string = msg.from;
    let text = "";
    let choiceId = "";
    if (msg.type === "text") text = msg.text?.body || "";
    else if (msg.type === "button") text = msg.button?.text || "";
    else if (msg.type === "interactive") {
      choiceId = msg.interactive?.button_reply?.id || msg.interactive?.list_reply?.id || "";
    } else return "ignore"; // image/video/audio/document -> team handles manually

    // 1) language chosen -> problem list
    if (choiceId.startsWith("lang_")) {
      const lang = (["en", "hi", "mr"].includes(choiceId.slice(5)) ? choiceId.slice(5) : "en") as Lang;
      await setLang(db, from, lang);
      const payload = problemListPayload(from, lang);
      const pid = await sendInteractive(creds, payload);
      await logOutbound(db, creds, conv, payload.interactive.body.text, pid);
      return "handled";
    }

    // 2) problem chosen -> clinic info + scheme reply
    if (choiceId.startsWith("prob_")) {
      const parts = choiceId.split("_"); // prob_pain_hi / prob_thyroid_en
      const lang = (["en", "hi", "mr"].includes(parts[2]) ? parts[2] : "en") as Lang;
      await setLang(db, from, lang);
      const body = schemeText(parts[1] || "pain", lang);
      const pid = await sendText(
        { phoneNumberId: creds.waPhoneNumberId, businessId: creds.waBusinessId, accessToken: creds.accessToken },
        from,
        body
      );
      await logOutbound(db, creds, conv, body, pid);
      return "handled";
    }

    const t = (text || "").trim();
    if (!t) return "ignore";

    // 3) greeting -> welcome + language menu
    if (GREET.test(t)) {
      const payload = languageMenuPayload(from, profileName);
      const pid = await sendInteractive(creds, payload);
      await logOutbound(db, creds, conv, payload.interactive.body.text, pid);
      return "handled";
    }

    // 4) keyword intent -> canned reply, zero AI
    const intent = localIntent(t);
    if (intent) {
      let lang: Lang;
      if (MR_HINT.test(t)) lang = "mr";
      else if (DEVA.test(t)) lang = (await getLang(db, from)) === "mr" ? "mr" : "hi";
      else if (MR_ROMAN.test(t)) lang = "mr";
      else if (HI_ROMAN.test(t)) lang = "hi";
      else lang = (await getLang(db, from)) || "en";
      const body = CANNED[lang][intent] || CANNED[lang].other;
      const pid = await sendText(
        { phoneNumberId: creds.waPhoneNumberId, businessId: creds.waBusinessId, accessToken: creds.accessToken },
        from,
        body
      );
      await logOutbound(db, creds, conv, body, pid);
      return "handled";
    }

    // 5) everything else (incl. ad "more info" message, typed "thyroid") -> n8n
    return "forward_ai";
  } catch (e) {
    console.error("menu-bot error:", e);
    return "forward_ai"; // fail open: n8n still answers
  }
}
