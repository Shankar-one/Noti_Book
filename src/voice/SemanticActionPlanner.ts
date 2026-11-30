import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';
import {
  ConversationContext,
  SemanticActionPlan,
  PlannedActionType,
  StrictVoiceIntent,
  PendingConfirmation,
} from './types';
import {
  resolveCustomerAgainstDatabase,
  cleanExtractedCustomerName,
} from './CustomerResolver';
import {
  parseSpokenIndianAmount,
  isConfirmationUtterance,
  isCancellationUtterance,
  detectLanguage,
} from './LanguageUtils';
import { parseBillingVoiceIntent } from '../utils/catalogueMatcher';

export interface DatabaseSnapshot {
  customers: Array<{ id: string; name: string; balance: number; phone?: string }>;
  products: Array<{ id: string; name: string; stockQty: number; sellPrice: number }>;
  transactions: Array<{
    id: string;
    partyName: string;
    amount: number;
    type: string;
    date: string;
    customerId?: string;
    description?: string;
  }>;
  totalReceivables: number;
  totalPayables?: number;
}

const FINANCIAL_CONFIRMATION_INTENTS = new Set<StrictVoiceIntent>([
  'ADD_RECEIVABLE',
  'ADD_PAYABLE',
  'ADD_PAYMENT_GIVEN',
  'RECORD_PAYMENT_RECEIVED',
  'UPDATE_TRANSACTION',
  'DELETE_TRANSACTION',
  'DELETE_CUSTOMER',
]);

export class SemanticActionPlanner {
  private ai: GoogleGenAI | null = null;

  constructor(apiKey?: string) {
    if (apiKey) {
      this.ai = new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
    }
  }

  /**
   * Phase 1 English-Only Semantic Understanding Pipeline:
   * 1. Gemini interprets the COMPLETE English utterance with full conversation & database context.
   * 2. Resolves pronouns ("his", "him", "he", "her", "their", "this customer") against context.activeCustomer.
   * 3. Validates entities against real database records without regex word-slicing.
   */
  public async plan(
    userUtterance: string,
    context: ConversationContext,
    db: DatabaseSnapshot
  ): Promise<SemanticActionPlan> {
    const raw = userUtterance.trim();

    if (this.ai) {
      try {
        const aiPlan = await this.planWithGemini(raw, context, db);
        if (aiPlan && aiPlan.primaryIntent === 'CONVERSATIONAL') {
          return aiPlan;
        }
        if (aiPlan && aiPlan.primaryIntent !== 'UNKNOWN') {
          return this.enrichAndValidateSemanticPlan(raw, aiPlan, context, db);
        }
        if (aiPlan && aiPlan.naturalResponseSuggestion) {
          return {
            ...aiPlan,
            primaryIntent: 'CONVERSATIONAL',
            requiresConfirmation: false,
            actions: [],
          };
        }
      } catch (err: any) {
        console.warn('[SemanticActionPlanner] Gemini semantic planner error:', err.message || err);
      }
    }

    const offlinePlan = this.planWhenOffline(raw, context, db);
    if (offlinePlan.primaryIntent !== 'UNKNOWN') {
      return this.enrichAndValidateSemanticPlan(raw, offlinePlan, context, db);
    }
    return offlinePlan;
  }

  /**
   * Generates a natural, truthful spoken English response grounded strictly in real database results
   * or the active pending confirmation state.
   */
  public async generateNaturalResponse(params: {
    userUtterance: string;
    plan: SemanticActionPlan;
    executionResults: any[];
    activeCustomer?: any;
    pendingConfirmation?: PendingConfirmation;
    userLang?: 'english' | 'hindi' | 'hinglish';
  }): Promise<string | null> {
    if (!this.ai) return null;

    const { userUtterance, plan, executionResults, activeCustomer, pendingConfirmation } = params;
    const lang = params.userLang || plan.detectedLanguage || 'english';

    const langInstruction = lang === 'hindi'
      ? 'LANGUAGE: Respond ONLY in natural, polite Hindi (Devanagari script).'
      : lang === 'hinglish'
      ? 'LANGUAGE: Respond in natural Hinglish (mix of Hindi and English written in Roman script). Keep it natural for an Indian personal business assistant.'
      : 'LANGUAGE: Respond in clear, natural, conversational Indian English.';

    const prompt = `You are Jarvis, a friendly, intelligent, calm and professional Indian personal business assistant for NotiBook (a smart business ledger application).
You speak in a natural, mature male voice. You are never robotic, never overly dramatic, and speak at a clear, comfortable, moderate pace.
Generate a concise, natural, conversational spoken response (1 to 2 short sentences maximum).

${langInstruction}

PERSONALITY & EXAMPLES:
- English:
  "Got it! Ramesh paid you ₹750. Would you like me to save it?"
- Hindi:
  "समझ गया! रमेश ने आपको ₹750 दिए हैं। क्या मैं इसे सेव कर दूँ?"
- Hinglish:
  "Got it! Amit ne aapko ₹2,000 cash diye hain. Please review the details before saving."
- If the user greeted or did a mic check ("Could you hear me", "Are you listening?"):
  Warmly confirm you hear them and ask how you can help with their ledger today.

STRICT RULES:
1. Ground your response ONLY in the ACTUAL DATABASE EXECUTION RESULTS or PENDING CONFIRMATION provided below.
2. NEVER invent balances, amounts, customer IDs, or claim an entry is saved if it is still awaiting confirmation.
3. If PENDING CONFIRMATION is present, clearly state the customer name, amount (in ₹), and whether it is a receivable or payable, and ask the user to confirm.
4. Output plain spoken text only (no markdown, no asterisks, no bullet points).
5. CRITICAL BALANCE & ACCOUNTING RULE: NEVER output negative amounts like "₹-750" or "-₹750". If a balance is negative (e.g. -750), it means you owe the customer ₹750 (advance/payable): state "You owe [Name] ₹750" or "[Name] has an advance of ₹750". If positive, state "[Name] owes you ₹750". If 0, state "Account is fully settled".

USER UTTERANCE: "${userUtterance}"
INTENT: ${plan.primaryIntent}
ACTUAL DATABASE EXECUTION RESULTS: ${JSON.stringify(executionResults)}
ACTIVE CUSTOMER IN CONTEXT: ${activeCustomer ? JSON.stringify(activeCustomer) : 'None'}
PENDING CONFIRMATION (AWAITING USER APPROVAL): ${
      pendingConfirmation
        ? JSON.stringify({
            intent: pendingConfirmation.intent,
            personName: pendingConfirmation.personName,
            amount: pendingConfirmation.amount,
            existingBalance: pendingConfirmation.existingBalance,
            newBalancePreview: pendingConfirmation.newBalancePreview,
          })
        : 'None'
    }`;

    try {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Natural response timeout')), 4000)
      );
      const genPromise = this.ai.models.generateContent({
        model: 'gemini-flash-lite-latest',
        contents: prompt,
      });
      const res: any = await Promise.race([genPromise, timeoutPromise]);
      const text = res.text?.trim().replace(/[*#`_]/g, '');
      if (text && text.length > 2) {
        return text;
      }
    } catch (e: any) {
      console.warn('[SemanticActionPlanner] Natural response generation warning:', e.message || e);
    }
    return null;
  }

  private async planWithGemini(
    utterance: string,
    context: ConversationContext,
    db: DatabaseSnapshot
  ): Promise<SemanticActionPlan> {
    const knownCustomerList = db.customers.map(c => ({
      id: c.id,
      name: c.name,
      balance: c.balance,
    }));
    const activeCustomer = context.activeCustomer || null;
    const pendingConfirmation = context.pendingConfirmation || null;
    const pendingClarification = context.pendingClarification || null;

    const systemInstruction = `You are Jarvis, the multilingual (English, Hindi, Hinglish) semantic intelligence engine for NotiBook, a voice-enabled business ledger application.
Your job is to understand the COMPLETE semantic meaning of arbitrary spoken sentences in English, Hindi, and Hinglish, resolve pronouns and conversation context, determine the structured intent, extract structured entities, detect the user's spoken language, and produce an ordered action plan.

LANGUAGE DETECTION:
- Set detectedLanguage = "english" if user spoke primarily in English (e.g. "Ramesh gave me 750 rupees").
- Set detectedLanguage = "hindi" if user spoke in Hindi (Devanagari or Romanized Hindi like "Ramesh ne mujhe 750 rupaye diye").
- Set detectedLanguage = "hinglish" if user naturally mixed Hindi and English (e.g. "Amit ne 2000 rupees cash diye", "Acchajee. Save 1.").

SUPPORTED INTENTS:
- CREATE_CUSTOMER: Create a new customer record (e.g., "Create a customer called Ramesh", "Ramesh ka naya account banao").
- GET_CUSTOMER: Retrieve profile/details of a customer.
- SEARCH_CUSTOMERS: Search or filter customers.
- UPDATE_CUSTOMER: Update customer details.
- DELETE_CUSTOMER: Delete a customer.
- ADD_RECEIVABLE: Record money that a customer owes the user / merchant needs to collect (e.g., "Add 1000 to Ramesh's account", "Ramesh owes me 750", "Ramesh se 750 lene hain").
- ADD_PAYABLE: Record money that the user owes to a customer (e.g., "I owe Ramesh 1000", "Ramesh ko 1000 dene hain").
- ADD_PAYMENT_GIVEN: Record cash/payment the user gave to a customer ("I gave Ramesh 500", "Ramesh ko 500 diye").
- RECORD_PAYMENT_RECEIVED: Record payment received from a customer settling their balance ("Ramesh gave me 750 rupees", "Ramesh paid me 500", "Received 500 from Ramesh", "Ramesh ne mujhe 750 rupaye diye", "Amit ne 2000 rupees cash diye").
- GET_BALANCE: Check a customer's current balance (e.g., "Show me how much Ramesh still owes", "Ramesh ka balance batao").
- GET_TOTAL_RECEIVABLE: Total receivables across all customers ("Total market udhar kitna hai?").
- GET_TOTAL_PAYABLE: Total payables across all customers.
- GET_TRANSACTIONS: View transaction history for a customer or passbook ("Ramesh ka hisab dikhao").
- GET_LAST_TRANSACTION: View the latest transaction for a customer ("Show me his last transaction").
- UPDATE_TRANSACTION: Update an existing transaction.
- DELETE_TRANSACTION: Delete a transaction.
- NAVIGATE: Navigate to a section/page of the application (e.g., "Show me the customer tab", "Open customers", "Go to billing", "Create a bill", "Open billing", "Start a new bill"). If the user says "Create a bill", "Start a new bill", "Make a bill", or "Open billing", set primaryIntent = "NAVIGATE" and entities.page = "billing".
- MODIFY_PENDING: Modify the amount or customer of an active pending confirmation (e.g., "Actually make that 1500", "Change the amount to 1500").
- CONFIRM: Confirm and save the pending confirmation (e.g., "Yes, save it", "Confirm", "Haan save kar do", "Acchajee. Save 1.", "Save it", "Yes please").
- CANCEL: Cancel or discard the pending confirmation (e.g., "Cancel that", "No, don't save", "Mat karo", "Nahi").
- CANCEL_LAST_ACTION: Undo the last saved transaction.
- END_CONVERSATION: End the voice session (e.g., "Thank you, goodbye", "Stop listening").
- ADD_TO_BILL: User wants to add product(s) or sell item(s) on the bill (e.g., "Add two notebooks", "Add three blue pens", "Notebook ke do pieces add karo", "Sell two drawing books", "Mujhe teen blue pen chahiye", "I want five A4 copier papers", "Add one geometry box"). Match products against Catalogue Products in context. Populate entities.items = [{ name: '...', qty: ... }].
- UPDATE_BILL_ITEM: User wants to change or update product quantity on the active bill (e.g., "Increase notebook quantity to four", "Notebook quantity 4 kar do"). Populate entities.productName and entities.quantity.
- REMOVE_FROM_BILL: User wants to remove a product from the bill (e.g., "Remove the blue pen from the bill", "Blue pen bill se hata do"). Populate entities.productName.
- CLEAR_BILL: User wants to clear/reset the bill ("Clear the bill", "Bill saaf karo").
- CREATE_SALE: User wants to finalize or create an invoice/sale ("Create bill for Ramesh for 500").
- GET_STOCK: Check inventory or stock of a product ("How many notebooks are in stock?").
- CONVERSATIONAL: Greetings, microphone checks ("Could you hear me", "Are you listening?", "Awaz aa rahi hai?", "Hello Jarvis", "Hi"), general questions about NotiBook.
  Set naturalResponseSuggestion to a warm, direct, helpful answer in the USER'S LANGUAGE:
  - English: "Yes, I can hear you clearly! How can I assist you with your ledger today?"
  - Hindi: "हाँ, मैं आपको साफ़ सुन रहा हूँ! आज आपके खाते में क्या दर्ज करना है?"
  - Hinglish: "Haan, main aapko clear sun raha hoon! Aaj aapke ledger mein kya record karna hai?"
- UNKNOWN: Utterance is completely unintelligible.

CRITICAL SEMANTIC RULES:
1. UNDERSTAND COMPLETE MEANING, NEVER SLICE UI WORDS AS CUSTOMERS:
   - Never extract UI or grammar words like "tab", "section", "page", "screen", "account", "customer", "customers" as a customerName.
   - If the user asks a conversational question or mic check like "Could you hear me", "Hello", "How are you", set primaryIntent = "CONVERSATIONAL", actions = [], missingInformation = [], ambiguities = [], and put a direct friendly reply in naturalResponseSuggestion. NEVER ask for a customer name when the user is checking microphone or greeting.
   - If user confirms ("Acchajee. Save 1.", "Yes, save it", "Haan save kardo"), set primaryIntent = "CONFIRM". Never treat "1" in "save 1" as an amount when user is affirming.
   - If the user says "Show me the customer tab", "Open the customer section", or "Take me to customers", set primaryIntent = "NAVIGATE", entities.page = "customers", entities.customerName = null, entities.amount = null.
   - If the user says "Create a bill", "Open billing", "Start a new bill", "Make a bill", or "New bill", set primaryIntent = "NAVIGATE", entities.page = "billing", entities.destination = "billing", entities.customerName = null, entities.amount = null. NEVER ask for a customer name or treat billing navigation as UNKNOWN or missing ledger command.
   - Never interpret indefinite articles like "a" or "one" in "Create a customer" as amount = 1. Only extract amount when the user specifies an actual monetary value.
   - Spoken English quantities like "a thousand" or "another thousand" mean amount = 1000.

2. PRONOUN & MULTI-TURN CONTEXT RESOLUTION:
   - If the user uses a pronoun or reference ("his", "him", "he", "her", "their", "this customer", "that account") or omits the customer name in a follow-up command (e.g., "Add a thousand to his account", "Add 1000 to his account", "Show me his latest transaction"):
     Resolve it to Active Customer in Context (${activeCustomer ? JSON.stringify(activeCustomer) : 'None'}).
     Set entities.customerName = "${activeCustomer?.name || ''}" and entities.customerId = "${activeCustomer?.id || ''}".
   - Never ask "Which customer?" if Active Customer in Context resolves the reference.

3. MULTI-ACTION SENTENCES:
   - When a single sentence contains two actions, such as creating a customer and adding a receivable:
     e.g., "Create Ramesh as a customer and add 1000 to his account" or "Create Ramesh and record that he owes me 1000":
     Set primaryIntent = "ADD_RECEIVABLE", entities.customerName = "Ramesh", entities.amount = 1000,
     and output TWO sequential actions in the actions array:
     Action 1: { "action": "CREATE_CUSTOMER", "parameters": { "customerName": "Ramesh" } }
     Action 2: { "action": "ADD_RECEIVABLE", "parameters": { "customerName": "Ramesh", "usePriorActionResultForCustomerId": true, "amount": 1000 } }

4. PENDING CONFIRMATION UPDATES:
   - When Pending Confirmation is active (${
     pendingConfirmation
       ? JSON.stringify({
           intent: pendingConfirmation.intent,
           personName: pendingConfirmation.personName,
           amount: pendingConfirmation.amount,
         })
       : 'None'
   }):
     * If the user asks to change any detail of the pending entry (e.g., "Actually make that 1500", "Change it to 1500", "Change name to Suresh", "Make it UPI", "Add note for sugar", "No, he owes me"):
       Set primaryIntent = "MODIFY_PENDING", populate the changed fields in entities (amount, customerName, paymentMethod, description, transactionType),
       and set actions = [{ "action": "MODIFY_PENDING", "parameters": { ... } }].
     * If the user says "Yes, save it" or "Confirm":
       Set primaryIntent = "CONFIRM", actions = [{ "action": "CONFIRM", "parameters": {} }]
     * If the user says "Cancel that" or "No, don't save":
       Set primaryIntent = "CANCEL", actions = [{ "action": "CANCEL", "parameters": {} }]`;

    const recentTurnsText = (context.recentTurns || [])
      .slice(-8)
      .map(t => `${t.role.toUpperCase()}: ${t.text}`)
      .join('\n');

    const promptText = `DATABASE CONTEXT:
Known Customers: ${JSON.stringify(knownCustomerList)}
Catalogue Products in Store: ${JSON.stringify((db.products || []).map(p => ({ id: p.id, name: p.name, stockQty: p.stockQty, sellPrice: p.sellPrice })))}
Total Market Receivables: ₹${db.totalReceivables}
Total Market Payables: ₹${db.totalPayables || 0}

CONVERSATION STATE:
Active Customer: ${activeCustomer ? JSON.stringify(activeCustomer) : 'None'}
Last Entity: ${context.lastEntity ? JSON.stringify(context.lastEntity) : 'None'}
Last Action: ${context.lastAction || 'None'}
Pending Confirmation: ${
      pendingConfirmation
        ? JSON.stringify({
            intent: pendingConfirmation.intent,
            personName: pendingConfirmation.personName,
            customerId: pendingConfirmation.customerId,
            amount: pendingConfirmation.amount,
          })
        : 'None'
    }
Pending Clarification: ${pendingClarification ? JSON.stringify(pendingClarification) : 'None'}
Current UI Page: ${context.currentPage || 'home'}

RECENT CONVERSATION TURNS:
${recentTurnsText || 'None'}

USER UTTERANCE:
"${utterance}"

Interpret the complete English utterance semantically and return strictly valid JSON.`;

    const candidateModels = ['gemini-3.8-flash', 'gemini-2.0-flash', 'gemini-flash-lite-latest', 'gemini-3-flash-preview'];
    for (const modelName of candidateModels) {
      try {
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Timeout on ${modelName}`)), 6000)
        );

        const generatePromise = this.ai!.models.generateContent({
          model: modelName,
          contents: promptText,
          config: {
            systemInstruction,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                detectedLanguage: {
                  type: Type.STRING,
                  enum: ['english', 'hindi', 'hinglish'],
                },
                primaryIntent: {
                  type: Type.STRING,
                  enum: [
                    'CREATE_CUSTOMER',
                    'GET_CUSTOMER',
                    'SEARCH_CUSTOMERS',
                    'UPDATE_CUSTOMER',
                    'DELETE_CUSTOMER',
                    'ADD_RECEIVABLE',
                    'ADD_PAYABLE',
                    'ADD_PAYMENT_GIVEN',
                    'RECORD_PAYMENT_RECEIVED',
                    'ADD_TO_BILL',
                    'UPDATE_BILL_ITEM',
                    'REMOVE_FROM_BILL',
                    'CLEAR_BILL',
                    'CREATE_SALE',
                    'GET_STOCK',
                    'GET_BALANCE',
                    'GET_TOTAL_RECEIVABLE',
                    'GET_TOTAL_PAYABLE',
                    'GET_TRANSACTIONS',
                    'GET_LAST_TRANSACTION',
                    'UPDATE_TRANSACTION',
                    'DELETE_TRANSACTION',
                    'NAVIGATE',
                    'MODIFY_PENDING',
                    'CONFIRM',
                    'CANCEL',
                    'CANCEL_LAST_ACTION',
                    'END_CONVERSATION',
                    'CONVERSATIONAL',
                    'UNKNOWN',
                  ],
                },
                userGoalSummary: {
                  type: Type.STRING,
                },
                naturalResponseSuggestion: {
                  type: Type.STRING,
                },
                entities: {
                  type: Type.OBJECT,
                  properties: {
                    customerName: { type: Type.STRING, nullable: true },
                    customerId: { type: Type.STRING, nullable: true },
                    productName: { type: Type.STRING, nullable: true },
                    quantity: { type: Type.NUMBER, nullable: true },
                    items: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          name: { type: Type.STRING },
                          qty: { type: Type.NUMBER },
                          price: { type: Type.NUMBER, nullable: true },
                          productId: { type: Type.STRING, nullable: true },
                        },
                      },
                      nullable: true,
                    },
                    amount: { type: Type.NUMBER, nullable: true },
                    transactionType: { type: Type.STRING, nullable: true },
                    paymentMethod: { type: Type.STRING, nullable: true },
                    page: { type: Type.STRING, nullable: true },
                    navigationTarget: { type: Type.STRING, nullable: true },
                    description: { type: Type.STRING, nullable: true },
                    date: { type: Type.STRING, nullable: true },
                    time: { type: Type.STRING, nullable: true },
                    transactionId: { type: Type.STRING, nullable: true },
                  },
                },
                references: {
                  type: Type.OBJECT,
                  properties: {
                    isPronounOrReference: { type: Type.BOOLEAN },
                    refersTo: {
                      type: Type.STRING,
                      enum: ['active_customer', 'new_customer', 'account', 'pending_confirmation', 'none'],
                    },
                    resolvedCustomerName: { type: Type.STRING, nullable: true },
                    resolvedCustomerId: { type: Type.STRING, nullable: true },
                  },
                  required: ['isPronounOrReference', 'refersTo'],
                },
                missingInformation: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                ambiguities: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                clarificationQuestion: {
                  type: Type.STRING,
                  nullable: true,
                },
                actions: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      action: { type: Type.STRING },
                      parameters: {
                        type: Type.OBJECT,
                        properties: {
                          customerName: { type: Type.STRING, nullable: true },
                          customerId: { type: Type.STRING, nullable: true },
                          productName: { type: Type.STRING, nullable: true },
                          quantity: { type: Type.NUMBER, nullable: true },
                          targetProductName: { type: Type.STRING, nullable: true },
                          newQty: { type: Type.NUMBER, nullable: true },
                          items: {
                            type: Type.ARRAY,
                            items: {
                              type: Type.OBJECT,
                              properties: {
                                name: { type: Type.STRING },
                                qty: { type: Type.NUMBER },
                                price: { type: Type.NUMBER, nullable: true },
                                productId: { type: Type.STRING, nullable: true },
                              },
                            },
                            nullable: true,
                          },
                          usePriorActionResultForCustomerId: { type: Type.BOOLEAN, nullable: true },
                          amount: { type: Type.NUMBER, nullable: true },
                          transactionType: { type: Type.STRING, nullable: true },
                          paymentMethod: { type: Type.STRING, nullable: true },
                          destination: { type: Type.STRING, nullable: true },
                          page: { type: Type.STRING, nullable: true },
                          description: { type: Type.STRING, nullable: true },
                        },
                      },
                    },
                    required: ['action'],
                  },
                },
              },
              required: ['detectedLanguage', 'primaryIntent', 'actions', 'missingInformation', 'ambiguities'],
            },
          },
        });

        const response: any = await Promise.race([generatePromise, timeoutPromise]);
        const jsonText = response.text?.trim();
        if (jsonText) {
          const parsed = JSON.parse(jsonText);
          // Keep the actual detected language from Gemini (do NOT hardcode 'english')
          if (!['english', 'hindi', 'hinglish'].includes(parsed.detectedLanguage)) {
            parsed.detectedLanguage = 'english';
          }
          return parsed as SemanticActionPlan;
        }
      } catch (err: any) {
        console.warn(`[SemanticActionPlanner] Model ${modelName} error:`, err.message || err);
      }
    }

    throw new Error('All Gemini candidate models failed');
  }

  /**
   * Validates Gemini's semantic plan against real database IDs and activeCustomer context.
   * Never uses regex sentence slicing to override Gemini.
   */
  private enrichAndValidateSemanticPlan(
    raw: string,
    aiPlan: SemanticActionPlan,
    context: ConversationContext,
    db: DatabaseSnapshot
  ): SemanticActionPlan {
    aiPlan.detectedLanguage = aiPlan.detectedLanguage || 'english';
    const intent = (aiPlan.primaryIntent || 'UNKNOWN') as StrictVoiceIntent;

    // 0. Handle CONVERSATIONAL directly: greetings, mic checks, small talk
    if (intent === 'CONVERSATIONAL') {
      aiPlan.actions = [];
      aiPlan.missingInformation = [];
      aiPlan.ambiguities = [];
      aiPlan.requiresConfirmation = false;
      if (!aiPlan.naturalResponseSuggestion) {
        if (aiPlan.detectedLanguage === 'hindi') {
          aiPlan.naturalResponseSuggestion = 'हाँ, मैं आपको साफ़ सुन रहा हूँ! आज आपके खाते में क्या दर्ज करना है?';
        } else if (aiPlan.detectedLanguage === 'hinglish') {
          aiPlan.naturalResponseSuggestion = 'Haan, main aapko clear sun raha hoon! Aaj aapke ledger mein kya record karna hai?';
        } else {
          aiPlan.naturalResponseSuggestion = 'Yes, I can hear you clearly! How can I assist you with your ledger today?';
        }
      }
      aiPlan.structuredInterpretation = {
        intent: 'CONVERSATIONAL',
        customer_name: null,
        person_name: null,
        amount: null,
        currency: 'INR',
        description: null,
        date: null,
        confidence: 0.99,
        requires_confirmation: false,
        detected_language: aiPlan.detectedLanguage || 'english',
      };
      return aiPlan;
    }

    // 0b. Handle CONFIRM and CANCEL directly
    if (intent === 'CONFIRM' || intent === 'CANCEL') {
      aiPlan.missingInformation = [];
      aiPlan.ambiguities = [];
      aiPlan.requiresConfirmation = false;
      aiPlan.actions = [{ action: intent, parameters: {} }];
      aiPlan.structuredInterpretation = {
        intent,
        customer_name: null,
        person_name: null,
        amount: null,
        currency: 'INR',
        description: null,
        date: null,
        confidence: 0.99,
        requires_confirmation: false,
        detected_language: aiPlan.detectedLanguage || 'english',
      };
      return aiPlan;
    }

    // 0c. Handle Billing Intents: ADD_TO_BILL, UPDATE_BILL_ITEM, REMOVE_FROM_BILL, CLEAR_BILL
    if (intent === 'ADD_TO_BILL' || intent === 'UPDATE_BILL_ITEM' || intent === 'REMOVE_FROM_BILL' || intent === 'CLEAR_BILL') {
      aiPlan.requiresConfirmation = false;
      aiPlan.missingInformation = [];
      aiPlan.ambiguities = [];

      // Ground and enrich billing items against the actual catalogue using catalogueMatcher
      const catalogParsed = parseBillingVoiceIntent(raw, (db.products || []) as any);
      if (catalogParsed.action === 'ADD_ITEMS' && catalogParsed.items && catalogParsed.items.length > 0) {
        const enrichedItems = catalogParsed.items.map(m => ({
          name: m.product.name,
          qty: m.requestedQty,
          price: m.product.sellPrice,
          productId: m.product.id,
          availableStock: m.product.stockQty,
        }));
        if (!aiPlan.entities) aiPlan.entities = {};
        aiPlan.entities.items = enrichedItems;
        if (catalogParsed.customerName) {
          aiPlan.entities.customerName = catalogParsed.customerName;
        }
      } else if (catalogParsed.action === 'UPDATE_QTY' && (catalogParsed.newQty !== undefined || catalogParsed.deltaQty !== undefined)) {
        if (!aiPlan.entities) aiPlan.entities = {};
        aiPlan.entities.productName = catalogParsed.targetProductName;
        aiPlan.entities.quantity = catalogParsed.newQty;
        (aiPlan.entities as any).deltaQty = catalogParsed.deltaQty;
      } else if (catalogParsed.action === 'REMOVE_ITEM') {
        if (!aiPlan.entities) aiPlan.entities = {};
        aiPlan.entities.productName = catalogParsed.targetProductName;
        (aiPlan.entities as any).removeQty = catalogParsed.removeQty;
        (aiPlan.entities as any).removeAll = catalogParsed.removeAll;
      }

      aiPlan.actions = [{
        action: intent,
        parameters: {
          items: aiPlan.entities?.items,
          productName: aiPlan.entities?.productName,
          targetProductName: catalogParsed.targetProductName || aiPlan.entities?.productName,
          quantity: aiPlan.entities?.quantity,
          newQty: catalogParsed.newQty ?? aiPlan.entities?.quantity,
          deltaQty: catalogParsed.deltaQty,
          customerName: aiPlan.entities?.customerName,
          removeQty: (aiPlan.entities as any)?.removeQty,
          removeAll: (aiPlan.entities as any)?.removeAll,
        }
      }];

      aiPlan.structuredInterpretation = {
        intent,
        customer_name: aiPlan.entities?.customerName || null,
        person_name: aiPlan.entities?.customerName || null,
        amount: null,
        currency: 'INR',
        description: aiPlan.entities?.productName || null,
        date: null,
        confidence: 0.95,
        requires_confirmation: false,
        detected_language: aiPlan.detectedLanguage || 'english',
      };
      return aiPlan;
    }

    // 1. Validate NAVIGATE: never allow navigation to carry a customerName or amount
    if (intent === 'NAVIGATE') {
      const targetPage =
        aiPlan.entities?.page ||
        aiPlan.entities?.navigationTarget ||
        aiPlan.actions?.[0]?.parameters?.destination ||
        aiPlan.actions?.[0]?.parameters?.page ||
        'customers';
      aiPlan.entities = {
        ...aiPlan.entities,
        page: targetPage,
        navigationTarget: targetPage,
        customerName: null,
        amount: null,
      };
      aiPlan.requiresConfirmation = false;
      aiPlan.actions = [
        {
          action: 'NAVIGATE',
          parameters: { destination: targetPage, page: targetPage },
        },
      ];
      aiPlan.structuredInterpretation = {
        intent: 'NAVIGATE',
        customer_name: null,
        person_name: null,
        amount: null,
        currency: 'INR',
        description: null,
        date: null,
        page: targetPage,
        confidence: 0.98,
        requires_confirmation: false,
        detected_language: aiPlan.detectedLanguage || 'english',
        navigation_target: targetPage,
      };
      return aiPlan;
    }

    // 2. Validate amount: ensure non-financial intents never carry a stray amount
    const spokenAmount = parseSpokenIndianAmount(raw);
    let validatedAmount: number | null = aiPlan.entities?.amount ?? spokenAmount ?? null;
    const hasFinancialSubAction = aiPlan.actions?.some(a =>
      ['ADD_RECEIVABLE', 'ADD_PAYABLE', 'ADD_PAYMENT_GIVEN', 'RECORD_PAYMENT_RECEIVED'].includes(a.action)
    );
    if (
      (intent === 'CREATE_CUSTOMER' && !hasFinancialSubAction) ||
      ['GET_BALANCE', 'GET_LEDGER', 'GET_TRANSACTIONS', 'GET_LAST_TRANSACTION', 'GET_CUSTOMER', 'SEARCH_CUSTOMERS'].includes(intent)
    ) {
      validatedAmount = null;
    }

    // 3. Resolve customer against Active Customer context and real Database records
    let candidateName =
      aiPlan.entities?.customerName ||
      aiPlan.references?.resolvedCustomerName ||
      aiPlan.actions?.find(a => a.parameters?.customerName)?.parameters?.customerName ||
      null;

    if (candidateName) {
      candidateName = cleanExtractedCustomerName(candidateName) || null;
    }

    let resolvedCustomer: { id: string; name: string; balance: number; phone?: string } | undefined;
    const safeCustomers = (db?.customers || []) as any[];
    if (candidateName) {
      const dbRes = resolveCustomerAgainstDatabase(candidateName, safeCustomers);
      if (dbRes.customer) {
        resolvedCustomer = dbRes.customer;
        candidateName = dbRes.customer.name;
      } else if (
        context.activeCustomer &&
        context.activeCustomer.name.toLowerCase() === candidateName.toLowerCase()
      ) {
        resolvedCustomer = {
          id: context.activeCustomer.id,
          name: context.activeCustomer.name,
          balance: context.activeCustomer.balance ?? 0,
          phone: context.activeCustomer.phone,
        };
        candidateName = context.activeCustomer.name;
      }
    } else if (
      context.activeCustomer &&
      (aiPlan.references?.isPronounOrReference ||
        /\b(his|him|he|her|their|that\s+customer|this\s+customer|his\s+account|their\s+account)\b/i.test(raw) ||
        [
          'ADD_RECEIVABLE',
          'ADD_PAYABLE',
          'ADD_PAYMENT_GIVEN',
          'RECORD_PAYMENT_RECEIVED',
          'GET_BALANCE',
          'GET_LEDGER',
          'GET_TRANSACTIONS',
          'GET_LAST_TRANSACTION',
        ].includes(intent))
    ) {
      const fromDb = safeCustomers.find(
        c =>
          c.id === context.activeCustomer!.id ||
          c.name.toLowerCase() === context.activeCustomer!.name.toLowerCase()
      );
      resolvedCustomer = fromDb || {
        id: context.activeCustomer.id,
        name: context.activeCustomer.name,
        balance: context.activeCustomer.balance ?? 0,
        phone: context.activeCustomer.phone,
      };
      candidateName = resolvedCustomer?.name || context.activeCustomer.name;
    }

    // 4. Validate required fields for CREATE_CUSTOMER
    if (intent === 'CREATE_CUSTOMER' && !candidateName) {
      aiPlan.missingInformation = ['customer'];
      aiPlan.requiresConfirmation = false;
      aiPlan.actions = [];
      if (!aiPlan.clarificationQuestion) {
        aiPlan.clarificationQuestion = 'What is the name of the customer you would like to create?';
      }
      return aiPlan;
    }

    // 5. Validate required fields for financial write intents
    if (FINANCIAL_CONFIRMATION_INTENTS.has(intent)) {
      const missing: string[] = [];
      if (!candidateName) missing.push('customer');
      if (
        ['ADD_RECEIVABLE', 'ADD_PAYABLE', 'ADD_PAYMENT_GIVEN', 'RECORD_PAYMENT_RECEIVED'].includes(intent) &&
        (validatedAmount === null || validatedAmount <= 0)
      ) {
        missing.push('amount');
      }

      if (missing.length > 0) {
        aiPlan.missingInformation = missing;
        aiPlan.requiresConfirmation = false;
        aiPlan.actions = [];
        if (!aiPlan.clarificationQuestion) {
          aiPlan.clarificationQuestion = missing.includes('customer')
            ? `Which customer's account should I record this ${validatedAmount ? `₹${validatedAmount} ` : ''}entry for?`
            : `What is the amount to record for ${candidateName}?`;
        }
        return aiPlan;
      }
    }

    const hasCreateAndTransaction =
      aiPlan.actions?.some(a => a.action === 'CREATE_CUSTOMER') &&
      aiPlan.actions?.some(a =>
        ['ADD_RECEIVABLE', 'ADD_PAYABLE', 'ADD_PAYMENT_GIVEN', 'RECORD_PAYMENT_RECEIVED'].includes(a.action)
      );

    const requiresConfirmation = FINANCIAL_CONFIRMATION_INTENTS.has(intent) || hasCreateAndTransaction;
    const existingBal = resolvedCustomer ? resolvedCustomer.balance : 0;
    const delta =
      intent === 'RECORD_PAYMENT_RECEIVED' || intent === 'ADD_PAYABLE'
        ? -(validatedAmount || 0)
        : validatedAmount || 0;

    aiPlan.requiresConfirmation = requiresConfirmation;
    aiPlan.entities = {
      ...aiPlan.entities,
      customerName: candidateName,
      customerId: resolvedCustomer?.id || aiPlan.entities?.customerId || null,
      amount: validatedAmount,
    };

    if (!aiPlan.actions || aiPlan.actions.length === 0) {
      if (intent !== 'UNKNOWN') {
        aiPlan.actions = [
          {
            action: intent as PlannedActionType,
            parameters: {
              customerName: candidateName,
              customerId: resolvedCustomer?.id || null,
              amount: validatedAmount,
              description: aiPlan.entities?.description || null,
              page: aiPlan.entities?.page || aiPlan.entities?.navigationTarget || null,
            },
          },
        ];
      }
    } else {
      aiPlan.actions = aiPlan.actions.map(act => ({
        ...act,
        parameters: {
          ...act.parameters,
          customerName: act.parameters?.customerName
            ? cleanExtractedCustomerName(act.parameters.customerName) || candidateName
            : candidateName,
          customerId: act.parameters?.customerId || resolvedCustomer?.id || null,
          amount:
            act.action === 'CREATE_CUSTOMER'
              ? null
              : act.parameters?.amount ?? validatedAmount,
        },
      }));
    }

    aiPlan.structuredInterpretation = {
      intent: hasCreateAndTransaction
        ? (aiPlan.actions.find(a => a.action !== 'CREATE_CUSTOMER')?.action as StrictVoiceIntent) || 'ADD_RECEIVABLE'
        : intent,
      secondary_intent: hasCreateAndTransaction ? 'CREATE_CUSTOMER' : null,
      customer_name: candidateName,
      person_name: candidateName,
      customer_id: resolvedCustomer?.id || null,
      amount: validatedAmount,
      currency: 'INR',
      transaction_type:
        intent === 'ADD_RECEIVABLE'
          ? 'receivable'
          : intent === 'ADD_PAYABLE'
          ? 'payable'
          : intent === 'RECORD_PAYMENT_RECEIVED'
          ? 'payment_received'
          : intent === 'ADD_PAYMENT_GIVEN'
          ? 'payment_given'
          : null,
      description: aiPlan.entities?.description || null,
      date: aiPlan.entities?.date || new Date().toISOString().slice(0, 10),
      time: aiPlan.entities?.time || null,
      transaction_id: aiPlan.entities?.transactionId || null,
      page: aiPlan.entities?.page || aiPlan.entities?.navigationTarget || null,
      confidence: 0.96,
      requires_confirmation: requiresConfirmation,
      is_addition_to_existing: /\b(another|more|additional)\b/i.test(raw),
      existing_balance: resolvedCustomer ? existingBal : null,
      new_balance_preview: validatedAmount !== null ? existingBal + delta : null,
      clarification_question: aiPlan.clarificationQuestion || null,
      detected_language: aiPlan.detectedLanguage || 'english',
      navigation_target: aiPlan.entities?.page || aiPlan.entities?.navigationTarget || null,
    };

    return aiPlan;
  }

  /**
   * Robust deterministic parser when Gemini API is unreachable or returns unknown.
   */
  private planWhenOffline(
    raw: string,
    context: ConversationContext,
    db?: DatabaseSnapshot
  ): SemanticActionPlan {
    const text = raw.trim().replace(/[.,!?]+$/, '').trim();
    const lower = text.toLowerCase();

    // 0. Active Confirmation / Cancellation
    if (context.pendingConfirmation) {
      if (isConfirmationUtterance(raw)) {
        return {
          detectedLanguage: 'english',
          primaryIntent: 'CONFIRM',
          userGoalSummary: 'Confirm pending action',
          requiresConfirmation: false,
          entities: {},
          references: { isPronounOrReference: false, refersTo: 'pending_confirmation' },
          missingInformation: [],
          ambiguities: [],
          actions: [{ action: 'CONFIRM', parameters: {} }],
        };
      }
      if (isCancellationUtterance(raw)) {
        return {
          detectedLanguage: 'english',
          primaryIntent: 'CANCEL',
          userGoalSummary: 'Cancel pending action',
          requiresConfirmation: false,
          entities: {},
          references: { isPronounOrReference: false, refersTo: 'pending_confirmation' },
          missingInformation: [],
          ambiguities: [],
          actions: [{ action: 'CANCEL', parameters: {} }],
        };
      }
    }

    // Helper: parse amount
    const extractAmount = (str: string): number | null => {
      const match = str.match(/(?:rs\.?|inr|₹|rupees)?\s*(\d+(?:\.\d+)?)\s*(?:rs\.?|inr|₹|rupees)?/i);
      if (match && match[1]) {
        return parseFloat(match[1]);
      }
      return parseSpokenIndianAmount(str);
    };

    // Helper: resolve pronouns against active context
    const activeCustName = context.activeCustomer?.name || null;
    const isPronounRef = /\b(his|him|her|their|he|she|this\s+customer|that\s+account|it)\b/i.test(lower);

    // 0b. Billing Navigation Intents: "Create a bill", "Open billing", "Start a new bill", etc.
    const isBillingNavigation =
      /^(?:please\s+|can\s+you\s+)?(?:create\s+a?\s*(?:new\s*)?bill|open\s+billing(?:\s+screen|\s+tab|\s+page)?|open\s+bill|start\s+a?\s*(?:new\s*)?bill|make\s+a?\s*(?:new\s*)?bill|new\s+bill|go\s+to\s+billing|billing\s+screen|bill\s+banao|naya\s+bill\s+banao|billing\s+kholo)\s*$/i.test(lower);

    if (isBillingNavigation) {
      const billLang = detectLanguage(raw) || 'english';
      return {
        detectedLanguage: billLang,
        primaryIntent: 'NAVIGATE',
        userGoalSummary: 'Open billing screen',
        requiresConfirmation: false,
        entities: { page: 'billing', destination: 'billing' },
        references: { isPronounOrReference: false, refersTo: 'none' },
        missingInformation: [],
        ambiguities: [],
        naturalResponseSuggestion:
          billLang === 'hindi'
            ? 'बिलिंग स्क्रीन खोल रहा हूँ।'
            : billLang === 'hinglish'
            ? 'Billing screen open kar raha hoon.'
            : 'Opening billing screen.',
        actions: [{ action: 'NAVIGATE', parameters: { destination: 'billing', page: 'billing' } }],
      };
    }

    // 0c. Billing & Catalogue Intents (Products, Adjustments, Removals)
    const billingIntent = parseBillingVoiceIntent(raw, ((db && db.products) || []) as any);
    const billLang = detectLanguage(raw) || 'english';
    if (billingIntent.action === 'OPEN_BILLING') {
      return {
        detectedLanguage: billLang,
        primaryIntent: 'NAVIGATE',
        userGoalSummary: 'Open billing screen',
        requiresConfirmation: false,
        entities: { page: 'billing', destination: 'billing' },
        references: { isPronounOrReference: false, refersTo: 'none' },
        missingInformation: [],
        ambiguities: [],
        naturalResponseSuggestion:
          billLang === 'hindi'
            ? 'बिलिंग स्क्रीन खोल रहा हूँ। आप कौन से सामान जोड़ना चाहते हैं?'
            : billLang === 'hinglish'
            ? 'Billing screen open kar raha hoon. Kaun se items add karne hain?'
            : 'Opening billing screen. Which products would you like to add?',
        actions: [{ action: 'NAVIGATE', parameters: { destination: 'billing', page: 'billing' } }],
      };
    }
    if (billingIntent.action === 'CLARIFY') {
      const unmatched = billingIntent.unmatchedItems?.join(', ') || 'those items';
      const clarifyText = billingIntent.clarificationMessage || (
        billLang === 'hindi'
          ? `कैटलॉग में "${unmatched}" नहीं मिला। कृपया बताएं कि आप कौन सा सामान जोड़ना चाहते हैं।`
          : `I couldn't find "${unmatched}" in your catalogue. Which product did you mean?`
      );
      return {
        detectedLanguage: billLang,
        primaryIntent: 'CONVERSATIONAL',
        userGoalSummary: `Clarify products: ${unmatched}`,
        requiresConfirmation: false,
        entities: {},
        references: { isPronounOrReference: false, refersTo: 'none' },
        missingInformation: [],
        ambiguities: [],
        clarificationQuestion: clarifyText,
        naturalResponseSuggestion: clarifyText,
        actions: [],
      };
    }
    if (billingIntent.action === 'ADD_ITEMS' && billingIntent.items && billingIntent.items.length > 0) {
      const items = billingIntent.items.map(m => ({
        name: m.product.name,
        qty: m.requestedQty,
        price: m.product.sellPrice,
        productId: m.product.id,
        availableStock: m.product.stockQty,
      }));
      const summary = items.map(i => `${i.qty} ${i.name}`).join(', ');
      return {
        detectedLanguage: billLang,
        primaryIntent: 'ADD_TO_BILL',
        userGoalSummary: `Add ${summary} to bill`,
        requiresConfirmation: false,
        entities: {
          items,
          customerName: billingIntent.customerName || activeCustName || undefined,
        },
        references: { isPronounOrReference: false, refersTo: 'none' },
        missingInformation: [],
        ambiguities: [],
        actions: [{
          action: 'ADD_TO_BILL',
          parameters: {
            items,
            customerName: billingIntent.customerName || activeCustName || undefined,
          },
        }],
      };
    }
    if (billingIntent.action === 'UPDATE_QTY' && (billingIntent.newQty !== undefined || billingIntent.deltaQty !== undefined)) {
      const goalSummary = billingIntent.deltaQty
        ? (billingIntent.deltaQty > 0
          ? `Increase ${billingIntent.targetProductName} quantity by ${billingIntent.deltaQty}`
          : `Reduce ${billingIntent.targetProductName} quantity by ${Math.abs(billingIntent.deltaQty)}`)
        : `Update ${billingIntent.targetProductName} quantity to ${billingIntent.newQty}`;

      return {
        detectedLanguage: billLang,
        primaryIntent: 'UPDATE_BILL_ITEM',
        userGoalSummary: goalSummary,
        requiresConfirmation: false,
        entities: {
          productName: billingIntent.targetProductName,
          quantity: billingIntent.newQty,
          deltaQty: billingIntent.deltaQty,
        },
        references: { isPronounOrReference: false, refersTo: 'none' },
        missingInformation: [],
        ambiguities: [],
        actions: [{
          action: 'UPDATE_BILL_ITEM',
          parameters: {
            targetProductName: billingIntent.targetProductName,
            newQty: billingIntent.newQty,
            deltaQty: billingIntent.deltaQty,
          },
        }],
      };
    }
    if (billingIntent.action === 'REMOVE_ITEM') {
      return {
        detectedLanguage: billLang,
        primaryIntent: 'REMOVE_FROM_BILL',
        userGoalSummary: `Remove ${billingIntent.targetProductName} from bill`,
        requiresConfirmation: false,
        entities: {
          productName: billingIntent.targetProductName,
          removeQty: billingIntent.removeQty,
          removeAll: billingIntent.removeAll,
        },
        references: { isPronounOrReference: false, refersTo: 'none' },
        missingInformation: [],
        ambiguities: [],
        actions: [{
          action: 'REMOVE_FROM_BILL',
          parameters: {
            targetProductName: billingIntent.targetProductName,
            removeQty: billingIntent.removeQty,
            removeAll: billingIntent.removeAll,
          },
        }],
      };
    }
    if (billingIntent.action === 'CLEAR_BILL') {
      return {
        detectedLanguage: billLang,
        primaryIntent: 'CLEAR_BILL',
        userGoalSummary: 'Clear all items from bill',
        requiresConfirmation: false,
        entities: {},
        references: { isPronounOrReference: false, refersTo: 'none' },
        missingInformation: [],
        ambiguities: [],
        actions: [{ action: 'CLEAR_BILL', parameters: {} }],
      };
    }

    // 1. COMPOUND INTENT: "Create a customer [Name] and add [Amount] (rupees) into it / to his account"
    // e.g. "Create a customer Ramesh and add 1000 rupees into it"
    // e.g. "Create customer Ramesh and add 1000 to his account"
    // e.g. "Create Ramesh and add 1000"
    const compoundMatch =
      lower.match(/(?:create|add|register|make)\s+(?:a\s+)?(?:new\s+)?customer\s+(?:called\s+|named\s+)?([a-zA-Z\s]+?)\s+(?:and|aur|\&)\s+(?:add|record|put|daal)\s+(.+)/i) ||
      lower.match(/(?:create|add)\s+([a-zA-Z\s]+?)\s+(?:as\s+(?:a\s+)?customer\s+)?(?:and|aur|\&)\s+(?:add|record|put)\s+(.+)/i);

    if (compoundMatch) {
      const rawName = compoundMatch[1].trim();
      const afterAction = compoundMatch[2].trim();
      const cleanName = cleanExtractedCustomerName(rawName) || rawName.charAt(0).toUpperCase() + rawName.slice(1);
      const parsedAmt = extractAmount(afterAction);

      if (cleanName && parsedAmt) {
        return {
          detectedLanguage: 'english',
          primaryIntent: 'ADD_RECEIVABLE',
          userGoalSummary: `Create customer ${cleanName} and add ₹${parsedAmt} receivable`,
          requiresConfirmation: true,
          entities: {
            customerName: cleanName,
            amount: parsedAmt,
            transactionType: 'RECEIVABLE',
          },
          references: { isPronounOrReference: false, refersTo: 'new_customer', resolvedCustomerName: cleanName },
          missingInformation: [],
          ambiguities: [],
          actions: [
            {
              action: 'CREATE_CUSTOMER',
              parameters: { customerName: cleanName },
            },
            {
              action: 'ADD_RECEIVABLE',
              parameters: { customerName: cleanName, amount: parsedAmt, usePriorActionResultForCustomerId: true },
            },
          ],
        };
      }
    }

    // 2. Standalone CREATE_CUSTOMER: "Create a customer Ramesh", "Add customer Ramesh"
    const createCustMatch =
      lower.match(/^(?:create|add|register|new)\s+(?:a\s+)?(?:new\s+)?customer\s+(?:called\s+|named\s+)?([a-zA-Z\s]+)$/i) ||
      lower.match(/^customer\s+(?:called\s+|named\s+)?([a-zA-Z\s]+)$/i);

    if (createCustMatch && !lower.includes('tab') && !lower.includes('section') && !lower.includes('page')) {
      const rawName = createCustMatch[1].trim();
      const cleanName = cleanExtractedCustomerName(rawName) || rawName.charAt(0).toUpperCase() + rawName.slice(1);
      if (cleanName) {
        return {
          detectedLanguage: 'english',
          primaryIntent: 'CREATE_CUSTOMER',
          userGoalSummary: `Create new customer ${cleanName}`,
          requiresConfirmation: false,
          entities: {
            customerName: cleanName,
          },
          references: { isPronounOrReference: false, refersTo: 'new_customer', resolvedCustomerName: cleanName },
          missingInformation: [],
          ambiguities: [],
          actions: [
            {
              action: 'CREATE_CUSTOMER',
              parameters: { customerName: cleanName },
            },
          ],
        };
      }
    }

    // 3. Standalone ADD_RECEIVABLE: "Add 1000 to Ramesh's account", "Ramesh owes me 1000", "Add 1000 to his account"
    const addRecMatch =
      lower.match(/(?:add|put|record)\s+(?:a\s+)?(.+?)\s+(?:to|against|in|for)\s+([a-zA-Z\s]+?)(?:'s)?\s*(?:account|ledger)?$/i) ||
      lower.match(/([a-zA-Z\s]+?)\s+(?:owes\s+(?:me\s+)?|has\s+to\s+pay\s+(?:me\s+)?)(.+)/i);

    if (addRecMatch) {
      let amtStr = addRecMatch[1].trim();
      let nameStr = addRecMatch[2].trim();

      if (lower.includes('owes') || lower.includes('has to pay')) {
        nameStr = addRecMatch[1].trim();
        amtStr = addRecMatch[2].trim();
      }

      let targetName = cleanExtractedCustomerName(nameStr);
      if (!targetName && (isPronounRef || /^(his|him|her|their|it)$/i.test(nameStr))) {
        targetName = activeCustName || '';
      }
      const parsedAmt = extractAmount(amtStr);

      if (targetName && parsedAmt) {
        return {
          detectedLanguage: 'english',
          primaryIntent: 'ADD_RECEIVABLE',
          userGoalSummary: `Add ₹${parsedAmt} receivable to ${targetName}`,
          requiresConfirmation: true,
          entities: {
            customerName: targetName,
            amount: parsedAmt,
            transactionType: 'RECEIVABLE',
          },
          references: { isPronounOrReference: Boolean(isPronounRef), refersTo: isPronounRef ? 'active_customer' : 'none', resolvedCustomerName: targetName },
          missingInformation: [],
          ambiguities: [],
          actions: [
            {
              action: 'ADD_RECEIVABLE',
              parameters: { customerName: targetName, amount: parsedAmt },
            },
          ],
        };
      }
    }

    // 4. Standalone RECORD_PAYMENT_RECEIVED: "Ramesh paid 500", "Received 500 from Ramesh", "Ramesh gave 500"
    const paidMatch =
      lower.match(/([a-zA-Z\s]+?)\s+(?:paid|gave|given|settled)\s+(.+)/i) ||
      lower.match(/(?:received|got|collected)\s+(.+?)\s+from\s+([a-zA-Z\s]+)/i);

    if (paidMatch) {
      let nameStr = paidMatch[1].trim();
      let amtStr = paidMatch[2].trim();

      if (lower.startsWith('received') || lower.startsWith('got') || lower.startsWith('collected')) {
        amtStr = paidMatch[1].trim();
        nameStr = paidMatch[2].trim();
      }

      let targetName = cleanExtractedCustomerName(nameStr);
      if (!targetName && (isPronounRef || /^(his|him|her|he|she)$/i.test(nameStr))) {
        targetName = activeCustName || '';
      }
      const parsedAmt = extractAmount(amtStr);

      if (targetName && parsedAmt) {
        return {
          detectedLanguage: 'english',
          primaryIntent: 'RECORD_PAYMENT_RECEIVED',
          userGoalSummary: `Record ₹${parsedAmt} payment received from ${targetName}`,
          requiresConfirmation: true,
          entities: {
            customerName: targetName,
            amount: parsedAmt,
            transactionType: 'PAYMENT_RECEIVED',
          },
          references: { isPronounOrReference: Boolean(isPronounRef), refersTo: isPronounRef ? 'active_customer' : 'none', resolvedCustomerName: targetName },
          missingInformation: [],
          ambiguities: [],
          actions: [
            {
              action: 'RECORD_PAYMENT_RECEIVED',
              parameters: { customerName: targetName, amount: parsedAmt },
            },
          ],
        };
      }
    }

    // 5. Standalone ADD_PAYMENT_GIVEN: "I gave 500 to Ramesh", "Gave 500 to Ramesh"
    const gaveMatch = lower.match(/(?:i\s+)?(?:gave|paid|handed)\s+(.+?)\s+to\s+([a-zA-Z\s]+)/i);
    if (gaveMatch) {
      const amtStr = gaveMatch[1].trim();
      const nameStr = gaveMatch[2].trim();
      let targetName = cleanExtractedCustomerName(nameStr);
      if (!targetName && isPronounRef) targetName = activeCustName || '';
      const parsedAmt = extractAmount(amtStr);

      if (targetName && parsedAmt) {
        return {
          detectedLanguage: 'english',
          primaryIntent: 'ADD_PAYMENT_GIVEN',
          userGoalSummary: `Record ₹${parsedAmt} payment given to ${targetName}`,
          requiresConfirmation: true,
          entities: {
            customerName: targetName,
            amount: parsedAmt,
            transactionType: 'PAYMENT_GIVEN',
          },
          references: { isPronounOrReference: Boolean(isPronounRef), refersTo: isPronounRef ? 'active_customer' : 'none', resolvedCustomerName: targetName },
          missingInformation: [],
          ambiguities: [],
          actions: [
            {
              action: 'ADD_PAYMENT_GIVEN',
              parameters: { customerName: targetName, amount: parsedAmt },
            },
          ],
        };
      }
    }

    // 6. Navigation: "Open customers", "Show customer tab", "Go to billing", "Go home", "Open stocks"
    const navMatch = lower.match(
      /(?:open|go\s+to|show|take\s+me\s+to|navigate\s+to)\s+(?:the\s+)?(customers?|clients?|parties|billing|invoices?|bills?|transactions?|passbook|daybook|stocks?|inventory|products?|home|dashboard)/i
    );
    if (navMatch) {
      const target = navMatch[1].toLowerCase();
      let dest = 'home';
      if (target.includes('cust') || target.includes('client') || target.includes('parti')) dest = 'customers';
      else if (target.includes('bill') || target.includes('inv')) dest = 'billing';
      else if (target.includes('tx') || target.includes('trans') || target.includes('pass') || target.includes('day')) dest = 'transactions';
      else if (target.includes('stock') || target.includes('invent') || target.includes('prod')) dest = 'stocks';
      else if (target.includes('home') || target.includes('dash')) dest = 'home';

      return {
        detectedLanguage: 'english',
        primaryIntent: 'NAVIGATE',
        userGoalSummary: `Navigate to ${dest}`,
        requiresConfirmation: false,
        entities: { page: dest },
        references: { isPronounOrReference: false, refersTo: 'none' },
        missingInformation: [],
        ambiguities: [],
        actions: [{ action: 'NAVIGATE', parameters: { destination: dest, page: dest } }],
      };
    }

    // 7. GET_BALANCE: "Show Ramesh's balance", "What is Ramesh balance", "How much does Ramesh owe"
    const balMatch = lower.match(
      /(?:show|check|what\s+is|how\s+much\s+(?:does)?)\s+([a-zA-Z\s]+?)(?:'s)?\s*(?:balance|dues|khata|owe)/i
    );
    if (balMatch) {
      const nameStr = balMatch[1].trim();
      let targetName = cleanExtractedCustomerName(nameStr);
      if (!targetName && isPronounRef) targetName = activeCustName || '';
      if (targetName) {
        return {
          detectedLanguage: 'english',
          primaryIntent: 'GET_BALANCE',
          userGoalSummary: `Check balance for ${targetName}`,
          requiresConfirmation: false,
          entities: { customerName: targetName },
          references: { isPronounOrReference: Boolean(isPronounRef), refersTo: isPronounRef ? 'active_customer' : 'none', resolvedCustomerName: targetName },
          missingInformation: [],
          ambiguities: [],
          actions: [{ action: 'GET_BALANCE', parameters: { customerName: targetName } }],
        };
      }
    }

    // 8. Total Market summaries
    if (lower.includes('total receivable') || lower.includes('total dues') || lower.includes('market dues')) {
      return {
        detectedLanguage: 'english',
        primaryIntent: 'GET_TOTAL_RECEIVABLE',
        userGoalSummary: 'Get total receivables',
        requiresConfirmation: false,
        entities: {},
        references: { isPronounOrReference: false, refersTo: 'none' },
        missingInformation: [],
        ambiguities: [],
        actions: [{ action: 'GET_TOTAL_RECEIVABLE', parameters: {} }],
      };
    }
    if (lower.includes('total payable')) {
      return {
        detectedLanguage: 'english',
        primaryIntent: 'GET_TOTAL_PAYABLE',
        userGoalSummary: 'Get total payables',
        requiresConfirmation: false,
        entities: {},
        references: { isPronounOrReference: false, refersTo: 'none' },
        missingInformation: [],
        ambiguities: [],
        actions: [{ action: 'GET_TOTAL_PAYABLE', parameters: {} }],
      };
    }

    // 10. Shorthand Name + Amount or Amount + Name: "Ramesh 500", "500 Ramesh", "Ramesh 500 rupees"
    const nameAmountMatch = lower.match(/^([a-zA-Z\s]+?)\s+(?:rs\.?|inr|₹)?\s*(\d+(?:\.\d+)?)\s*(?:rs\.?|inr|₹|rupees)?$/i);
    const amountNameMatch = lower.match(/^(?:rs\.?|inr|₹)?\s*(\d+(?:\.\d+)?)\s*(?:rs\.?|inr|₹|rupees)?\s+([a-zA-Z\s]+)$/i);
    if (nameAmountMatch || amountNameMatch) {
      const namePart = nameAmountMatch ? nameAmountMatch[1].trim() : amountNameMatch![2].trim();
      const amtPart = nameAmountMatch ? nameAmountMatch[2].trim() : amountNameMatch![1].trim();
      const targetName = cleanExtractedCustomerName(namePart);
      const parsedAmt = parseFloat(amtPart);
      if (targetName && !isNaN(parsedAmt) && parsedAmt > 0) {
        return {
          detectedLanguage: 'english',
          primaryIntent: 'ADD_RECEIVABLE',
          userGoalSummary: `Add ₹${parsedAmt} for ${targetName}`,
          requiresConfirmation: true,
          entities: {
            customerName: targetName,
            amount: parsedAmt,
            transactionType: 'RECEIVABLE',
          },
          references: { isPronounOrReference: false, refersTo: 'none', resolvedCustomerName: targetName },
          missingInformation: [],
          ambiguities: [],
          actions: [{
            action: 'ADD_RECEIVABLE',
            parameters: { customerName: targetName, amount: parsedAmt },
          }],
        };
      }
    }

    // 11. Standalone Amount: "500", "500 rupees", "₹500"
    const standaloneAmt = extractAmount(lower);
    if (standaloneAmt && standaloneAmt > 0 && lower.replace(/[^a-zA-Z]/g, '').length < 8) {
      if (activeCustName) {
        return {
          detectedLanguage: 'english',
          primaryIntent: 'ADD_RECEIVABLE',
          userGoalSummary: `Add ₹${standaloneAmt} for active customer ${activeCustName}`,
          requiresConfirmation: true,
          entities: {
            customerName: activeCustName,
            amount: standaloneAmt,
            transactionType: 'RECEIVABLE',
          },
          references: { isPronounOrReference: true, refersTo: 'active_customer', resolvedCustomerName: activeCustName },
          missingInformation: [],
          ambiguities: [],
          actions: [{
            action: 'ADD_RECEIVABLE',
            parameters: { customerName: activeCustName, amount: standaloneAmt },
          }],
        };
      }
      return {
        detectedLanguage: 'english',
        primaryIntent: 'ADD_RECEIVABLE',
        userGoalSummary: `Add ₹${standaloneAmt}`,
        requiresConfirmation: false,
        entities: { amount: standaloneAmt },
        references: { isPronounOrReference: false, refersTo: 'none' },
        missingInformation: ['customerName'],
        ambiguities: [],
        clarificationQuestion: `Who would you like to add ₹${standaloneAmt} for? Please specify the customer name.`,
        actions: [],
      };
    }

    // 12. Conversational / Mic-check / Greeting fallback
    if (
      /\b(hear\s+me|listening|hello|hi\s+jarvis|hey\s+jarvis|how\s+are\s+you|are\s+you\s+there|can\s+you\s+hear|testing|what\s+can\s+you\s+do|help)\b/i.test(lower)
    ) {
      return {
        detectedLanguage: 'english',
        primaryIntent: 'CONVERSATIONAL',
        userGoalSummary: 'Conversational check or greeting',
        naturalResponseSuggestion:
          'Yes, I can hear you clearly! You can ask me to record transactions, check customer balances, or open any section.',
        requiresConfirmation: false,
        entities: {},
        references: { isPronounOrReference: false, refersTo: 'none' },
        missingInformation: [],
        ambiguities: [],
        actions: [],
      };
    }

    return {
      detectedLanguage: 'english',
      primaryIntent: 'UNKNOWN',
      userGoalSummary: 'Unclear request',
      requiresConfirmation: false,
      entities: {},
      references: { isPronounOrReference: false, refersTo: 'none' },
      missingInformation: [],
      ambiguities: [],
      clarificationQuestion:
        'I did not quite catch a ledger command. You can say or type something like "Ramesh paid me 500" or "Check Suresh balance".',
      actions: [],
    };
  }
}
