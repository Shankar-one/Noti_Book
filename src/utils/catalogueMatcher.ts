import { Product } from '../types';

export interface MatchedCatalogueItem {
  product: Product;
  requestedQty: number;
  confidence: number;
  matchedName: string;
}

export interface ParseBillingIntentResult {
  action: 'ADD_ITEMS' | 'UPDATE_QTY' | 'REMOVE_ITEM' | 'CLEAR_BILL' | 'NONE';
  items?: MatchedCatalogueItem[];
  customerName?: string;
  targetProduct?: Product;
  targetProductName?: string;
  newQty?: number;
  deltaQty?: number;
  removeQty?: number;
  removeAll?: boolean;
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
  'fifteen': 15,
  'twenty': 20,
  'twenty five': 25,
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

// Common plural suffixes to strip for canonical stemming
const STEM_RULES: Array<[RegExp, string]> = [
  [/ies$/i, 'y'],       // copies -> copy
  [/ves$/i, 'f'],       // knives -> knife
  [/boxes$/i, 'box'],
  [/watches$/i, 'watch'],
  [/brushes$/i, 'brush'],
  [/glasses$/i, 'glass'],
  [/s$/i, ''],          // notebooks -> notebook, pens -> pen, papers -> paper, books -> book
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
  'le', 'lo', 'lena', 'dena', 'hai', 'hain', 'ho', 'tha', 'the', 'quantity', 'qty'
]);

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

    // 2. Exact stem match (e.g. "biscuits" -> "biscuit")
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

        // Stem match (e.g. "pens" -> "pen", "notebooks" -> "notebook")
        if (prodTokens.some(pt => stemWord(pt) === stemWord(qToken))) {
          matchedTokenCount += 1.0;
          continue;
        }

        // Strict prefix match: ONLY when both tokens are at least 4 chars long
        // Never allow arbitrary substring containment (which causes "sharpener" to match "pen" or "marker" to match "m-seal")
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
      // Require at least 60% coverage, and for single-token queries require high match
      if (coverage >= 0.6 && (queryTokens.length > 1 || matchedTokenCount >= 0.8)) {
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
 */
export function parseQuantity(segment: string): { qty: number; remainingText: string } {
  let text = segment.replace(/[.,!?]+$/, '').trim();

  // Pattern 1: Leading digits or words (e.g. "two notebooks", "2 notebooks", "five A4 papers")
  const leadingPrefixMatch = text.match(/^(?:i\s+want\s+|give\s+me\s+|mujhe\s+|humko\s+|please\s+)?(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|ek|do|teen|tin|chaar|char|paanch|panch|chhe|che|saat|sat|aath|ath|nau|das|bees|darjan|dozen)\s+(.*)/i);
  if (leadingPrefixMatch) {
    const rawVal = leadingPrefixMatch[1].toLowerCase();
    const qty = NUMBER_MAP[rawVal] || parseInt(rawVal, 10);
    if (!isNaN(qty) && qty > 0) {
      return {
        qty,
        remainingText: leadingPrefixMatch[2].trim(),
      };
    }
  }

  // Pattern 2: Middle or trailing quantity (e.g. "notebook ke do pieces", "notebooks 2 pcs", "blue pen teen chahiye")
  const midMatch = text.match(
    /(?:ke\s+|ka\s+|ki\s+)?(\d+|one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|tin|chaar|char|paanch|panch|chhe|che|saat|sat|aath|ath|nau|das)\s*(?:pieces?|pcs?|nag|packet|packets|taad|can|bag|boxes|box)?(?:\s+(?:chahiye|add\s+karo|daal\s+do|becho|becha))?$/i
  );
  if (midMatch) {
    const rawVal = midMatch[1].toLowerCase();
    const qty = NUMBER_MAP[rawVal] || parseInt(rawVal, 10);
    if (!isNaN(qty) && qty > 0) {
      const remaining = text.substring(0, midMatch.index).trim();
      return { qty, remainingText: remaining };
    }
  }

  return { qty: 1, remainingText: text };
}

/**
 * Detects customer name clauses in billing requests and separates them from product lists
 */
export function extractCustomerFromBillingUtterance(text: string): { customerName?: string; remainingText: string } {
  let clean = text.trim();

  // Pattern 1: Hindi/Hinglish: "Rahul Sharma ke liye bill banao. Do notebooks..." or "Rahul Sharma ka bill banao..."
  const hindiMatch = clean.match(
    /^([a-zA-Z\s]+?)\s+(?:ke\s+liye\s+bill\s+banao|ke\s+liye\s+bill\s+bana\s+do|ke\s+liye\s+bill\s+create\s+karo|ka\s+bill\s+banao|ka\s+bill\s+bana\s+do|ke\s+liye\s+bill|ka\s+bill|ke\s+naam\s+pe\s+bill)(?:[:,\.\s]+(.*))?$/i
  );
  if (hindiMatch) {
    const rawName = hindiMatch[1].trim();
    const rem = (hindiMatch[2] || '').trim();
    if (rawName && !['mujhe', 'humko', 'dukan', 'shop', 'store'].includes(rawName.toLowerCase())) {
      return {
        customerName: rawName.replace(/^(?:mr\.?|mrs\.?|ms\.?|shri|shree)\s+/i, '').trim(),
        remainingText: rem || clean,
      };
    }
  }

  // Pattern 2: English: "Create bill for Rahul Sharma: ...", "Bill for Rahul Sharma: ...", "For Rahul Sharma add ..."
  const englishMatch = clean.match(
    /^(?:please\s+)?(?:create\s+a?\s*bill\s+for|make\s+a?\s*bill\s+for|bill\s+for|bill\s+to|for)\s+([a-zA-Z\s]+?)(?:'s|\s+with|\s*[:,\.]|\s+and|\s+add|\s+paanch|\s+do|\s+teen|\s+two|\s+three|\s+one|\s+five|$)(.*)/i
  );
  if (englishMatch) {
    const rawName = englishMatch[1].trim();
    const rem = (englishMatch[2] || '').trim();
    if (rawName && !['me', 'us', 'him', 'her', 'them', 'customer', 'this'].includes(rawName.toLowerCase())) {
      return {
        customerName: rawName.replace(/^(?:mr\.?|mrs\.?|ms\.?)\s+/i, '').trim(),
        remainingText: rem || clean,
      };
    }
  }

  return { remainingText: clean };
}

export const COMMAND_STRIP_REGEX = /^(?:please\s+|can\s+you\s+|jarvis\s+|hey\s+jarvis\s+|so\s+|you\s+must\s+tell\s+|thank\s+you\s+)*(?:create\s+a?\s*(?:new\s*)?bill(?:\s+for\s+[a-zA-Z\s]+?)?|make\s+a?\s*(?:new\s*)?bill(?:\s+for\s+[a-zA-Z\s]+?)?|start\s+a?\s*(?:new\s*)?bill|open\s+billing(?:\s+screen|\s+tab)?|open\s+bill|naya\s+bill\s+banao|bill\s+banao|billing\s+kholo)\s*(?:and|aur|\&|,)?\s*/i;

export const IGNORE_SEGMENT_REGEX = /^(?:create\s+a?\s*(?:new\s*)?bill|open\s+billing|start\s+a?\s*(?:new\s*)?bill|make\s+a?\s*(?:new\s*)?bill|bill\s+banao|billing\s+kholo|please|thank\s+you|so|you\s+must\s+tell|add|sell|becho|becha|daal\s+do|daalo|put|enter|insert)$/i;

/**
 * Extracts multiple items from a compound sentence
 */
export function extractMultiItems(
  command: string,
  catalog: Product[]
): MatchedCatalogueItem[] {
  let clean = command
    .replace(/[.,!?]+$/, '')
    .trim();

  // Strip leading command prefixes (e.g. "Create a bill and", "Please", "Start a new bill and")
  clean = clean.replace(COMMAND_STRIP_REGEX, '').trim();
  clean = clean.replace(/^(?:please\s+)?(?:add|sell|becho|becha|daal\s+do|daalo|put|enter|insert)\s+/i, '').trim();

  // Split on punctuation and conjunctions
  const rawSegments = clean.split(/(?:[.,;]|\s+and\s+|\s+aur\s+|\s*\+\s*|\s+tatha\s+|\s+sath\s+me\s+)/i);
  const matchedItems: MatchedCatalogueItem[] = [];

  for (const seg of rawSegments) {
    // Strip any leading verb ("add", "sell", "aur add", etc.) from each segment
    const trimmedSeg = seg
      .trim()
      .replace(/^(?:please\s+)?(?:aur\s+)?(?:add|sell|becho|becha|daal\s+do|daalo|put|enter|insert)\s+/i, '')
      .trim();
    if (!trimmedSeg || IGNORE_SEGMENT_REGEX.test(trimmedSeg)) continue;

    const { qty, remainingText } = parseQuantity(trimmedSeg);

    const cleanedItemName = remainingText
      .replace(/^(?:i\s+want\s+|give\s+me\s+|mujhe\s+|humko\s+|of\s+|pieces?\s+of|pcs?\s+of|packets?\s+of)\s+/i, '')
      .replace(/\s+(?:chahiye|add\s+karo|daal\s+do|becho|becha|add|pieces?|pcs?|nag)$/i, '')
      .trim();

    if (!cleanedItemName || IGNORE_SEGMENT_REGEX.test(cleanedItemName)) continue;

    const match = matchProductInCatalogue(cleanedItemName, catalog);
    if (match) {
      matchedItems.push({
        product: match.product,
        requestedQty: qty,
        confidence: match.confidence,
        matchedName: match.product.name,
      });
    } else {
      // Canonical singularization for custom product name if ends with plural s (e.g. erasers -> Eraser, rulers -> Ruler)
      const singularName = stemWord(cleanedItemName);
      const displayName = singularName.charAt(0).toUpperCase() + singularName.slice(1);

      matchedItems.push({
        product: {
          id: `prod-custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: displayName,
          category: 'General',
          stockQty: 99,
          lowStockThreshold: 10,
          buyPrice: 0,
          sellPrice: 100,
          unit: 'pcs',
          sku: `SKU-${Date.now().toString().slice(-4)}`,
        },
        requestedQty: qty,
        confidence: 0.5,
        matchedName: displayName,
      });
    }
  }

  return matchedItems;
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

  // 0. Extract Customer Name if present
  const { customerName, remainingText } = extractCustomerFromBillingUtterance(clean);
  const itemSearchText = remainingText || clean;
  const itemSearchLower = itemSearchText.toLowerCase();

  // 1. Remove Item from Bill (Handles quantity removal vs line removal)
  // Pattern 1a: "Remove all [item]" or "Saare [item] hata do"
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

  // Pattern 1b: Leading quantity remove: "Remove 1 notebook", "Delete two pens from the bill", "Remove one notebook"
  const removeQtyMatch = itemSearchLower.match(
    /(?:remove|delete|hatao|hata\s+do|nikalo|nikal\s+do|kam\s+karo)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|chaar|char|paanch|panch|chhe|saat|aath|nau|das)\s+([a-zA-Z0-9\s\-]+?)(?:\s+(?:from\s+the\s+bill|from\s+bill|bill\s+se))?$/i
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

  // Pattern 1c: Trailing quantity remove: "Notebook se ek hata do", "Pens me se do hatao", "Notebooks 1 kam karo"
  const removeTrailingQtyMatch = itemSearchLower.match(
    /([a-zA-Z0-9\s\-]+?)\s+(?:me\s+se|se)?\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|chaar|char|paanch|panch|chhe|saat|aath|nau|das)\s*(?:piece|pieces|pcs|nag)?\s*(?:hatao|hata\s+do|kam\s+karo|nikalo|nikal\s+do)$/i
  );
  if (removeTrailingQtyMatch) {
    const targetQuery = removeTrailingQtyMatch[1].replace(/^(?:the|of)\s+/i, '').trim();
    const rawVal = removeTrailingQtyMatch[2].toLowerCase();
    const qty = NUMBER_MAP[rawVal] || parseInt(rawVal, 10) || 1;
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

  // Pattern 1d: Standard single item remove (removes the line if no quantity specified)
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
  // Pattern 2a: Relative INCREASE: "Increase pencil quantity by three", "Add 3 more pencils", "Pencil 3 aur add karo"
  const incMatch =
    itemSearchLower.match(/(?:increase|add)\s+([a-zA-Z0-9\s\-]+?)\s+(?:quantity|qty)?\s*(?:by|\+)\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|ek|do|teen|tin|chaar|char|paanch|panch|chhe|che|saat|sat|aath|ath|nau|das|bees)/i) ||
    itemSearchLower.match(/(?:add)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|ek|do|teen|tin|chaar|char|paanch|panch|chhe|che|saat|sat|aath|ath|nau|das|bees)\s+more\s+([a-zA-Z0-9\s\-]+)/i) ||
    itemSearchLower.match(/([a-zA-Z0-9\s\-]+?)\s+(?:quantity|qty)?\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|ek|do|teen|tin|chaar|char|paanch|panch|chhe|che|saat|sat|aath|ath|nau|das|bees)\s*(?:aur|badha\s+do|badhao)/i);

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

  // Pattern 2b: Relative DECREASE: "Reduce blue pen quantity by two", "Decrease pencil by two", "Blue pen 2 kam karo"
  const decMatch =
    itemSearchLower.match(/(?:reduce|decrease|kam\s+karo|ghatao|ghata\s+do)\s+([a-zA-Z0-9\s\-]+?)\s+(?:quantity|qty)?\s*(?:by|\-)?\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|ek|do|teen|tin|chaar|char|paanch|panch|chhe|che|saat|sat|aath|ath|nau|das|bees)/i) ||
    itemSearchLower.match(/([a-zA-Z0-9\s\-]+?)\s+(?:quantity|qty)?\s*(?:se)?\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|ek|do|teen|tin|chaar|char|paanch|panch|chhe|che|saat|sat|aath|ath|nau|das|bees)\s*(?:kam\s+karo|kam\s+kar\s+do|ghatao|ghata\s+do)/i);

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

  // Pattern 2c: Absolute SET: "Change notebook quantity to five", "Make biscuit quantity two", "Set pencil quantity to 4"
  const adjustMatch =
    itemSearchLower.match(
      /(?:change|set|update|make)\s+([a-zA-Z0-9\s\-]+?)\s+(?:quantity|qty)?\s*(?:to|as|=|banao)?\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|ek|do|teen|tin|chaar|char|paanch|panch|chhe|che|saat|sat|aath|ath|nau|das|bees)/i
    ) ||
    itemSearchLower.match(
      /([a-zA-Z0-9\s\-]+?)\s+(?:ki\s+)?(?:quantity|qty)\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|ek|do|teen|tin|chaar|char|paanch|panch|chhe|che|saat|sat|aath|ath|nau|das|bees)\s*(?:kar\s+do|karo|banao)/i
    );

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
  const isAddCommand =
    Boolean(customerName) ||
    lower.startsWith('add') ||
    lower.startsWith('sell') ||
    lower.startsWith('becho') ||
    lower.startsWith('becha') ||
    lower.includes('chahiye') ||
    lower.includes('add karo') ||
    lower.includes('daal do') ||
    lower.startsWith('i want') ||
    lower.startsWith('give me') ||
    lower.includes('pieces add') ||
    lower.includes('piece add') ||
    COMMAND_STRIP_REGEX.test(clean) ||
    lower.match(/\b(notebooks?|pens?|papers?|books?|biscuits?|emulsion|roller|putty|primer|fevicol|geometry|pencils?|erasers?|sharpeners?|rulers?|markers?)\b/i);

  if (isAddCommand) {
    const items = extractMultiItems(itemSearchText, catalog);
    if (items.length > 0) {
      return {
        action: 'ADD_ITEMS',
        items,
        customerName,
        rawText: text,
      };
    }
  }

  return {
    action: 'NONE',
    customerName,
    rawText: text,
  };
}
