import { Product } from '../types';

export interface MatchedCatalogueItem {
  product: Product;
  requestedQty: number;
  confidence: number;
  matchedName: string;
}

export interface ParseBillingIntentResult {
  action: 'ADD_ITEMS' | 'UPDATE_QTY' | 'REMOVE_ITEM' | 'CLEAR_BILL' | 'OPEN_BILLING' | 'CLARIFY' | 'NONE';
  items?: MatchedCatalogueItem[];
  unmatchedItems?: string[];
  customerName?: string;
  targetProduct?: Product;
  targetProductName?: string;
  newQty?: number;
  deltaQty?: number;
  removeQty?: number;
  removeAll?: boolean;
  clarificationMessage?: string;
  rawText: string;
}

export const NUMBER_MAP: Record<string, number> = {
  // English words
  'a': 1,
  'an': 1,
  'one': 1,
  'two': 2,
  'three': 3,
  'four': 4,
  'five': 5,
  'six': 6,
  'seven': 7,
  'eight': 8,
  'nine': 9,
  'ten': 10,
  'eleven': 11,
  'twelve': 12,
  'thirteen': 13,
  'fourteen': 14,
  'fifteen': 15,
  'sixteen': 16,
  'seventeen': 17,
  'eighteen': 18,
  'nineteen': 19,
  'twenty': 20,
  'twenty five': 25,
  'twenty-five': 25,
  'thirty': 30,
  'forty': 40,
  'fifty': 50,
  'hundred': 100,
  'dozen': 12,

  // Hindi / Hinglish words
  'ek': 1,
  'do': 2,
  'teen': 3,
  'tin': 3,
  'chaar': 4,
  'char': 4,
  'paanch': 5,
  'panch': 5,
  'chhah': 6,
  'chhe': 6,
  'che': 6,
  'saat': 7,
  'sat': 7,
  'aath': 8,
  'ath': 8,
  'nau': 9,
  'das': 10,
  'gyarah': 11,
  'barah': 12,
  'terah': 13,
  'chaudah': 14,
  'pandrah': 15,
  'solah': 16,
  'satrah': 17,
  'atharah': 18,
  'unnis': 19,
  'bees': 20,
  'pachis': 25,
  'tis': 30,
  'chalis': 40,
  'pachaas': 50,
  'pachas': 50,
  'sau': 100,
  'aadha dozen': 6,
  'aadha darjan': 6,
  'darjan': 12,
};

const ALL_NUMBERS_REGEX_PART =
  'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|hundred|dozen|ek|do|teen|tin|chaar|char|paanch|panch|chhah|chhe|che|saat|sat|aath|ath|nau|das|gyarah|barah|terah|chaudah|pandrah|solah|satrah|atharah|unnis|bees|pachis|tis|chalis|pachas|pachaas|sau|darjan';

// Common plural suffixes to strip for canonical stemming
const STEM_RULES: Array<[RegExp, string]> = [
  [/ies$/i, 'y'],       // copies -> copy
  [/ves$/i, 'f'],       // knives -> knife
  [/boxes$/i, 'box'],
  [/watches$/i, 'watch'],
  [/brushes$/i, 'brush'],
  [/glasses$/i, 'glass'],
  [/pencils$/i, 'pencil'],
  [/pens$/i, 'pen'],
  [/notebooks$/i, 'notebook'],
  [/biscuits$/i, 'biscuit'],
  [/books$/i, 'book'],
  [/rulers$/i, 'ruler'],
  [/erasers$/i, 'eraser'],
  [/sharpeners$/i, 'sharpener'],
  [/markers$/i, 'marker'],
  [/papers$/i, 'paper'],
  [/s$/i, ''],          // generic plural s
];

export function stemWord(word: string): string {
  const w = word.toLowerCase().trim();
  if (w.length <= 3) return w;
  for (const [regex, repl] of STEM_RULES) {
    if (regex.test(w)) {
      return w.replace(regex, repl);
    }
  }
  return w;
}

// Stop words and filler tokens to ignore when searching
const FILLER_TOKENS = new Set([
  'add', 'please', 'karo', 'kar', 'do', 'de', 'daal', 'daalo', 'dal', 'chahiye',
  'mujhe', 'humko', 'want', 'i', 'need', 'to', 'in', 'bill', 'billing', 'screen',
  'table', 'list', 'into', 'for', 'from', 'ke', 'ka', 'ki', 'ko', 'se', 'pe',
  'piece', 'pieces', 'pcs', 'pc', 'packet', 'packets', 'pkt', 'box', 'boxes',
  'dibba', 'dibbe', 'nag', 'item', 'items', 'aur', 'and', 'also', 'bhi', 'tatha',
  'wala', 'wali', 'wale', 'bhai', 'ji', 'sir', 'sell', 'bech', 'becho', 'becha',
  'le', 'lo', 'lena', 'dena', 'hai', 'hain', 'ho', 'tha', 'the', 'quantity', 'qty',
  'okay', 'ok', 'yes', 'thank', 'you', 'thanks', 'hmm', 'hello', 'hi'
]);

/**
 * Conversational filler and confirmation phrases to ignore completely
 */
export const FILLER_PHRASES = new Set([
  'okay', 'ok', 'okey', 'k', 'okays',
  'yes', 'yeah', 'yep', 'ha', 'haan', 'sahi',
  'please', 'kripya', 'kripya karke',
  'thank you', 'thanks', 'dhanyawad', 'shukriya',
  'hmm', 'hmmm', 'umm', 'um', 'aha',
  'hello', 'hi', 'hey', 'namaste', 'namaskar',
  'alright', 'all right', 'fine', 'sure', 'theek hai', 'thik hai', 'achha', 'accha',
  'now', 'then', 'so', 'well', 'got it',
  'you must tell', 'tell me',
  'at collection', 'collection', 'at counter', 'counter',
]);

/**
 * Command intent phrases that describe user intentions and must NEVER be treated as product names
 */
export const COMMAND_INTENT_PATTERNS = [
  /^(?:i\s+(?:want\s+to\s+)?|please\s+|can\s+you\s+|jarvis\s+|hey\s+jarvis\s+|so\s+)?(?:create|make|prepare|generate|start|open)\s+(?:a|an|the|new\s+)?(?:bill|invoice|billing)(?:\s+(?:at\s+collection|collection|at\s+counter|counter|screen|tab|page))?/i,
  /^(?:i\s+)?(?:create|make|prepare|generate|start|open)\s+a?\s*(?:new\s*)?(?:bill|invoice)(?:\s+(?:at\s+collection|collection|at\s+counter|counter|for))?/i,
  // "I create a bill at collection" — first-person with "at collection" suffix
  /^i\s+(?:create|make|want\s+to\s+create|want\s+to\s+make)\s+(?:a|an|the|new\s+)?(?:bill|invoice|billing)(?:\s+at\s+\w+)?/i,
  /^(?:add\s+these\s+items|add\s+items|add\s+following|items\s+are|where\s+the\s+bill\s+contains|the\s+bill\s+contains|bill\s+contains|contains)/i,
  /^(?:bill\s+banao|naya\s+bill\s+banao|billing\s+kholo|bill\s+kholo|parchi\s+banao|bill\s+mein\s+add\s+karo|bill\s+me\s+daalo)/i,
  /^(?:collection|at\s+collection|counter|at\s+counter)$/i,
];

/**
 * Checks if a trimmed phrase is purely a filler or command phrase
 */
export function isFillerOrCommandPhrase(text: string): boolean {
  const norm = text.toLowerCase().replace(/^[.,;:!?\s]+|[.,;:!?\s]+$/g, '').trim();
  if (!norm) return true;
  if (FILLER_PHRASES.has(norm)) return true;
  for (const pat of COMMAND_INTENT_PATTERNS) {
    if (pat.test(norm)) return true;
  }
  if (
    /^(?:i\s+)?(?:create|make|prepare|generate|start|open)\s+(?:a|an|the\s+)?(?:new\s+)?(?:bill|invoice|billing)/i.test(norm) ||
    /^(?:collection|at\s+collection|counter|at\s+counter)/i.test(norm)
  ) {
    return true;
  }
  return false;
}

/**
 * Normalizes text and tokenizes into significant stems
 */
export function extractSignificantTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .map(w => w.trim())
    .filter(w => w.length > 1 && !FILLER_TOKENS.has(w) && NUMBER_MAP[w] === undefined && !/^\d+$/.test(w))
    .map(stemWord);
}

/**
 * Match a spoken phrase or item description against the catalogue
 */
export function matchProductInCatalogue(
  query: string,
  catalog: Product[]
): { product: Product; confidence: number; candidates?: Product[] } | null {
  if (!query || catalog.length === 0) return null;

  const rawQuery = query.toLowerCase().replace(/[.,!?]+$/, '').trim();
  if (isFillerOrCommandPhrase(rawQuery)) return null;

  const queryTokens = extractSignificantTokens(rawQuery);
  if (queryTokens.length === 0 && !rawQuery) return null;

  let bestMatch: Product | null = null;
  let highestScore = 0;
  const scoredMatches: Array<{ product: Product; score: number }> = [];

  for (const prod of catalog) {
    const prodNameLower = prod.name.toLowerCase();
    const prodTokens = extractSignificantTokens(prod.name);
    const prodSku = (prod.sku || '').toLowerCase();
    const prodCategory = (prod.category || '').toLowerCase();

    // 1. Exact match
    if (prodNameLower === rawQuery) {
      return { product: prod, confidence: 1.0 };
    }

    // 2. Exact stem match (e.g. "biscuits" -> "biscuit", "pencils" -> "pencil")
    if (stemWord(prodNameLower) === stemWord(rawQuery)) {
      return { product: prod, confidence: 0.98 };
    }

    // 3. SKU match
    if (prodSku && (prodSku === rawQuery || rawQuery.includes(prodSku))) {
      return { product: prod, confidence: 0.98 };
    }

    // 4. Substring match (whole query inside prodName, min length 4)
    if (prodNameLower.includes(rawQuery) && rawQuery.length >= 4) {
      const score = 0.90 + (rawQuery.length / prodNameLower.length) * 0.08;
      if (score > highestScore) {
        highestScore = score;
        bestMatch = prod;
      }
      scoredMatches.push({ product: prod, score });
      continue;
    }

    // 5. Token Overlap & Stem Matching
    if (queryTokens.length > 0) {
      let matchedTokenCount = 0;
      for (const qToken of queryTokens) {
        if (qToken.length <= 1) continue;

        // Exact token match
        if (prodTokens.includes(qToken)) {
          matchedTokenCount += 1.0;
          continue;
        }

        // Stem match (e.g. "pens" -> "pen", "notebooks" -> "notebook", "pencils" -> "pencil")
        if (prodTokens.some(pt => stemWord(pt) === stemWord(qToken))) {
          matchedTokenCount += 1.0;
          continue;
        }

        // Strict prefix match: ONLY when both tokens are at least 4 chars long
        if (prodTokens.some(pt => {
          if (pt.length < 4 || qToken.length < 4) return false;
          return pt.startsWith(qToken) || qToken.startsWith(pt);
        })) {
          matchedTokenCount += 0.8;
          continue;
        }

        // Category relevance bonus
        if (prodCategory.includes(qToken) && qToken.length >= 4) {
          matchedTokenCount += 0.2;
        }
      }

      const coverage = matchedTokenCount / queryTokens.length;
      if (coverage >= 0.5 && (queryTokens.length > 1 || matchedTokenCount >= 0.8)) {
        const score = 0.65 + (coverage * 0.30);
        if (score > highestScore) {
          highestScore = score;
          bestMatch = prod;
        }
        scoredMatches.push({ product: prod, score });
      }
    }
  }

  if (bestMatch && highestScore >= 0.65) {
    const closeCandidates = scoredMatches
      .filter(m => m.score >= 0.70 && Math.abs(m.score - highestScore) <= 0.06)
      .map(m => m.product);

    return {
      product: bestMatch,
      confidence: highestScore,
      candidates: closeCandidates.length > 1 ? closeCandidates : undefined,
    };
  }

  return null;
}

/**
 * Parses numbers and quantity indicators anywhere in the clause
 * Supports leading numbers ("ten Apsara pencils") and trailing numbers ("Apsara pencils ten")
 */
export function parseQuantity(segment: string): { qty: number; remainingText: string } {
  let text = segment.replace(/[.,!?]+$/, '').trim();

  // Pattern 1: Leading quantity (e.g. "two notebooks", "2 notebooks", "for two notebooks", "five A4 papers")
  const leadingRegex = new RegExp(
    `^(?:for\\s+|with\\s+|of\\s+|i\\s+want\\s+|give\\s+me\\s+|mujhe\\s+|humko\\s+|please\\s+)?(\\d+|${ALL_NUMBERS_REGEX_PART})\\s+(?:pieces?\\s+of|pcs?\\s+of|packets?\\s+of|boxes\\s+of|can\\s+of|bag\\s+of|dibba\\s+of|of\\s+)?(.*)`,
    'i'
  );
  const leadingMatch = text.match(leadingRegex);
  if (leadingMatch) {
    const rawVal = leadingMatch[1].toLowerCase();
    const qty = NUMBER_MAP[rawVal] || parseInt(rawVal, 10);
    if (!isNaN(qty) && qty > 0) {
      return {
        qty,
        remainingText: leadingMatch[2].trim(),
      };
    }
  }

  // Pattern 2: Trailing quantity (e.g. "Apsara pencils ten", "biscuits five", "pencils 10", "notebook do")
  const trailingRegex = new RegExp(
    `(.*?)\\s+(?:ke\\s+|ka\\s+|ki\\s+|me\\s+se\\s+|se\\s+)?(\\d+|${ALL_NUMBERS_REGEX_PART})\\s*(?:pieces?|pcs?|nag|packet|packets|taad|can|bag|boxes|box)?(?:\\s+(?:chahiye|add\\s+karo|daal\\s+do|becho|becha))?$`,
    'i'
  );
  const trailingMatch = text.match(trailingRegex);
  if (trailingMatch) {
    const prefixText = trailingMatch[1].trim();
    const rawVal = trailingMatch[2].toLowerCase();
    const qty = NUMBER_MAP[rawVal] || parseInt(rawVal, 10);
    if (!isNaN(qty) && qty > 0 && prefixText.length > 0) {
      return {
        qty,
        remainingText: prefixText,
      };
    }
  }

  return { qty: 1, remainingText: text };
}

/**
 * Detects customer name clauses in billing requests and separates them from product lists
 */
export function extractCustomerFromBillingUtterance(text: string): { customerName?: string; remainingText: string } {
  let clean = text.trim();

  // Helper: check if a potential name fragment is actually product/quantity words
  const isInvalidCustomerName = (name: string): boolean => {
    const lower = name.toLowerCase().trim();
    if (!lower || lower.length < 2) return true;
    if (['me', 'us', 'him', 'her', 'them', 'customer', 'this', 'that', 'shop', 'store', 'collection', 'counter', 'these items', 'items'].includes(lower)) return true;
    // If it contains quantity numbers (e.g. "two", "three", "2", "5"), it is an item phrase, NOT a customer name!
    const tokens = lower.split(/\s+/);
    if (tokens.some(t => NUMBER_MAP[t] !== undefined || /^\d+$/.test(t))) return true;
    // If it contains common product keywords, it is NOT a customer name!
    const productWords = ['notebook', 'notebooks', 'pen', 'pens', 'pencil', 'pencils', 'biscuit', 'biscuits', 'paper', 'papers', 'paint', 'emulsion', 'roller', 'fevicol', 'tape'];
    if (tokens.some(t => productWords.includes(stemWord(t)))) return true;
    return false;
  };

  // Pattern 1: Hindi/Hinglish: "Rahul Sharma ke liye bill banao..."
  const hindiMatch = clean.match(
    /^([a-zA-Z\s]+?)\s+(?:ke\s+liye\s+bill\s+banao|ke\s+liye\s+bill\s+bana\s+do|ke\s+liye\s+bill\s+create\s+karo|ka\s+bill\s+banao|ka\s+bill\s+bana\s+do|ke\s+liye\s+bill|ka\s+bill|ke\s+naam\s+pe\s+bill)(?:[:,\.\s]+(.*))?$/i
  );
  if (hindiMatch) {
    const rawName = hindiMatch[1].trim();
    const rem = (hindiMatch[2] || '').trim();
    if (!isInvalidCustomerName(rawName)) {
      return {
        customerName: rawName.replace(/^(?:mr\.?|mrs\.?|ms\.?|shri|shree)\s+/i, '').trim(),
        remainingText: rem || clean,
      };
    }
  }

  // Pattern 2: English: "Create bill for Rahul Sharma: ..." or "I want to create a bill for Rahul Sharma..."
  const englishMatch = clean.match(
    /^(?:i\s+(?:want|need)\s+to\s+|can\s+you\s+|please\s+)?(?:create\s+a?\s*(?:new\s*)?bill\s+for|make\s+a?\s*(?:new\s*)?bill\s+for|generate\s+a?\s*(?:new\s*)?(?:bill|invoice)\s+for|prepare\s+a?\s*(?:new\s*)?bill\s+for|bill\s+for|bill\s+to)\s+([a-zA-Z\s]+?)(?:'s|\s+with|\s*[:,\.]|\s+and|\s+add|\s+paanch|\s+do|\s+teen|\s+two|\s+three|\s+one|\s+five|$)(.*)/i
  ) || clean.match(
    /\b(?:bill|invoice)\s+for\s+([a-zA-Z\s]+?)(?:'s|\s+with|\s*[:,\.]|\s+and|\s+add|\s+paanch|\s+do|\s+teen|\s+two|\s+three|\s+one|\s+five|$)(.*)/i
  );
  if (englishMatch) {
    const rawName = englishMatch[1].trim();
    const rem = (englishMatch[2] || '').trim();
    if (!isInvalidCustomerName(rawName)) {
      return {
        customerName: rawName.replace(/^(?:mr\.?|mrs\.?|ms\.?)\s+/i, '').trim(),
        remainingText: rem || clean,
      };
    }
  }

  return { remainingText: clean };
}

/**
 * Cleans individual segment by stripping conversational fillers and leading/trailing punctuation/verbs
 */
export function cleanItemSegment(segment: string): string {
  let s = segment.replace(/^[.,;:!?\s]+|[.,;:!?\s]+$/g, '').trim();

  // Strip leading conversational fillers ("okay", "ok", "please", "aur", "and", "also", "so", "then")
  s = s.replace(/^(?:okay|ok|please|kripya|aur|and|also|so|then|now|well|hello|hi|hey|hmm)\s+/i, '').trim();

  // Strip trailing conversational fillers ("okay", "ok", "please", "thank you", "thanks")
  s = s.replace(/\s+(?:okay|ok|please|thank\s+you|thanks|dhanyawad|shukriya)$/i, '').trim();

  // Strip command verbs and prepositions
  s = s.replace(/^(?:please\s+)?(?:add\s+these\s+items|add\s+items|add|sell|becho|becha|daal\s+do|daalo|put|enter|insert|for|with|where\s+the\s+bill\s+contains|contains)\s+/i, '').trim();

  return s;
}

/**
 * Extracts multiple items from a compound sentence without inventing fake products
 */
export function extractMultiItems(
  command: string,
  catalog: Product[]
): { matchedItems: MatchedCatalogueItem[]; unmatchedItems: string[] } {
  let clean = command.replace(/[.,!?]+$/, '').trim();

  // A spoken request often opens with the task itself before the actual item
  // list: “I want to create a bill. Add five biscuits…”. Remove that lead-in
  // before splitting so it can never be treated as an unmatched product.
  clean = clean.replace(
    /^(?:(?:jarvis|hey\s+jarvis)[,\s]+)?(?:(?:i\s+want\s+to|i\s+would\s+like\s+to|please|can\s+you)\s+)?(?:create|make|prepare|generate|start|open)\s+(?:a\s+|an\s+|the\s+)?(?:new\s+)?(?:bill|invoice|billing)(?:\s+(?:for|with|of|at\s+collection|collection|at\s+counter|counter))?\s*(?:[,:;.]\s*)?/i,
    ''
  ).trim();

  // Strip known full command prefix if present at start
  for (const pat of COMMAND_INTENT_PATTERNS) {
    clean = clean.replace(pat, '').trim();
  }

  // Split on punctuation, commas, semicolons, and natural speech conjunctions
  const rawSegments = clean.split(/(?:[.,;]|\s+and\s+|\s+aur\s+|\s*\+\s*|\s+tatha\s+|\s+sath\s+me\s+)/i);
  const matchedItems: MatchedCatalogueItem[] = [];
  const unmatchedItems: string[] = [];

  for (const rawSeg of rawSegments) {
    const cleanedSeg = cleanItemSegment(rawSeg);
    if (!cleanedSeg || isFillerOrCommandPhrase(cleanedSeg)) {
      continue;
    }

    const { qty, remainingText } = parseQuantity(cleanedSeg);
    const cleanedItemName = cleanItemSegment(remainingText)
      .replace(/^(?:i\s+want\s+|give\s+me\s+|mujhe\s+|humko\s+|of\s+|pieces?\s+of|pcs?\s+of|packets?\s+of)\s+/i, '')
      .replace(/\s+(?:chahiye|add\s+karo|daal\s+do|becho|becha|add|pieces?|pcs?|nag)$/i, '')
      .trim();

    if (!cleanedItemName || isFillerOrCommandPhrase(cleanedItemName)) {
      continue;
    }

    const match = matchProductInCatalogue(cleanedItemName, catalog);
    if (match && match.confidence >= 0.65) {
      matchedItems.push({
        product: match.product,
        requestedQty: qty,
        confidence: match.confidence,
        matchedName: match.product.name,
      });
    } else {
      // NEVER create a fake product! Record as unmatched for user clarification
      unmatchedItems.push(cleanedItemName);
    }
  }

  return { matchedItems, unmatchedItems };
}

/**
 * Main parser for Billing Commands & Natural Variations
 */
export function parseBillingVoiceIntent(
  rawUtterance: string,
  catalog: Product[]
): ParseBillingIntentResult {
  const text = rawUtterance.trim();
  const clean = text.replace(/[.,!?]+$/, '').trim();
  const lower = clean.toLowerCase();

  // Check if utterance is purely a command to open or create a bill with no products mentioned
  const isPureBillCreationCommand =
    /^(?:i\s+(?:want\s+to\s+)?|please\s+|can\s+you\s+|jarvis\s+|hey\s+jarvis\s+)?(?:create|make|prepare|generate|start|open)\s+(?:a|an|the|new\s+)?(?:bill|invoice|billing)(?:\s+(?:screen|tab|page|at\s+collection|collection|at\s+counter|counter))?\s*(?:okay|ok|please|thanks|thank\s+you)?$/i.test(lower) ||
    /^(?:(?:jarvis|hey\s+jarvis)[,\s]+)?(?:(?:i\s+want\s+to|i\s+would\s+like\s+to|please|can\s+you)\s+)?(?:create|make|prepare|generate|start|open)\s+(?:a\s+|an\s+|the\s+)?(?:new\s+)?(?:bill|invoice|billing)\s*$/i.test(lower) ||
    /^(?:bill\s+banao|naya\s+bill\s+banao|billing\s+kholo|bill\s+kholo|parchi\s+banao)\s*(?:theek\s+hai|thik\s+hai|kripya)?$/i.test(lower);

  if (isPureBillCreationCommand) {
    return {
      action: 'OPEN_BILLING',
      clarificationMessage: 'Opening the billing screen. Which products would you like to add?',
      rawText: text,
    };
  }

  // 0. Extract Customer Name if present
  const { customerName, remainingText } = extractCustomerFromBillingUtterance(clean);
  const itemSearchText = remainingText || clean;
  const itemSearchLower = itemSearchText.toLowerCase();

  // 1. Remove Item from Bill
  // Pattern 1a: "Remove all [item]"
  const removeAllMatch = itemSearchLower.match(
    /(?:remove\s+all|delete\s+all|clear\s+all|saare|saari|sab)\s+([a-zA-Z0-9\s\-]+?)(?:\s+(?:from\s+the\s+bill|from\s+bill|bill\s+se|hatao|hata\s+do|nikalo|nikal\s+do))?$/i
  );
  if (removeAllMatch) {
    const targetQuery = removeAllMatch[1].replace(/^(?:the|of)\s+/i, '').trim();
    const match = matchProductInCatalogue(targetQuery, catalog);
    return {
      action: 'REMOVE_ITEM',
      customerName,
      targetProduct: match?.product,
      targetProductName: match ? match.product.name : targetQuery,
      removeAll: true,
      rawText: text,
    };
  }

  // Pattern 1b: Leading quantity remove: "Remove 1 notebook", "Delete two pens"
  const removeQtyMatch = itemSearchLower.match(
    new RegExp(
      `(?:remove|delete|hatao|hata\\s+do|nikalo|nikal\\s+do|kam\\s+karo)\\s+(\\d+|${ALL_NUMBERS_REGEX_PART})\\s+([a-zA-Z0-9\\s\\-]+?)(?:\\s+(?:from\\s+the\\s+bill|from\\s+bill|bill\\s+se))?$`,
      'i'
    )
  );
  if (removeQtyMatch) {
    const rawVal = removeQtyMatch[1].toLowerCase();
    const qty = NUMBER_MAP[rawVal] || parseInt(rawVal, 10) || 1;
    const targetQuery = removeQtyMatch[2].replace(/^(?:the|of|piece|pieces|pcs|nag)\s+/i, '').trim();
    const match = matchProductInCatalogue(targetQuery, catalog);
    return {
      action: 'REMOVE_ITEM',
      customerName,
      targetProduct: match?.product,
      targetProductName: match ? match.product.name : targetQuery,
      removeQty: qty,
      removeAll: false,
      rawText: text,
    };
  }

  // Pattern 1c: Standard single item remove
  const removeMatch = itemSearchLower.match(
    /(?:remove|delete|hatao|hata\s+do|nikalo|nikal\s+do)\s+(?:the\s+)?([a-zA-Z0-9\s\-]+?)(?:\s+(?:from\s+the\s+bill|from\s+bill|bill\s+se))?$/i
  );
  if (removeMatch) {
    const targetQuery = removeMatch[1].replace(/^(?:the|of)\s+/i, '').trim();
    const match = matchProductInCatalogue(targetQuery, catalog);
    return {
      action: 'REMOVE_ITEM',
      customerName,
      targetProduct: match?.product,
      targetProductName: match ? match.product.name : targetQuery,
      removeAll: true,
      rawText: text,
    };
  }

  // 2. Quantity Adjustments (Relative Increase, Relative Decrease, Absolute Set)
  // Pattern 2a: Relative INCREASE: "Increase pencil quantity by three", "Add 3 more pencils"
  const incMatch =
    itemSearchLower.match(new RegExp(`(?:increase|add)\\s+([a-zA-Z0-9\\s\\-]+?)\\s+(?:quantity|qty)?\\s*(?:by|\\+)\\s*(\\d+|${ALL_NUMBERS_REGEX_PART})`, 'i')) ||
    itemSearchLower.match(new RegExp(`(?:add)\\s+(\\d+|${ALL_NUMBERS_REGEX_PART})\\s+more\\s+([a-zA-Z0-9\\s\\-]+)`, 'i')) ||
    itemSearchLower.match(new RegExp(`([a-zA-Z0-9\\s\\-]+?)\\s+(?:quantity|qty)?\\s*(\\d+|${ALL_NUMBERS_REGEX_PART})\\s*(?:aur|badha\\s+do|badhao)`, 'i'));

  if (incMatch) {
    let targetQuery = incMatch[1].trim();
    let rawDelta = incMatch[2];
    if (itemSearchLower.startsWith('add') && itemSearchLower.includes('more')) {
      rawDelta = incMatch[1];
      targetQuery = incMatch[2].trim();
    }
    targetQuery = targetQuery.replace(/^(?:the|of)\s+/i, '').trim();
    const delta = NUMBER_MAP[rawDelta.toLowerCase()] || parseInt(rawDelta, 10) || 1;
    const match = matchProductInCatalogue(targetQuery, catalog);
    return {
      action: 'UPDATE_QTY',
      customerName,
      targetProduct: match?.product,
      targetProductName: match ? match.product.name : targetQuery,
      deltaQty: delta,
      rawText: text,
    };
  }

  // Pattern 2b: Relative DECREASE: "Reduce blue pen quantity by two", "Decrease pencil by two"
  const decMatch =
    itemSearchLower.match(new RegExp(`(?:reduce|decrease|kam\\s+karo|ghatao|ghata\\s+do)\\s+([a-zA-Z0-9\\s\\-]+?)\\s+(?:quantity|qty)?\\s*(?:by|\\-)?\\s*(\\d+|${ALL_NUMBERS_REGEX_PART})`, 'i')) ||
    itemSearchLower.match(new RegExp(`([a-zA-Z0-9\\s\\-]+?)\\s+(?:quantity|qty)?\\s*(?:se)?\\s*(\\d+|${ALL_NUMBERS_REGEX_PART})\\s*(?:kam\\s+karo|kam\\s+kar\\s+do|ghatao|ghata\\s+do)`, 'i'));

  if (decMatch) {
    const targetQuery = decMatch[1].replace(/^(?:the|of)\s+/i, '').trim();
    const rawDelta = decMatch[2];
    const delta = NUMBER_MAP[rawDelta.toLowerCase()] || parseInt(rawDelta, 10) || 1;
    const match = matchProductInCatalogue(targetQuery, catalog);
    return {
      action: 'UPDATE_QTY',
      customerName,
      targetProduct: match?.product,
      targetProductName: match ? match.product.name : targetQuery,
      deltaQty: -delta,
      rawText: text,
    };
  }

  // Pattern 2c: Absolute SET: "Change notebook quantity to five", "Set pencil quantity to 4"
  // IMPORTANT: `(?:quantity|qty)` is REQUIRED (not optional) in first pattern so that
  // "make a bill for two notebooks" does NOT falsely match as a quantity adjustment.
  const adjustMatch =
    itemSearchLower.match(new RegExp(`(?:change|set|update|make)\\s+([a-zA-Z0-9\\s\\-]+?)\\s+(?:quantity|qty)\\s*(?:to|as|=|banao)?\\s*(\\d+|${ALL_NUMBERS_REGEX_PART})`, 'i')) ||
    itemSearchLower.match(new RegExp(`([a-zA-Z0-9\\s\\-]+?)\\s+(?:ki\\s+)?(?:quantity|qty)\\s*(\\d+|${ALL_NUMBERS_REGEX_PART})\\s*(?:kar\\s+do|karo|banao)`, 'i'));

  if (adjustMatch) {
    const targetQuery = adjustMatch[1].replace(/^(?:the|of)\s+/i, '').trim();
    const rawQty = adjustMatch[2].toLowerCase();
    const newQty = NUMBER_MAP[rawQty] || parseInt(rawQty, 10);
    const match = matchProductInCatalogue(targetQuery, catalog);

    return {
      action: 'UPDATE_QTY',
      customerName,
      targetProduct: match?.product,
      targetProductName: match ? match.product.name : targetQuery,
      newQty: !isNaN(newQty) && newQty > 0 ? newQty : 1,
      rawText: text,
    };
  }

  // 3. Clear Bill
  if (lower.includes('clear the bill') || lower.includes('clear bill') || lower.includes('bill saaf karo') || lower.includes('reset bill')) {
    return {
      action: 'CLEAR_BILL',
      customerName,
      rawText: text,
    };
  }

  // 4. Add Items to Bill
  const { matchedItems, unmatchedItems } = extractMultiItems(itemSearchText, catalog);

  if (matchedItems.length > 0) {
    const note = unmatchedItems.length > 0
      ? `Could not find "${unmatchedItems.join(', ')}" in catalogue.`
      : undefined;

    return {
      action: 'ADD_ITEMS',
      items: matchedItems,
      unmatchedItems: unmatchedItems.length > 0 ? unmatchedItems : undefined,
      customerName,
      clarificationMessage: note,
      rawText: text,
    };
  }

  // If user spoke something intended as products but none matched the catalogue
  if (unmatchedItems.length > 0) {
    return {
      action: 'CLARIFY',
      unmatchedItems,
      customerName,
      clarificationMessage: `I could not find "${unmatchedItems.join(', ')}" in your catalogue. Please clarify which product you'd like to add.`,
      rawText: text,
    };
  }

  return {
    action: 'NONE',
    customerName,
    rawText: text,
  };
}
