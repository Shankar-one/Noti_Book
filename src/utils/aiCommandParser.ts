import { Product, Customer } from '../types';
import { parseBillingVoiceIntent } from './catalogueMatcher';

export interface ParsedCommandResult {
  action: 'add_to_bill' | 'update_bill_item' | 'remove_from_bill' | 'clear_bill' | 'set_customer' | 'set_discount' | 'set_tax' | 'set_payment' | 'add_expense' | 'customer_payment' | 'add_customer' | 'unknown';
  message: string;
  data?: {
    customerName?: string;
    items?: Array<{ name: string; qty: number; price: number; productId?: string; availableStock?: number }>;
    targetProductName?: string;
    newQty?: number;
    deltaQty?: number;
    removeQty?: number;
    removeAll?: boolean;
    discountPercent?: number;
    taxPercent?: number;
    paymentMode?: 'Cash' | 'UPI' | 'Credit' | 'Bank Transfer';
    expenseAmount?: number;
    expenseCategory?: string;
    expenseNote?: string;
    paymentAmount?: number;
    phone?: string;
  };
}

export function parseBusinessCommand(
  rawCommand: string,
  catalogProducts: Product[],
  knownCustomers: Customer[]
): ParsedCommandResult {
  const text = rawCommand.trim();
  const lower = text.toLowerCase();

  // 1. Discount command
  const discountMatch = lower.match(/(?:give|apply|add|with)?\s*(\d+(?:\.\d+)?)\s*%\s*(?:discount|off|chhut)/i);
  if (discountMatch) {
    const val = parseFloat(discountMatch[1]);
    return {
      action: 'set_discount',
      message: `Applied ${val}% discount`,
      data: { discountPercent: val }
    };
  }

  // 2. Tax / GST command
  const taxMatch = lower.match(/(?:apply|add|set)?\s*(\d+(?:\.\d+)?)\s*%\s*(?:gst|tax)/i);
  if (taxMatch) {
    const val = parseFloat(taxMatch[1]);
    return {
      action: 'set_tax',
      message: `Applied ${val}% GST`,
      data: { taxPercent: val }
    };
  }

  // 3. Payment mode command
  if (lower.includes('paid by upi') || lower.includes('upi payment') || lower.includes('via upi') || lower.includes('phonepe') || lower.includes('gpay') || lower.includes('paytm')) {
    return {
      action: 'set_payment',
      message: 'Set payment mode to UPI (Paid)',
      data: { paymentMode: 'UPI' }
    };
  }
  if (lower.includes('paid by cash') || lower.includes('cash payment') || lower.includes('cash diya') || lower.includes('cash paid')) {
    return {
      action: 'set_payment',
      message: 'Set payment mode to Cash (Paid)',
      data: { paymentMode: 'Cash' }
    };
  }
  if (lower.includes('udhar') || lower.includes('credit') || lower.includes('baaki') || lower.includes('khata')) {
    return {
      action: 'set_payment',
      message: 'Set payment mode to Credit / Udhar',
      data: { paymentMode: 'Credit' }
    };
  }

  // 4. Set customer: "Bill for customer Rahul" or "Bill for Rahul" or "Customer Amit"
  const custMatch = lower.match(/(?:bill\s+(?:for|to)\s+(?:customer\s+)?|customer\s+is\s+|customer\s+)([\w\s]+)/i);
  if (custMatch && !lower.includes('notebook') && !lower.includes('pen') && !lower.includes('becha')) {
    const candidateName = custMatch[1].trim();
    const matched = knownCustomers.find(c => c.name.toLowerCase().includes(candidateName.toLowerCase()));
    const finalName = matched ? matched.name : candidateName.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    return {
      action: 'set_customer',
      message: `Set customer to ${finalName}`,
      data: { customerName: finalName }
    };
  }

  // 5. Customer Payment: "Rahul gave 500 rupees" or "Sunita paid 1500" or "Amit se 2000 mila"
  const receivedMatch = lower.match(/([a-zA-Z\s]+)\s+(?:gave|paid|ne\s+diye|se\s+mile|se\s+mila)\s*(?:rs\.?|inr|rupees|₹)?\s*(\d+)/i);
  if (receivedMatch) {
    const name = receivedMatch[1].replace(/^(received|got|customer)\s+/i, '').trim();
    const amt = parseFloat(receivedMatch[2]);
    return {
      action: 'customer_payment',
      message: `Received ₹${amt} from ${name}`,
      data: { customerName: name, paymentAmount: amt }
    };
  }

  // 6. Expense: "Add expense 350 for tea and snacks" or "Chai kharcha 50"
  const expenseMatch = lower.match(/(?:add\s+expense|expense|kharcha)\s*(?:of|rs\.?|inr|₹)?\s*(\d+)\s*(?:for|pe)?\s*(.*)/i);
  if (expenseMatch) {
    const amt = parseFloat(expenseMatch[1]);
    const note = expenseMatch[2]?.trim() || 'General Expense';
    return {
      action: 'add_expense',
      message: `Recorded expense of ₹${amt} for ${note}`,
      data: { expenseAmount: amt, expenseNote: note }
    };
  }

  // 7. Advanced Billing & Catalogue Matcher (handles multi-items, Hinglish, quantities, adjustments, removals)
  const billingVoiceResult = parseBillingVoiceIntent(text, catalogProducts);

  if (billingVoiceResult.action === 'OPEN_BILLING') {
    return {
      action: 'unknown',
      message: 'Opening the billing screen. Which products would you like to add?',
    };
  }

  if (billingVoiceResult.action === 'CLARIFY') {
    const unmatched = billingVoiceResult.unmatchedItems?.join(', ') || 'those items';
    return {
      action: 'unknown',
      message: billingVoiceResult.clarificationMessage || `I could not find "${unmatched}" in your catalogue. Please clarify which product you'd like to add.`,
    };
  }

  if (billingVoiceResult.action === 'ADD_ITEMS' && billingVoiceResult.items && billingVoiceResult.items.length > 0) {
    const items = billingVoiceResult.items.map(m => ({
      name: m.product.name,
      qty: m.requestedQty,
      price: m.product.sellPrice,
      productId: m.product.id,
      availableStock: m.product.stockQty,
    }));
    const namesSummary = items.map(i => `${i.qty} ${i.name}`).join(', ');
    return {
      action: 'add_to_bill',
      message: `Added to bill: ${namesSummary}`,
      data: { items }
    };
  }

  if (billingVoiceResult.action === 'UPDATE_QTY' && (billingVoiceResult.newQty !== undefined || billingVoiceResult.deltaQty !== undefined)) {
    const isDelta = billingVoiceResult.deltaQty !== undefined;
    const msg = isDelta
      ? (billingVoiceResult.deltaQty! > 0
        ? `Increased ${billingVoiceResult.targetProductName || 'item'} quantity by ${billingVoiceResult.deltaQty}`
        : `Reduced ${billingVoiceResult.targetProductName || 'item'} quantity by ${Math.abs(billingVoiceResult.deltaQty!)}`)
      : `Updated ${billingVoiceResult.targetProductName || 'item'} quantity to ${billingVoiceResult.newQty}`;

    return {
      action: 'update_bill_item',
      message: msg,
      data: {
        targetProductName: billingVoiceResult.targetProductName,
        newQty: billingVoiceResult.newQty,
        deltaQty: billingVoiceResult.deltaQty,
      }
    };
  }

  if (billingVoiceResult.action === 'REMOVE_ITEM') {
    const isSingleOrPartial = billingVoiceResult.removeQty && !billingVoiceResult.removeAll;
    const msg = isSingleOrPartial
      ? `Reduced ${billingVoiceResult.targetProductName || 'item'} quantity by ${billingVoiceResult.removeQty}`
      : `Removed ${billingVoiceResult.targetProductName || 'item'} from bill`;
    return {
      action: 'remove_from_bill',
      message: msg,
      data: {
        targetProductName: billingVoiceResult.targetProductName,
        removeQty: billingVoiceResult.removeQty,
        removeAll: billingVoiceResult.removeAll,
      }
    };
  }

  if (billingVoiceResult.action === 'CLEAR_BILL') {
    return {
      action: 'clear_bill',
      message: 'Cleared all items from the bill',
    };
  }

  return {
    action: 'unknown',
    message: `Command not recognized: "${rawCommand}"`
  };
}
