export type UserLanguage = 'english' | 'hindi' | 'hinglish';
export type PreferredLanguage = 'english' | 'auto' | 'hinglish' | 'hindi';

export function getStoredLanguagePreference(): PreferredLanguage {
  try {
    const stored = localStorage.getItem('notibook_lang_pref');
    if (stored && ['english', 'auto', 'hinglish', 'hindi'].includes(stored)) {
      return stored as PreferredLanguage;
    }
  } catch {}
  return 'auto';
}

export function setStoredLanguagePreference(pref: PreferredLanguage): void {
  try {
    localStorage.setItem('notibook_lang_pref', pref);
  } catch {}
}

// Hindi/Devanagari character detection
const HINDI_DEVANAGARI_RE = /[\u0900-\u097F]/;
// Common Hindi words in Roman script (Hinglish markers) - distinct words only, never pure English words like "save"
const HINGLISH_WORDS_RE = /\b(rupaye|rupee|mujhe|denge|diya|dena|chahiye|hai|hain|ka|ke|ki|ko|ne|se|yeh|woh|kya|aur|nahi|theek|accha|haan|bata|likho|rakho|karo|kardo|likh|daal|daalo|batao|bolta|suno|sunlo|suniye|sunna|bol|bolo|bhai|yaar|arrey|oye|jee|ji)\b/i;

/**
 * Detect language from text. Returns 'hindi', 'hinglish', or 'english'.
 */
export function detectLanguage(text?: string, _preferredLang?: PreferredLanguage): UserLanguage {
  if (!text || text.trim().length === 0) return 'english';
  const t = text.trim();
  if (HINDI_DEVANAGARI_RE.test(t)) return 'hindi';
  if (HINGLISH_WORDS_RE.test(t)) return 'hinglish';
  return 'english';
}

export function formatLocalizedResponse(
  lang: UserLanguage,
  templates: {
    hindi?: string;
    hinglish?: string;
    english: string;
  }
): string {
  if (lang === 'hindi' && templates.hindi) return templates.hindi;
  if (lang === 'hinglish' && templates.hinglish) return templates.hinglish;
  return templates.english;
}

export function getWakeGreetingText(lang?: UserLanguage): string {
  if (lang === 'hindi') return 'हाँ, मैं सुन रहा हूँ।';
  if (lang === 'hinglish') return 'Haan, main sun raha hoon.';
  return 'Yes, I am listening.';
}

export function toDevanagariForHindiTTS(text: string): string {
  return prepareTextForTTS(text, 'hindi');
}

export function prepareEnglishForTTS(text: string): string {
  return prepareTextForTTS(text, 'english');
}

export function prepareTextForTTS(text: string, lang?: string): string {
  if (!text) return '';
  let processed = text;

  const isHindiOrHinglish = lang === 'hindi' || lang === 'hinglish' || /[\u0900-\u097F]/.test(text);

  if (isHindiOrHinglish) {
    if (/[\u0900-\u097F]/.test(processed)) {
      processed = processed.replace(/₹\s*(\d+(?:,\d+)*(?:\.\d+)?)/g, (_, num) => {
        return `${String(num).replace(/,/g, '')} रुपये`;
      });
    } else {
      processed = processed.replace(/₹\s*(\d+(?:,\d+)*(?:\.\d+)?)/g, (_, num) => {
        return `${String(num).replace(/,/g, '')} rupees`;
      });
    }
  } else {
    processed = processed.replace(/₹\s*(\d+(?:,\d+)*(?:\.\d+)?)/g, (_, num) => {
      return `${String(num).replace(/,/g, '')} rupees`;
    });
  }

  processed = processed.replace(/#INV-(\d+)/gi, 'Invoice $1');
  processed = processed.replace(/[*#`_~]/g, '');
  return processed.replace(/\s+/g, ' ').trim();
}

export const LocalizedClarifications = {
  whichCustomer: (_lang?: UserLanguage) => 'Which customer are you referring to?',
  howMuchAmount: (_lang?: UserLanguage) => 'What is the transaction amount?',
  creditOrDebit: (_lang?: UserLanguage) =>
    'Is this a receivable (money owed to you) or a payable (money you owe)?',
  customerNotFound: (name: string, _lang?: UserLanguage) =>
    `Could not find any customer named "${name}".`,
  genericError: (details: string, _lang?: UserLanguage) =>
    `Sorry, this action could not be completed: ${details}`,
};

export interface BalanceDisplayInfo {
  prevLabel: string;
  prevAmount: number;
  prevFormatted: string;
  newLabel: string;
  newAmount: number;
  newFormatted: string;
  statusSummary: string;
  isPayable: boolean;
  isReceivable: boolean;
  isSettled: boolean;
}

/**
 * Returns formatted positive amounts and intuitive labels for Payable and Receivable states.
 * - Always displays amounts positively (e.g. Previous Payable ₹0 → New Payable ₹1,000).
 * - Generates clear natural-language statements (e.g. "You owe Amit ₹1,000." or "Amit owes you ₹750.").
 */
export function getBalanceDisplayInfo(
  prevBal: number,
  newBal: number,
  personName: string,
  intent?: string,
  lang: 'english' | 'hindi' | 'hinglish' = 'english'
): BalanceDisplayInfo {
  const isHi = lang === 'hindi';
  const isPayableIntent = intent === 'ADD_PAYABLE' || intent === 'ADD_PAYMENT_GIVEN';
  const isReceivableIntent = intent === 'ADD_RECEIVABLE' || intent === 'CREATE_SALE';

  // Format Previous Balance
  let prevLabel = isHi ? 'पिछला हिसाब' : 'Previous Balance';
  const prevAmount = Math.abs(prevBal);

  if (prevBal < 0) {
    prevLabel = isHi ? 'पिछली देनदारी (Payable)' : 'Previous Payable';
  } else if (prevBal > 0) {
    prevLabel = isHi ? 'पिछली लेनदारी (Receivable)' : 'Previous Receivable';
  } else {
    if (isPayableIntent) {
      prevLabel = isHi ? 'पिछली देनदारी (Payable)' : 'Previous Payable';
    } else if (isReceivableIntent) {
      prevLabel = isHi ? 'पिछली लेनदारी (Receivable)' : 'Previous Receivable';
    }
  }

  // Format New Balance
  const newAmount = Math.abs(newBal);
  let newLabel = isHi ? 'नया हिसाब' : 'New Balance';
  let statusSummary = '';

  if (newBal < 0) {
    newLabel = isHi ? 'नई देनदारी (Payable)' : 'New Payable';
    statusSummary = isHi
      ? `आपको ${personName} को ₹${newAmount.toLocaleString('en-IN')} देने हैं।`
      : `You owe ${personName} ₹${newAmount.toLocaleString('en-IN')}.`;
  } else if (newBal > 0) {
    newLabel = isHi ? 'नई लेनदारी (Receivable)' : 'New Receivable';
    statusSummary = isHi
      ? `${personName} से आपको ₹${newAmount.toLocaleString('en-IN')} लेने हैं।`
      : `${personName} owes you ₹${newAmount.toLocaleString('en-IN')}.`;
  } else {
    newLabel = isHi ? 'नया हिसाब' : 'New Balance';
    statusSummary = isHi
      ? `${personName} का खाता पूरी तरह चुकता है।`
      : `Account with ${personName} is fully settled.`;
  }

  return {
    prevLabel,
    prevAmount,
    prevFormatted: `₹${prevAmount.toLocaleString('en-IN')}`,
    newLabel,
    newAmount,
    newFormatted: `₹${newAmount.toLocaleString('en-IN')}`,
    statusSummary,
    isPayable: newBal < 0,
    isReceivable: newBal > 0,
    isSettled: newBal === 0,
  };
}

export function cleanPartyOrCustomerName(name: string): string {
  if (!name) return '';
  return name
    .trim()
    .replace(/^(?:mr\.?|mrs\.?|ms\.?|customer|named|called)\s+/i, '')
    .replace(/(?:'s|\s+account|\s+ledger)$/i, '')
    .trim();
}

const ENGLISH_NUMBER_WORDS: Record<string, number> = {
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

/**
 * Parses explicit numeric or spoken English financial amounts (e.g., "1000", "a thousand", "another thousand",
 * "2.5 thousand", "five hundred", "750", "1500") without ever mistaking indefinite articles ("a", "one") for ₹1.
 */
export function parseSpokenIndianAmount(rawText: string): number | null {
  if (!rawText || !rawText.trim()) return null;
  const lower = rawText.toLowerCase().trim();

  // 1. Self-repair / modification ("actually make that 1500", "change it to 1500", "make it 1500")
  const correctionMatch = lower.match(
    /(?:actually\s+make\s+that|make\s+that|make\s+it|change\s+(?:it|that|the\s+amount)\s+to|update\s+(?:it|that)\s+to)\s*(?:₹|rs\.?|inr)?\s*(\d+(?:,\d+)*(?:\.\d+)?)/i
  );
  if (correctionMatch && correctionMatch[1]) {
    const val = parseFloat(correctionMatch[1].replace(/,/g, ''));
    if (!isNaN(val) && val > 0) return val;
  }

  // 2. "a thousand" / "another thousand" / "one thousand" / "a hundred" / "one hundred"
  if (/\b(?:a|an|one|another)\s+thousand\b/i.test(lower)) {
    const extraMatch = lower.match(/\b(?:a|an|one|another)\s+thousand\s+(?:and\s+)?(\d+)/i);
    if (extraMatch && extraMatch[1]) {
      return 1000 + parseFloat(extraMatch[1]);
    }
    return 1000;
  }
  if (/\b(?:a|an|one|another)\s+hundred\b/i.test(lower)) {
    return 100;
  }
  if (/\bhalf\s+a\s+thousand\b/i.test(lower)) {
    return 500;
  }

  // 3. Numeric with multiplier: "2.5 thousand", "5 hundred", "1.5k"
  const numMultMatch = lower.match(/(\d+(?:,\d+)*(?:\.\d+)?)\s*(thousand|hundred|lakh|k)\b/i);
  if (numMultMatch) {
    const base = parseFloat(numMultMatch[1].replace(/,/g, ''));
    const unit = numMultMatch[2].toLowerCase();
    if (!isNaN(base) && base > 0) {
      if (unit === 'thousand' || unit === 'k') return Math.round(base * 1000);
      if (unit === 'hundred') return Math.round(base * 100);
      if (unit === 'lakh') return Math.round(base * 100000);
    }
  }

  // 4. Spoken English word multiplier: "five hundred", "two thousand", "fifteen hundred"
  const wordMultMatch = lower.match(
    /\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty)\s+(thousand|hundred)\b/i
  );
  if (wordMultMatch) {
    const base = ENGLISH_NUMBER_WORDS[wordMultMatch[1].toLowerCase()];
    const mult = wordMultMatch[2].toLowerCase() === 'thousand' ? 1000 : 100;
    if (base) return base * mult;
  }

  // 5. Explicit digits (ignoring 10-digit phone numbers)
  const digitMatches = Array.from(
    lower.matchAll(/(?:₹|rs\.?|inr|\$)?\s*(\d{1,3}(?:,\d{2,3})+|\d+(?:\.\d+)?)\s*(?:₹|rs\.?|inr|rupees|dollars)?/gi)
  );
  for (const m of digitMatches) {
    const rawNum = m[1].replace(/,/g, '');
    if (rawNum.length >= 10) continue;
    const parsed = parseFloat(rawNum);
    if (!isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return null;
}

export function isConfirmationUtterance(text: string): boolean {
  const clean = text.trim().toLowerCase().replace(/[.,!?]/g, '').replace(/\s+/g, ' ');
  const exactConfirmations = new Set([
    'yes',
    'yep',
    'yeah',
    'sure',
    'confirm',
    'confirmed',
    'save',
    'save it',
    'yes save it',
    'yes please',
    'yes confirm',
    'do it',
    'proceed',
    'ok save',
    'okay save',
    'go ahead',
    'confirm and save',
    'approve',
    'correct',
    'that is correct',
    'right',
    'acchajee',
    'accha jee',
    'accha ji',
    'acchajee save',
    'acchajee save 1',
    'accha ji save',
    'save 1',
    // Hindi / Hinglish phrases
    'haan',
    'haan ji',
    'haanji',
    'ha',
    'save karo',
    'save kardo',
    'haan save karo',
    'haan save kardo',
    'theek hai',
    'accha',
    'kardo',
    'kar do',
    'likh lo',
    'likho',
    'daal do',
    'हाँ',
    'हां',
    'हाँ जी',
    'हां जी',
    'हाँ सेव कर दो',
    'हां सेव कर दो',
    'हाँ सेव करो',
    'हां सेव करो',
    'सेव कर दो',
    'सेव करो',
    'कर दो',
    'करो',
    'ठीक है',
    'लिख लो',
    'दर्ज कर दो',
    'दर्ज करो',
    'कन्फर्म',
    'कन्फर्म करो',
    'सेव',
  ]);
  if (exactConfirmations.has(clean)) return true;
  // Also check if text starts with affirmative Hindi/English words
  if (/^(haan|haanji|yes|save|haan save|हाँ|हां|सेव|acchajee|accha\s*ji|theek\s*hai)\b/i.test(clean)) return true;
  if (/\b(acchajee|accha\s*ji|theek\s*hai)?\s*save\s*(it|this|1|one|karo|kardo|kar\s*do)?\b/i.test(clean)) return true;
  return false;
}

export function isCancellationUtterance(text: string): boolean {
  const clean = text.trim().toLowerCase().replace(/[.,!?]/g, '').replace(/\s+/g, ' ');
  const exactCancellations = new Set([
    'no',
    'nope',
    'cancel',
    'cancel it',
    'cancel that',
    'stop',
    'abort',
    'dont save',
    "don't save",
    'never mind',
    'discard',
    'no cancel',
    'do not save',
    // Hindi / Hinglish phrases
    'nahi',
    'nahin',
    'nahi karo',
    'nahi karna',
    'mat karo',
    'mat save karo',
    'cancel karo',
    'cancel kardo',
    'radd karo',
    'radd kardo',
    'rehne do',
    'nahin rehne do',
    'नहीं',
    'मत करो',
    'मत सेव करो',
    'रद्द करो',
    'रद्द कर दो',
    'रहने दो',
    'कैंसिल',
    'कैंसिल करो',
    'कैंसिल कर दो',
  ]);
  if (exactCancellations.has(clean)) return true;
  if (/^(nahi|no|cancel|mat|नहीं|रद्द|कैंसिल)\b/i.test(clean)) return true;
  return false;
}
