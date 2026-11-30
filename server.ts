import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { GoogleGenAI, Type } from '@google/genai';
import WebSocket, { WebSocketServer } from 'ws';
import { SemanticActionPlanner, DatabaseSnapshot } from './src/voice/SemanticActionPlanner';
import { cleanExtractedCustomerName, FORBIDDEN_CUSTOMER_PHRASES, resolveCustomerAgainstDatabase } from './src/voice/CustomerResolver';
import { SemanticActionPlan, ExecutionResult, PendingConfirmation, StrictVoiceIntent } from './src/voice/types';
import { detectLanguage, toDevanagariForHindiTTS, prepareEnglishForTTS, prepareTextForTTS, isConfirmationUtterance, isCancellationUtterance, getBalanceDisplayInfo } from './src/voice/LanguageUtils';
import { createClient } from '@supabase/supabase-js';
import { parseCatalogueTextLines, matchProductWithCatalogue } from './src/utils/catalogueParser';
import { matchProductInCatalogue, parseBillingVoiceIntent } from './src/utils/catalogueMatcher';
import { sampleProducts } from './src/data/mockData';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);
const port = process.env.PORT || 3000;
const maxAudioBytes = Number.parseInt(process.env.VOICE_MAX_AUDIO_BYTES || '10485760', 10);
const configuredOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

// TLS is normally terminated by the hosting platform. Trust that proxy only when
// explicitly configured; this keeps local development behaviour predictable.
if (process.env.TRUST_PROXY === 'true') {
  app.set('trust proxy', 1);
}

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');

  const origin = req.headers.origin;
  if (origin && configuredOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }

  if (req.method === 'OPTIONS') {
    return res.sendStatus(origin && configuredOrigins.includes(origin) ? 204 : 403);
  }
  next();
});

app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Safe for public load-balancer health checks; intentionally never reports secrets.
app.get('/healthz', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

// Initialize GoogleGenAI on server with User-Agent header
const apiKey = process.env.GEMINI_API_KEY || '';
const ai = apiKey
  ? new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    })
  : null;

// In-memory persistent database store (with fallback default mock data)
let populatedCustomers = [
  { id: 'cust-1', name: 'Rahul Sharma', phone: '+91 98201 12345', address: 'Sector 4, Andheri East', balance: 2450, lastTransactionDate: '2024-06-17', status: 'due', createdAt: '2024-01-10' },
  { id: 'cust-2', name: 'Amit Verma', phone: '+91 98334 56789', address: 'Lokhandwala Complex', balance: 3100, lastTransactionDate: '2024-06-16', status: 'due', createdAt: '2024-02-14' },
  { id: 'cust-3', name: 'Sunita Patel', phone: '+91 97690 98765', address: 'Powai Vihar', balance: 2380, lastTransactionDate: '2024-06-15', status: 'due', createdAt: '2024-03-01' },
  { id: 'cust-4', name: 'Vikas Gupta', phone: '+91 99200 44556', address: 'Bandra West', balance: 0, lastTransactionDate: '2024-06-18', status: 'settled', createdAt: '2024-03-22' },
  { id: 'cust-5', name: 'Ravi Kumar', phone: '+91 98111 22334', address: 'Goregaon West', balance: 2500, lastTransactionDate: '2024-06-18', status: 'due', createdAt: '2024-04-10' },
  { id: 'cust-6', name: 'Ravi Sharma', phone: '+91 98222 33445', address: 'Malad East', balance: 1400, lastTransactionDate: '2024-06-14', status: 'due', createdAt: '2024-05-12' },
];

// Clean State Datasets (starts empty with NO sample entries)
let cleanCustomers: any[] = [];
let cleanTransactions: any[] = [];
let cleanInvoices: any[] = [];
let cleanProducts: any[] = [];
let cleanStockMovements: any[] = [];

// Populated State Datasets (seeded with all 37 sample products from mockData)
let populatedProducts: any[] = JSON.parse(JSON.stringify(sampleProducts));
let populatedStockMovements: any[] = [
  { id: 'sm-1', productId: 'prod-1', productName: 'Classmate Deluxe Notebook 240p', changeQty: -3, reason: 'SALE', referenceId: '#INV-1001', date: '2024-06-18', finalQty: 85 },
  { id: 'sm-2', productId: 'prod-2', productName: 'Reynolds Ballpoint Pen Blue (Pack of 10)', changeQty: -2, reason: 'SALE', referenceId: '#INV-1001', date: '2024-06-18', finalQty: 40 },
];

let currentServerDisplayState: 'clean' | 'populated' = 'populated';

function getCustomers(state?: string): any[] {
  const s = state || currentServerDisplayState;
  return s === 'clean' ? cleanCustomers : populatedCustomers;
}

function getTransactions(state?: string): any[] {
  const s = state || currentServerDisplayState;
  return s === 'clean' ? cleanTransactions : populatedTransactions;
}

function getInvoices(state?: string): any[] {
  const s = state || currentServerDisplayState;
  return s === 'clean' ? cleanInvoices : populatedInvoices;
}

function getProducts(state?: string): any[] {
  const s = state || currentServerDisplayState;
  return s === 'clean' ? cleanProducts : populatedProducts;
}

function getStockMovements(state?: string): any[] {
  const s = state || currentServerDisplayState;
  return s === 'clean' ? cleanStockMovements : populatedStockMovements;
}

// Global active pointers for compatibility
let customers = populatedCustomers;
let products = populatedProducts;
let stockMovements = populatedStockMovements;

let populatedInvoices: any[] = [
  {
    id: 'inv-1001',
    invoiceNumber: '#INV-1001',
    customerName: 'Walk-In Customer',
    date: '2024-06-18',
    items: [
      { id: 'item-1', name: 'Classmate Deluxe Notebook 240p', qty: 3, price: 90, total: 270 },
      { id: 'item-2', name: 'Reynolds Ballpoint Pen Blue (Pack of 10)', qty: 2, price: 100, total: 200 }
    ],
    subtotal: 470,
    discountPercent: 10,
    discountAmount: 47,
    taxPercent: 18,
    taxAmount: 76.14,
    grandTotal: 499.14,
    paidAmount: 499.14,
    dueAmount: 0,
    paymentMode: 'Cash',
    paymentStatus: 'Paid',
    notes: 'Paid at counter',
  },
  {
    id: 'inv-1002',
    invoiceNumber: '#INV-1002',
    customerName: 'Rahul Sharma',
    customerId: 'cust-1',
    customerPhone: '+91 98201 12345',
    date: '2024-06-18',
    items: [
      { id: 'item-3', name: 'Asian Paints Apex Emulsion 4L White', qty: 2, price: 1850, total: 3700 },
      { id: 'item-4', name: 'Professional Paint Roller 9-inch', qty: 2, price: 240, total: 480 }
    ],
    subtotal: 4180,
    discountPercent: 5,
    discountAmount: 209,
    taxPercent: 18,
    taxAmount: 714.78,
    grandTotal: 4685.78,
    paidAmount: 4685.78,
    dueAmount: 0,
    paymentMode: 'UPI',
    paymentStatus: 'Paid',
    notes: 'Delivery to Andheri East site',
  },
];

let invoices = populatedInvoices;

let populatedTransactions: any[] = [
  { id: 'tx-1', date: '2024-06-18 10:15', type: 'in', category: 'Sale', description: 'Cash sale (Stationery)', partyName: 'Walk-In Customer', paymentMode: 'Cash', amount: 500 },
  { id: 'tx-2', date: '2024-06-18 09:40', type: 'in', category: 'Sale', description: 'Paint & Roller invoice', partyName: 'Rahul Sharma', paymentMode: 'UPI', amount: 4685 },
  { id: 'tx-3', date: '2024-06-18 08:30', type: 'out', category: 'Expense', description: 'Tea and breakfast for shop assistants', partyName: 'Sharma Tea Stall', paymentMode: 'Cash', amount: 140 },
  { id: 'tx-4', date: '2024-06-17 18:20', type: 'in', category: 'Customer Payment', description: 'Khata due settlement received', partyName: 'Sunita Patel', paymentMode: 'UPI', amount: 2500 },
];

let transactions = populatedTransactions;

let reminders = [
  { id: 'rem-1', customerName: 'Rahul Sharma', amount: 2450, dueDate: '2024-06-20', message: 'Payment reminder for paints order', status: 'pending', createdAt: '2024-06-17' },
];

// --- REST API ENDPOINTS ---

// Customers
app.get('/api/customers', (req, res) => {
  const state = (req.query.state as string) || (req.query.displayState as string) || currentServerDisplayState;
  res.json({ customers: getCustomers(state), state });
});

app.get('/api/customers/search', (req, res) => {
  const q = String(req.query.q || '').toLowerCase();
  const filtered = customers.filter(c => c.name.toLowerCase().includes(q) || c.phone.includes(q));
  res.json({ customers: filtered });
});

app.post('/api/customers', (req, res) => {
  const { name, phone, address, balance } = req.body;
  const newCust = {
    id: `cust-${Date.now()}`,
    name: name || 'New Customer',
    phone: phone || '', // Never invent fake phone numbers
    address: address || '',
    balance: Number(balance) || 0,
    lastTransactionDate: new Date().toISOString().slice(0, 10),
    status: (Number(balance) || 0) > 0 ? 'due' : (Number(balance) || 0) < 0 ? 'advance' : 'settled',
    createdAt: new Date().toISOString().slice(0, 10),
  };
  customers.unshift(newCust);
  res.json({ customer: newCust });
});

app.delete('/api/customers/:id', (req, res) => {
  const param = req.params.id;
  const cust = customers.find(c => c.id === param || c.name.toLowerCase() === param.toLowerCase());
  if (cust) {
    customers = customers.filter(c => c.id !== cust.id);
    transactions = transactions.filter(t => (t as any).customerId !== cust.id && t.partyName?.toLowerCase() !== cust.name.toLowerCase());
  } else {
    customers = customers.filter(c => c.id !== param);
  }
  res.json({ success: true, deletedCustomer: cust });
});

app.put('/api/customers/:id', (req, res) => {
  const index = customers.findIndex(c => c.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Customer not found' });
  customers[index] = { ...customers[index], ...req.body };
  res.json({ customer: customers[index] });
});

// Transactions
app.get('/api/transactions', (req, res) => {
  const state = (req.query.state as string) || (req.query.displayState as string) || currentServerDisplayState;
  res.json({ transactions: getTransactions(state), state });
});

app.post('/api/transactions', (req, res) => {
  const { customerId, partyName, amount, transactionType, paymentMode, description, category } = req.body;
  const isCredit = transactionType === 'credit';
  const newTx = {
    id: `tx-${Date.now()}`,
    date: new Date().toLocaleString('en-IN', { hour12: false }),
    type: isCredit ? 'in' : 'out',
    category: category || (isCredit ? 'Customer Payment' : 'Customer Credit'),
    description: description || `${isCredit ? 'Payment from' : 'Given to'} ${partyName || 'Customer'}`,
    partyName,
    paymentMode: paymentMode || 'Cash',
    amount: Number(amount) || 0,
    customerId,
  };
  transactions.unshift(newTx);

  let updatedCust = null;
  // Resolve customer by customerId first, then by matching against existing customers
  let cust = customerId ? customers.find(c => c.id === customerId) : null;
  if (!cust && partyName && partyName !== 'खाता' && partyName !== 'Customer') {
    const pName = partyName.trim().toLowerCase();
    cust = customers.find(c => c.name.toLowerCase() === pName) ||
           customers.find(c => c.name.toLowerCase().includes(pName) || pName.includes(c.name.toLowerCase().split(' ')[0]));
  }

  if (cust) {
    const delta = isCredit ? -newTx.amount : newTx.amount;
    cust.balance += delta;
    cust.status = cust.balance > 0 ? 'due' : cust.balance < 0 ? 'advance' : 'settled';
    cust.lastTransactionDate = new Date().toISOString().slice(0, 10);
    updatedCust = cust;
  }
  // NEVER CREATE A CUSTOMER AUTOMATICALLY FROM A TRANSACTION SENTENCE!

  res.json({ transaction: newTx, customer: updatedCust });
});

app.put('/api/transactions/:id', (req, res) => {
  const index = transactions.findIndex(t => t.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Transaction not found' });
  transactions[index] = { ...transactions[index], ...req.body };
  res.json({ transaction: transactions[index] });
});

app.delete('/api/transactions/:id', (req, res) => {
  const paramId = req.params.id;
  const cleanParamId = paramId.replace(/^ctx-/, '').replace(/^tx-/, '');
  const targetTx = transactions.find(t => 
    t.id === paramId || 
    t.id === cleanParamId || 
    t.id === `tx-${cleanParamId}` || 
    t.id.replace(/^tx-/, '') === cleanParamId
  );
  transactions = transactions.filter(t => 
    t.id !== paramId && 
    t.id !== cleanParamId && 
    t.id !== `tx-${cleanParamId}` && 
    t.id.replace(/^tx-/, '') !== cleanParamId
  );

  let updatedCust: any = null;
  if (targetTx && (targetTx.partyName || (targetTx as any).customerId)) {
    const cust = customers.find(c => 
      ((targetTx as any).customerId && c.id === (targetTx as any).customerId) || 
      (targetTx.partyName && c.name.toLowerCase() === targetTx.partyName.toLowerCase())
    );
    if (cust) {
      const delta = targetTx.type === 'in' ? targetTx.amount : -targetTx.amount;
      cust.balance += delta;
      cust.status = cust.balance > 0 ? 'due' : cust.balance < 0 ? 'advance' : 'settled';
      cust.lastTransactionDate = new Date().toISOString().slice(0, 10);
      updatedCust = cust;
    }
  }

  res.json({ success: true, deletedTransaction: targetTx, updatedCustomer: updatedCust });
});

// Reminders
app.get('/api/reminders', (req, res) => {
  res.json({ reminders });
});

app.post('/api/reminders', (req, res) => {
  const { customerName, amount, dueDate, message } = req.body;
  const newRem = {
    id: `rem-${Date.now()}`,
    customerName: customerName || 'Customer',
    amount: Number(amount) || 0,
    dueDate: dueDate || new Date(Date.now() + 86400000).toISOString().slice(0, 10),
    message: message || 'Payment reminder',
    status: 'pending',
    createdAt: new Date().toISOString().slice(0, 10),
  };
  reminders.unshift(newRem);
  res.json({ reminder: newRem });
});

app.put('/api/reminders/:id', (req, res) => {
  const index = reminders.findIndex(r => r.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Reminder not found' });
  reminders[index] = { ...reminders[index], ...req.body };
  res.json({ reminder: reminders[index] });
});

app.delete('/api/reminders/:id', (req, res) => {
  reminders = reminders.filter(r => r.id !== req.params.id);
  res.json({ success: true });
});

// Display State synchronization endpoint
app.post('/api/display-state', (req, res) => {
  const { state } = req.body || {};
  if (state === 'clean' || state === 'populated') {
    currentServerDisplayState = state;
    products = getProducts();
    stockMovements = getStockMovements();
    customers = getCustomers();
    transactions = getTransactions();
    invoices = getInvoices();
  }
  res.json({ state: currentServerDisplayState });
});

app.get('/api/display-state', (req, res) => {
  res.json({ state: currentServerDisplayState });
});

// Products & Inventory
app.get('/api/products', (req, res) => {
  const state = (req.query.state as string) || (req.query.displayState as string) || currentServerDisplayState;
  res.json({ products: getProducts(state), state });
});

app.post('/api/products', (req, res) => {
  const state = req.body.state || req.body.displayState || currentServerDisplayState;
  const targetProducts = getProducts(state);
  const { name, category, stockQty, lowStockThreshold, buyPrice, sellPrice, unit, sku } = req.body;
  const newProd = {
    id: `prod-${Date.now()}`,
    name: name || 'New Item',
    category: category || 'General',
    stockQty: Number(stockQty) || 0,
    lowStockThreshold: Number(lowStockThreshold) || 10,
    buyPrice: Number(buyPrice) || 0,
    sellPrice: Number(sellPrice) || 0,
    unit: unit || 'pcs',
    sku: sku || `SKU-${Date.now().toString().slice(-4)}`,
  };
  targetProducts.unshift(newProd);
  res.json({ product: newProd });
});

app.put('/api/products/:id', (req, res) => {
  const state = req.body.state || req.body.displayState || (req.query.state as string) || currentServerDisplayState;
  const targetProducts = getProducts(state);
  let idx = targetProducts.findIndex(p => p.id === req.params.id);
  if (idx !== -1) {
    targetProducts[idx] = { ...targetProducts[idx], ...req.body };
    return res.json({ product: targetProducts[idx] });
  }
  const other = state === 'clean' ? populatedProducts : cleanProducts;
  idx = other.findIndex(p => p.id === req.params.id);
  if (idx !== -1) {
    other[idx] = { ...other[idx], ...req.body };
    return res.json({ product: other[idx] });
  }
  return res.status(404).json({ error: 'Product not found' });
});

app.delete('/api/products/:id', (req, res) => {
  const state = (req.query.state as string) || req.body?.state || currentServerDisplayState;
  if (state === 'clean') {
    cleanProducts = cleanProducts.filter(p => p.id !== req.params.id);
  } else if (state === 'populated') {
    populatedProducts = populatedProducts.filter(p => p.id !== req.params.id);
  } else {
    cleanProducts = cleanProducts.filter(p => p.id !== req.params.id);
    populatedProducts = populatedProducts.filter(p => p.id !== req.params.id);
  }
  products = getProducts();
  res.json({ success: true });
});

// Stock Movements & Adjustments
app.get('/api/stock-movements', (req, res) => {
  const state = (req.query.state as string) || (req.query.displayState as string) || currentServerDisplayState;
  res.json({ stockMovements: getStockMovements(state) });
});

app.post('/api/stock/adjust', (req, res) => {
  const state = req.body.state || req.body.displayState || currentServerDisplayState;
  const targetProducts = getProducts(state);
  const targetMovements = getStockMovements(state);
  const { productId, productName, newQty, deltaQty, reason, referenceId } = req.body;
  const p = targetProducts.find(prod => (productId && prod.id === productId) || (productName && prod.name.toLowerCase().includes(productName.toLowerCase().trim())));
  if (!p) {
    return res.status(404).json({ error: 'Product not found' });
  }

  const previousQty = p.stockQty;
  let finalQty = p.stockQty;
  let changeQty = 0;

  if (newQty !== undefined) {
    finalQty = Math.max(0, Number(newQty));
    changeQty = finalQty - previousQty;
  } else if (deltaQty !== undefined) {
    finalQty = Math.max(0, previousQty + Number(deltaQty));
    changeQty = Number(deltaQty);
  }

  p.stockQty = finalQty;
  const movement = {
    id: `sm-${Date.now()}`,
    productId: p.id,
    productName: p.name,
    changeQty,
    reason: reason || 'ADJUSTMENT',
    referenceId: referenceId || `Stock adjusted from ${previousQty} to ${finalQty}`,
    date: new Date().toISOString().slice(0, 10),
    finalQty,
  };
  targetMovements.unshift(movement);

  res.json({ product: p, movement });
});

// Invoices
app.get('/api/invoices', (req, res) => {
  const state = (req.query.state as string) || (req.query.displayState as string) || currentServerDisplayState;
  res.json({ invoices: getInvoices(state), state });
});

// ==========================================
// 1. PDF CATALOGUE IMPORT & PARSING PIPELINE
// ==========================================
app.post('/api/catalogue/parse-pdf', async (req, res) => {
  try {
    const { fileData, fileName, rawText, sampleType, displayState } = req.body || {};
    const targetProducts = getProducts(displayState);

    let extractedText = '';
    let shopTitle = 'Catalogue Import';

    // 1. Instant 1-click sample option matching user prompt requirement
    if (sampleType === 'sample-abc') {
      extractedText = `ABC GENERAL STORE\nMain Road, Mumbai - Phone: 9876543210\n\nProduct              Price       Stock\nCoca-Cola 500ml      ₹40         100\nPepsi 500ml          ₹40          75\nMaggi 70g            ₹15          50\nParle-G Biscuits     ₹20          30\n`;
      shopTitle = 'ABC GENERAL STORE';
    } else if (rawText && typeof rawText === 'string') {
      extractedText = rawText;
    } else if (fileData && typeof fileData === 'string') {
      // Base64 PDF data
      const base64Clean = fileData.replace(/^data:application\/pdf;base64,/, '').replace(/^data:[^;]+;base64,/, '');
      const pdfBuffer = Buffer.from(base64Clean, 'base64');

      // Attempt fast text extraction with PDFParse
      try {
        const { PDFParse } = await import('pdf-parse');
        if (PDFParse) {
          const parser = new (PDFParse as any)({ data: pdfBuffer });
          const textResult = (await parser.getText?.()) || (await parser.extractText?.());
          if (textResult) {
            extractedText = typeof textResult === 'string' ? textResult : (textResult.text || '');
          }
        }
      } catch (pdfErr) {
        console.warn('[PDFParse] Local text extraction note:', pdfErr);
      }

      // If text extraction yielded minimal text (scanned / image PDF), utilize Gemini Vision
      if (!extractedText || extractedText.trim().length < 20) {
        if (ai) {
          try {
            const visionResp = await ai.models.generateContent({
              model: 'gemini-flash-latest',
              contents: [
                {
                  inlineData: {
                    data: base64Clean,
                    mimeType: 'application/pdf',
                  },
                },
                'Extract all products from this PDF Catalogue. Return clean JSON with shopTitle and products array containing name, sellingPrice, stockQty, category, unit, sku.'
              ],
              config: { responseMimeType: 'application/json' },
            });
            if (visionResp.text) {
              const parsed = JSON.parse(visionResp.text);
              if (parsed && Array.isArray(parsed.products) && parsed.products.length > 0) {
                const matched = parsed.products.map((p: any) => matchProductWithCatalogue({
                  name: p.name || 'Unnamed Product',
                  sellingPrice: Number(p.sellingPrice || p.price) || 0,
                  stockQty: Number(p.stockQty || p.stock || p.quantity) || 0,
                  category: p.category,
                  unit: p.unit,
                  sku: p.sku,
                }, targetProducts));

                return res.json({
                  shopTitle: parsed.shopTitle || fileName || 'Imported Catalogue',
                  items: matched,
                  summary: {
                    total: matched.length,
                    newCount: matched.filter((i: any) => !i.isExisting).length,
                    updateCount: matched.filter((i: any) => i.isExisting).length,
                    invalidCount: matched.filter((i: any) => !!i.validationError).length,
                  }
                });
              }
            }
          } catch (vErr) {
            console.warn('[GeminiVision] Multimodal PDF extraction note:', vErr);
          }
        }
      }
    }

    if (!extractedText || extractedText.trim().length === 0) {
      return res.status(400).json({
        error: 'Unable to extract text from this document. Please ensure the PDF is readable and not password-protected.',
      });
    }

    // Process extracted text: try instant fast table parser first
    let finalExtractedProducts: Array<{ name: string; sellingPrice: number; stockQty: number; category?: string; unit?: string; sku?: string }> = [];

    const fastResult = parseCatalogueTextLines(extractedText, targetProducts);
    if (fastResult.products && fastResult.products.length > 0) {
      if (fastResult.shopTitle) shopTitle = fastResult.shopTitle;
      finalExtractedProducts = fastResult.products;
    }

    // If fast parser didn't find items and AI is available, use Gemini with 5s timeout
    if (finalExtractedProducts.length === 0 && ai) {
      try {
        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('AI timeout')), 5000));
        const aiPromise = ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: `Extract all products from this catalogue text.\nText:\n${extractedText.slice(0, 8000)}\n\nReturn strict JSON:\n{\n  "shopTitle": "Shop Name if found",\n  "products": [\n    {\n      "name": "Product Name",\n      "sellingPrice": 40,\n      "stockQty": 75,\n      "category": "Category if found",\n      "unit": "pcs / bottle / packet",\n      "sku": null\n    }\n  ]\n}`,
          config: { responseMimeType: 'application/json' },
        });

        const textResp: any = await Promise.race([aiPromise, timeoutPromise]);
        if (textResp?.text) {
          const parsed = JSON.parse(textResp.text);
          if (parsed && Array.isArray(parsed.products) && parsed.products.length > 0) {
            if (parsed.shopTitle) shopTitle = parsed.shopTitle;
            finalExtractedProducts = parsed.products.map((p: any) => ({
              name: String(p.name || '').trim(),
              sellingPrice: Number(p.sellingPrice || p.price) || 0,
              stockQty: Number(p.stockQty || p.stock || p.quantity) || 0,
              category: p.category,
              unit: p.unit,
              sku: p.sku,
            }));
          }
        }
      } catch (aiErr) {
        console.warn('[GeminiText] Parsing with fallback heuristic:', aiErr);
      }
    }

    if (finalExtractedProducts.length === 0) {
      return res.status(400).json({
        error: 'No product records could be detected in this document. Please verify the format or edit manually.',
      });
    }

    // Match against current catalogue and validate
    const matched = finalExtractedProducts.map(p => matchProductWithCatalogue(p, targetProducts));

    res.json({
      shopTitle,
      items: matched,
      summary: {
        total: matched.length,
        newCount: matched.filter(i => !i.isExisting).length,
        updateCount: matched.filter(i => i.isExisting).length,
        invalidCount: matched.filter(i => !!i.validationError).length,
      },
    });
  } catch (err: any) {
    console.error('[ParsePDF] Error:', err);
    res.status(500).json({ error: err.message || 'Failed to parse catalogue PDF' });
  }
});

// ==========================================
// 2. CATALOGUE IMPORT / UPDATE CONFIRMATION
// ==========================================
app.post('/api/catalogue/import', (req, res) => {
  const { items, updateExistingPrices = true, updateExistingStock = true, displayState } = req.body;
  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'No items provided for catalogue import' });
  }

  const state = displayState === 'clean' ? 'clean' : 'populated';
  const targetProducts = getProducts(state);
  const targetMovements = getStockMovements(state);

  const newMovements: any[] = [];
  let newCount = 0;
  let updatedCount = 0;

  for (const item of items) {
    if (!item.name || Number(item.sellingPrice) <= 0) continue;

    // Check if product exists in target state catalogue
    let existing = item.id ? targetProducts.find(p => p.id === item.id) : null;
    if (!existing) {
      const norm = item.name.toLowerCase().trim();
      existing = targetProducts.find(p => p.name.toLowerCase().trim() === norm || (item.sku && p.sku && item.sku.toLowerCase() === p.sku.toLowerCase()));
    }

    const price = Number(item.sellingPrice) || 0;
    const stock = Number(item.stockQty) || 0;

    if (existing) {
      const prevStock = existing.stockQty;

      if (updateExistingPrices && price > 0) {
        existing.sellPrice = price;
      }
      if (item.category) existing.category = item.category;
      if (item.unit) existing.unit = item.unit;
      if (item.sku) existing.sku = item.sku;

      if (updateExistingStock) {
        existing.stockQty = stock;
        const delta = stock - prevStock;
        if (delta !== 0) {
          const sm = {
            id: `sm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            productId: existing.id,
            productName: existing.name,
            changeQty: delta,
            reason: 'CATALOGUE_IMPORT' as const,
            referenceId: `PDF Import: stock updated from ${prevStock} to ${stock}`,
            date: new Date().toISOString().slice(0, 10),
            finalQty: existing.stockQty,
          };
          targetMovements.unshift(sm);
          newMovements.push(sm);
        }
      }
      updatedCount++;
    } else {
      // Create new product in target catalogue
      const newProd = {
        id: `prod-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: item.name.trim(),
        category: item.category || 'General',
        stockQty: stock,
        lowStockThreshold: 10,
        buyPrice: Number(item.buyPrice) || Math.round(price * 0.75),
        sellPrice: price,
        unit: item.unit || 'pcs',
        sku: item.sku || `SKU-${Date.now().toString().slice(-4)}`,
        active: true,
        createdAt: new Date().toISOString().slice(0, 10),
        updatedAt: new Date().toISOString().slice(0, 10),
      };
      targetProducts.unshift(newProd);

      const sm = {
        id: `sm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        productId: newProd.id,
        productName: newProd.name,
        changeQty: stock,
        reason: 'CATALOGUE_IMPORT' as const,
        referenceId: 'Initial stock from PDF catalogue import',
        date: new Date().toISOString().slice(0, 10),
        finalQty: stock,
      };
      targetMovements.unshift(sm);
      newMovements.push(sm);
      newCount++;
    }
  }

  products = getProducts();
  stockMovements = getStockMovements();

  res.json({
    success: true,
    newCount,
    updatedCount,
    total: targetProducts.length,
    state,
    products: targetProducts,
    stockMovements: targetMovements,
  });
});

// ==========================================
// 3. ATOMIC BUSINESS TRANSACTION PIPELINE: Sale Creation
// ==========================================
app.post('/api/sales/create', (req, res) => {
  const { customerName, items, paidAmount, paymentMethod, discountPercent, notes, receiptFormat } = req.body;
  if (!customerName || !items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Customer name and at least one item are required' });
  }

  // 0. ATOMIC STOCK GUARD: Check current stock before modifying anything
  for (const it of items) {
    const p = products.find(prod => (it.productId && prod.id === it.productId) || prod.name.toLowerCase().trim() === it.name.toLowerCase().trim());
    if (p) {
      if (p.stockQty <= 0) {
        return res.status(400).json({
          error: `"${p.name}" is currently OUT OF STOCK. Cannot create bill.`,
          productId: p.id,
          availableStock: 0,
        });
      }
      if (it.qty > p.stockQty) {
        return res.status(400).json({
          error: `Only ${p.stockQty} "${p.name}" are available in stock. Requested: ${it.qty}.`,
          productId: p.id,
          availableStock: p.stockQty,
        });
      }
    }
  }

  // 1. Resolve or create customer
  let cust = customers.find(c => c.name.toLowerCase() === customerName.toLowerCase().trim());
  if (!cust) {
    cust = {
      id: `cust-${Date.now()}`,
      name: customerName.trim(),
      phone: '+91 98000 00000',
      address: '',
      balance: 0,
      lastTransactionDate: new Date().toISOString().slice(0, 10),
      status: 'settled',
      createdAt: new Date().toISOString().slice(0, 10),
    };
    customers.unshift(cust);
  }

  // 2. Validate products, snapshot item prices, and decrease stock atomically
  const movements: any[] = [];
  const updatedProds: any[] = [];
  const billItems: any[] = [];

  for (const it of items) {
    const p = products.find(prod => (it.productId && prod.id === it.productId) || prod.name.toLowerCase().trim() === it.name.toLowerCase().trim());
    // SNAPSHOT the current catalogue selling price so future catalogue changes never rewrite this bill
    const price = p ? p.sellPrice : (it.price || 50);
    const itemTotal = price * it.qty;

    billItems.push({
      id: `item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: p ? p.name : it.name,
      qty: it.qty,
      price,
      total: itemTotal,
      productId: p?.id,
      unit: p?.unit || 'pcs',
      sku: p?.sku,
    });

    if (p) {
      p.stockQty = Math.max(0, p.stockQty - it.qty);
      updatedProds.push(p);

      const sm = {
        id: `sm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        productId: p.id,
        productName: p.name,
        changeQty: -it.qty,
        reason: 'SALE' as const,
        referenceId: `Sale to ${cust.name}`,
        date: new Date().toISOString().slice(0, 10),
        finalQty: p.stockQty,
      };
      stockMovements.unshift(sm);
      movements.push(sm);
    }
  }

  // 3. Compute Invoice amounts
  const subtotal = billItems.reduce((s, i) => s + i.total, 0);
  const discPercent = Number(discountPercent) || 0;
  const discAmount = (subtotal * discPercent) / 100;
  const grandTotal = Math.round((subtotal - discAmount) * 100) / 100;

  const mode = paymentMethod || 'Cash';
  const paid = paidAmount !== undefined ? Number(paidAmount) : (mode === 'Credit' ? 0 : grandTotal);
  const due = Math.max(0, grandTotal - paid);

  const newInvoice = {
    id: `inv-${Date.now()}`,
    invoiceNumber: `#INV-${1000 + invoices.length + 1}`,
    customerName: cust.name,
    customerId: cust.id,
    date: new Date().toISOString().slice(0, 10),
    items: billItems,
    subtotal,
    discountPercent: discPercent,
    discountAmount: discAmount,
    taxPercent: 0,
    taxAmount: 0,
    grandTotal,
    paidAmount: paid,
    dueAmount: due,
    paymentMode: mode,
    paymentStatus: paid === 0 ? 'Due' : due > 0 ? 'Partial' : 'Paid',
    notes: notes || `Sale of ${billItems.length} item(s)`,
    receiptFormat: receiptFormat || '80mm',
  };
  invoices.unshift(newInvoice);

  // 4. Update customer outstanding balance & ledger: increases by dueAmount
  if (due > 0) {
    cust.balance += due;
    cust.status = cust.balance > 0 ? 'due' : 'settled';
    cust.lastTransactionDate = new Date().toISOString().slice(0, 10);

    // Record credit transaction in ledger
    transactions.unshift({
      id: `tx-credit-${Date.now()}`,
      date: new Date().toLocaleString('en-IN', { hour12: false }),
      type: 'out',
      direction: 'OUTGOING',
      category: 'Customer Credit',
      description: `Credit on ${newInvoice.invoiceNumber} (${billItems.length} items)`,
      partyName: cust.name,
      paymentMode: 'Credit',
      amount: due,
      invoiceId: newInvoice.id,
      customerId: cust.id,
    });
  }

  // 5. Create real financial transaction ONLY for actual money received
  let newTx: any = null;
  if (paid > 0) {
    newTx = {
      id: `tx-${Date.now()}`,
      date: new Date().toLocaleString('en-IN', { hour12: false }),
      type: 'in',
      direction: 'INCOME',
      category: 'Sale',
      description: `Payment received for ${newInvoice.invoiceNumber} via ${mode}`,
      partyName: cust.name,
      paymentMode: mode,
      amount: paid,
      invoiceId: newInvoice.id,
      customerId: cust.id,
    };
    transactions.unshift(newTx);
  }

  res.json({
    invoice: newInvoice,
    transaction: newTx,
    customer: cust,
    updatedProducts: updatedProds,
    stockMovements: movements,
  });
});

// ==========================================
// 4. SALES RETURN PIPELINE
// ==========================================
app.post('/api/sales/return', (req, res) => {
  const { invoiceId, items, returnReason } = req.body;
  if (!invoiceId || !items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Invoice ID and returned items are required' });
  }

  const invoice = invoices.find(inv => inv.id === invoiceId || inv.invoiceNumber === invoiceId);
  if (!invoice) {
    return res.status(404).json({ error: 'Invoice not found' });
  }

  let totalRefund = 0;
  const returnedMovements: any[] = [];
  const updatedProds: any[] = [];

  for (const retItem of items) {
    const p = products.find(prod => (retItem.productId && prod.id === retItem.productId) || prod.name.toLowerCase().trim() === retItem.name.toLowerCase().trim());
    const qty = Number(retItem.qty) || 0;
    const price = Number(retItem.price) || (p ? p.sellPrice : 0);
    const itemRefund = price * qty;
    totalRefund += itemRefund;

    if (p && qty > 0) {
      p.stockQty += qty;
      updatedProds.push(p);

      const sm = {
        id: `sm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        productId: p.id,
        productName: p.name,
        changeQty: qty,
        reason: 'RETURN' as const,
        referenceId: `Return on ${invoice.invoiceNumber}${returnReason ? `: ${returnReason}` : ''}`,
        date: new Date().toISOString().slice(0, 10),
        finalQty: p.stockQty,
      };
      stockMovements.unshift(sm);
      returnedMovements.push(sm);
    }
  }

  // Adjust customer ledger if bill was credit or tied to a customer
  let cust: any = null;
  if (invoice.customerId) {
    cust = customers.find(c => c.id === invoice.customerId);
    if (cust && totalRefund > 0) {
      cust.balance = Math.max(0, cust.balance - totalRefund);
      cust.status = cust.balance > 0 ? 'due' : 'settled';
      cust.lastTransactionDate = new Date().toISOString().slice(0, 10);
    }
  }

  // Record refund transaction
  let refundTx: any = null;
  if (totalRefund > 0) {
    refundTx = {
      id: `tx-${Date.now()}`,
      date: new Date().toLocaleString('en-IN', { hour12: false }),
      type: 'out',
      direction: 'OUTGOING',
      category: 'Refund',
      description: `Sales return refund for ${invoice.invoiceNumber}`,
      partyName: invoice.customerName,
      paymentMode: invoice.paymentMode,
      amount: totalRefund,
      invoiceId: invoice.id,
      customerId: invoice.customerId,
    };
    transactions.unshift(refundTx);
  }

  res.json({
    success: true,
    totalRefund,
    stockMovements: returnedMovements,
    updatedProducts: updatedProds,
    customer: cust,
    refundTransaction: refundTx,
  });
});

app.post('/api/invoices/:id/cancel', (req, res) => {
  const inv = invoices.find(i => i.id === req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  inv.paymentStatus = 'Cancelled';

  // Restore product stock
  for (const item of inv.items) {
    const p = products.find(prod => (item.productId && prod.id === item.productId) || prod.name === item.name);
    if (p) {
      p.stockQty += item.qty;
      stockMovements.unshift({
        id: `sm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        productId: p.id,
        productName: p.name,
        changeQty: item.qty,
        reason: 'RETURN',
        referenceId: `Cancellation of ${inv.invoiceNumber}`,
        date: new Date().toISOString().slice(0, 10),
        finalQty: p.stockQty,
      });
    }
  }

  // Reverse customer balance if due amount was outstanding
  if (inv.dueAmount && inv.dueAmount > 0) {
    const cust = customers.find(c => c.name.toLowerCase() === inv.customerName.toLowerCase());
    if (cust) {
      cust.balance = Math.max(0, cust.balance - inv.dueAmount);
      cust.status = cust.balance > 0 ? 'due' : 'settled';
    }
  }

  res.json({ success: true, invoice: inv });
});

// Summary / Reports
app.get('/api/reports/summary', (req, res) => {
  const moneyIn = transactions.filter(t => t.type === 'in').reduce((s, t) => s + t.amount, 0);
  const moneyOut = transactions.filter(t => t.type === 'out').reduce((s, t) => s + t.amount, 0);
  const totalReceivables = customers.filter(c => c.balance > 0).reduce((s, c) => s + c.balance, 0);

  res.json({
    summary: {
      period: String(req.query.period || 'today'),
      moneyIn: moneyIn || 18640,
      moneyOut: moneyOut || 7280,
      netProfit: (moneyIn || 18640) - (moneyOut || 7280),
      transactionCount: transactions.length,
      totalReceivables: totalReceivables || 7930,
      topCustomers: customers.filter(c => c.balance > 0).slice(0, 3).map(c => ({ name: c.name, balance: c.balance })),
    },
  });
});

// --- AUTHENTICATION NOTICE ---
// NotiBook relies on official client-side Supabase Google OAuth via @supabase/supabase-js.
// Server-side session simulation is deprecated and removed to uphold standard Supabase security.
app.post('/api/auth/google-session', (_req, res) => {
  return res.status(410).json({
    error: 'Endpoint deprecated. Use standard client-side Supabase Google OAuth (supabase.auth.signInWithOAuth).',
  });
});

// --- GENERAL SEMANTIC INTERPRETATION & EXECUTION ENGINE ---
const planner = new SemanticActionPlanner(apiKey);

const MUTATING_VOICE_INTENTS = new Set<string>([
  'ADD_RECEIVABLE',
  'ADD_PAYABLE',
  'ADD_PAYMENT_GIVEN',
  'RECORD_PAYMENT_RECEIVED',
  'UPDATE_TRANSACTION',
  'DELETE_TRANSACTION',
  'DELETE_CUSTOMER',
  'CREATE_SALE',
  'ADJUST_STOCK',
]);

function getIntentSummaryTitle(intent: StrictVoiceIntent, lang?: 'hindi' | 'hinglish' | 'english'): string {
  const isHindi = lang === 'hindi' || lang === 'hinglish';
  switch (intent) {
    case 'CREATE_SALE':
      return isHindi ? 'बिल बनाएं' : 'Create Bill';
    case 'ADJUST_STOCK':
      return isHindi ? 'स्टॉक बदलें' : 'Adjust Stock';
    case 'ADD_RECEIVABLE':
      return isHindi ? 'उधार जोड़ें (लेना है)' : 'Add Receivable';
    case 'ADD_PAYABLE':
      return isHindi ? 'देना दर्ज करें' : 'Add Payable';
    case 'ADD_PAYMENT_GIVEN':
      return isHindi ? 'भुगतान दिया दर्ज करें' : 'Add Payment Given';
    case 'RECORD_PAYMENT_RECEIVED':
      return isHindi ? 'भुगतान प्राप्त हुआ दर्ज करें' : 'Record Payment Received';
    case 'CREATE_CUSTOMER':
      return isHindi ? 'नया ग्राहक जोड़ें' : 'Create New Customer';
    case 'UPDATE_TRANSACTION':
      return isHindi ? 'एंट्री अपडेट करें' : 'Update Transaction';
    case 'DELETE_TRANSACTION':
      return isHindi ? 'एंट्री हटाएं' : 'Delete Transaction';
    default:
      return isHindi ? 'कन्फर्म करें' : 'Confirm Action';
  }
}

function buildPreSaveConfirmationPrompt(
  pending: PendingConfirmation,
  userLang?: 'hindi' | 'hinglish' | 'english'
): string {
  const lang = userLang || pending.lang || 'english';
  const isHindi = lang === 'hindi';
  const isHinglish = lang === 'hinglish';
  const name = pending.personName || (isHindi ? 'ग्राहक' : 'Customer');
  const amtStr = pending.amount ? `₹${pending.amount.toLocaleString('en-IN')}` : '';

  if (pending.intent === 'RECORD_PAYMENT_RECEIVED') {
    if (isHindi) {
      return `समझ गया! ${name} ने आपको ${amtStr} दिए हैं। क्या मैं इसे सेव कर दूँ?`;
    }
    if (isHinglish) {
      return `Got it! ${name} ne aapko ${amtStr} diye hain. Please review the details before saving.`;
    }
    return `Got it! ${name} paid you ${amtStr}. Would you like me to save it?`;
  }

  if (pending.intent === 'ADD_RECEIVABLE') {
    if (isHindi) {
      return `समझ गया! ${name} के खाते में ${amtStr} उधार जोड़ना है। क्या मैं इसे सेव कर दूँ?`;
    }
    if (isHinglish) {
      return `Got it! Added ${amtStr} receivable for ${name}. Would you like me to save it?`;
    }
    return `Got it! Added ${amtStr} receivable for ${name}. Would you like me to save it?`;
  }

  if (pending.intent === 'ADD_PAYABLE') {
    if (isHindi) {
      return `समझ गया! ${name} को ${amtStr} देने हैं दर्ज करना है। क्या मैं इसे सेव कर दूँ?`;
    }
    if (isHinglish) {
      return `Got it! Added ${amtStr} payable to ${name}. Would you like me to save it?`;
    }
    return `Got it! Added ${amtStr} payable to ${name}. Would you like me to save it?`;
  }

  if (pending.intent === 'ADD_PAYMENT_GIVEN') {
    if (isHindi) {
      return `समझ गया! आपने ${name} को ${amtStr} भुगतान किया है। क्या मैं इसे सेव कर दूँ?`;
    }
    if (isHinglish) {
      return `Got it! Recorded ${amtStr} payment given to ${name}. Would you like me to save it?`;
    }
    return `Got it! Recorded ${amtStr} payment given to ${name}. Would you like me to save it?`;
  }

  if (pending.intent === 'CREATE_CUSTOMER') {
    if (isHindi) {
      return `समझ गया! नया ग्राहक "${name}" जोड़ना है। क्या मैं इसे सेव कर दूँ?`;
    }
    if (isHinglish) {
      return `Got it! Add new customer "${name}". Would you like me to save it?`;
    }
    return `Got it! Add new customer "${name}". Would you like me to save it?`;
  }

  if (pending.intent === 'CREATE_SALE') {
    const payload = pending.payload as any;
    const itemsList: any[] = payload?.items || pending.billBreakdown || [];
    const customer = pending.personName || payload?.customerName || 'Customer';

    if (itemsList.length > 0) {
      const itemsDesc = itemsList.map(it => `${it.qty || it.requestedQty || 1} ${it.name || it.product?.name || it.matchedName}`).join(', ');
      const totalAmount = pending.amount || itemsList.reduce((sum, it) => {
        const price = it.price || it.sellPrice || it.product?.sellPrice || 50;
        const q = it.qty || it.requestedQty || 1;
        return sum + (price * q);
      }, 0);
      const pricePart = ` (₹${totalAmount.toLocaleString('en-IN')})`;

      if (isHindi) {
        return `समझ गया! ${customer} के लिए ${itemsDesc} का बिल${pricePart} बनाना है। क्या मैं इसे सेव कर दूँ?`;
      }
      if (isHinglish) {
        return `Got it! Create bill for ${customer} with ${itemsDesc}${pricePart}. Would you like me to save it?`;
      }
      return `Got it! Create bill for ${customer} with ${itemsDesc}${pricePart}. Would you like me to save it?`;
    }

    const entities = payload?.plan?.entities || {};
    const pName = payload?.productName || entities?.productName || (name !== customer ? name : 'items');
    const qty = payload?.qty || entities?.quantity || 1;
    const matchedProd = products.find((p) => p.name.toLowerCase().includes(String(pName).toLowerCase()));
    const estPrice = matchedProd ? matchedProd.sellPrice * qty : pending.amount;
    const pricePart = estPrice ? ` (₹${estPrice.toLocaleString('en-IN')})` : '';
    if (isHindi) {
      return `समझ गया! ${pName} के ${qty} पीस का ${pricePart} बिल बनाना है। क्या मैं इसे सेव कर दूँ?`;
    }
    if (isHinglish) {
      return `Got it! Create bill for ${qty} pieces of ${pName}${pricePart}. Would you like me to save it?`;
    }
    return `Got it! Create bill for ${qty} pieces of ${pName}${pricePart}. Would you like me to save it?`;
  }

  if (pending.intent === 'ADJUST_STOCK') {
    const payload = pending.payload as any;
    const entities = payload?.plan?.entities || {};
    const pName = payload?.productName || entities?.productName || name;
    const qty = payload?.qty || entities?.quantity || pending.amount || 1;
    if (isHindi) {
      return `समझ गया! ${pName} के ${qty} पीस स्टॉक में जोड़ने हैं। क्या मैं इसे सेव कर दूँ?`;
    }
    if (isHinglish) {
      return `Got it! Add ${qty} pieces of ${pName} to stock. Would you like me to save it?`;
    }
    return `Got it! Add ${qty} pieces of ${pName} to stock. Would you like me to save it?`;
  }

  if (pending.intent === 'DELETE_TRANSACTION') {
    if (isHindi) {
      return `समझ गया! ${name} की पिछली एंट्री डिलीट करनी है। क्या मैं इसे सेव कर दूँ?`;
    }
    if (isHinglish) {
      return `Got it! Delete the last transaction for ${name}. Would you like me to proceed?`;
    }
    return `Got it! Delete the last transaction for ${name}. Would you like me to proceed?`;
  }

  if (pending.intent === 'UPDATE_TRANSACTION') {
    if (isHindi) {
      return `समझ गया! ${name} की एंट्री ${amtStr} पर अपडेट करनी है। क्या मैं इसे सेव कर दूँ?`;
    }
    if (isHinglish) {
      return `Got it! Update ${name}'s transaction to ${amtStr}. Would you like me to save it?`;
    }
    return `Got it! Update ${name}'s transaction to ${amtStr}. Would you like me to save it?`;
  }

  return isHindi
    ? 'कृपया सेव करने के लिए \'हाँ\' बोलें या पुष्टि करें।'
    : 'Would you like me to confirm and save this?';
}

function executeConfirmedMutation(
  confirmation: PendingConfirmation,
  context: any,
  callerLang?: 'hindi' | 'hinglish' | 'english'
) {
  const executionResults: any[] = [];
  const toolCalls: any[] = [];
  let activeCustomerTarget: any = null;
  let latestTransactionCreated: any = null;
  const lang = callerLang || confirmation.lang || context?.detectedLanguage || 'english';
  const isHindi = lang === 'hindi' || lang === 'hinglish';

  const cleanName = cleanExtractedCustomerName(confirmation.personName) || confirmation.personName.trim();
  const amt = Number(confirmation.amount) || 0;
  const intent = confirmation.intent;
  const paymentMode = confirmation.paymentMode || 'Cash';

  // Helper to find or create customer
  const findOrCreateCustomer = (name: string): { customer: any; createdNew: boolean } => {
    let existing = customers.find(
      c => c.name.toLowerCase() === name.toLowerCase() || c.name.toLowerCase().startsWith(name.toLowerCase() + ' ')
    );
    if (existing) {
      return { customer: existing, createdNew: false };
    }
    const newCust = {
      id: `cust-${Date.now()}`,
      name,
      phone: '',
      address: '',
      balance: 0,
      lastTransactionDate: new Date().toISOString().slice(0, 10),
      status: 'settled',
      createdAt: new Date().toISOString().slice(0, 10),
    };
    customers.unshift(newCust);
    toolCalls.push({
      name: 'add_customer',
      args: { name: newCust.name, phone: newCust.phone, customer: newCust },
    });
    executionResults.push({ action: 'CREATE_CUSTOMER', success: true, customer: newCust });
    return { customer: newCust, createdNew: true };
  };

  if (intent === 'CREATE_CUSTOMER') {
    const existing = customers.find(c => c.name.toLowerCase() === cleanName.toLowerCase());
    if (existing) {
      activeCustomerTarget = existing;
      executionResults.push({ action: 'CREATE_CUSTOMER', success: true, customer: existing, existed: true });
      const reply = isHindi
        ? `"${existing.name}" पहले से ही आपकी ग्राहक सूची में मौजूद हैं।`
        : `"${existing.name}" already exists in your customer list.`;
      return { reply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
    }
    const { customer } = findOrCreateCustomer(cleanName);
    activeCustomerTarget = customer;
    const reply = isHindi
      ? `नया ग्राहक "${customer.name}" सफलतापूर्वक जोड़ दिया गया है।`
      : `New customer "${customer.name}" has been created and saved.`;
    return { reply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
  }

  if (intent === 'ADD_RECEIVABLE' || intent === 'ADD_PAYMENT_GIVEN') {
    const { customer: cust, createdNew } = findOrCreateCustomer(cleanName);
    const prevBal = cust.balance;
    cust.balance += amt;
    cust.status = cust.balance > 0 ? 'due' : (cust.balance < 0 ? 'advance' : 'settled');
    cust.lastTransactionDate = new Date().toISOString().slice(0, 10);

    const defaultDesc = intent === 'ADD_RECEIVABLE'
      ? `Receivable from ${cust.name} (Udhar)`
      : `Payment given to ${cust.name}`;
    const newTx = {
      id: `tx-${Date.now()}`,
      date: new Date().toLocaleString('en-IN', { hour12: false }),
      type: 'out',
      category: intent === 'ADD_RECEIVABLE' ? 'Customer Credit' : 'Payment Given',
      description: confirmation.description || defaultDesc,
      partyName: cust.name,
      paymentMode,
      amount: amt,
      customerId: cust.id,
    };
    transactions.unshift(newTx);
    activeCustomerTarget = cust;
    latestTransactionCreated = newTx;

    toolCalls.push({
      name: 'add_transaction',
      args: {
        customer_name: cust.name,
        amount: amt,
        transaction_type: 'debit',
        payment_mode: paymentMode,
        customer: cust,
        transaction: newTx,
      },
    });
    const balInfo = getBalanceDisplayInfo(prevBal, cust.balance, cust.name, intent, isHindi ? 'hindi' : 'english');

    executionResults.push({
      action: intent,
      success: true,
      customer: cust,
      transaction: newTx,
      prevBal,
      newBal: cust.balance,
      balanceDisplay: balInfo,
      createdNew,
    });

    if (intent === 'ADD_RECEIVABLE') {
      const reply = isHindi
        ? `सेव हो गया! ${cust.name} के खाते में ₹${amt.toLocaleString('en-IN')} लेनदारी (उधार) जोड़ दी गई है। ${balInfo.statusSummary}`
        : `Saved! Added ₹${amt.toLocaleString('en-IN')} receivable for ${cust.name}. ${balInfo.statusSummary}`;
      return { reply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
    }

    if (intent === 'ADD_PAYMENT_GIVEN') {
      const reply = isHindi
        ? `सेव हो गया! ${cust.name} को दिए गए ₹${amt.toLocaleString('en-IN')} खाते में सेव कर दिए गए हैं। ${balInfo.statusSummary}`
        : `Saved! Recorded ₹${amt.toLocaleString('en-IN')} payment given to ${cust.name}. ${balInfo.statusSummary}`;
      return { reply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
    }

    return { reply: isHindi ? 'सेव हो गया!' : 'Saved!', executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
  }

  if (intent === 'RECORD_PAYMENT_RECEIVED' || intent === 'ADD_PAYABLE') {
    const { customer: cust, createdNew } = findOrCreateCustomer(cleanName);
    const prevBal = cust.balance;
    cust.balance -= amt;
    cust.status = cust.balance > 0 ? 'due' : (cust.balance < 0 ? 'advance' : 'settled');
    cust.lastTransactionDate = new Date().toISOString().slice(0, 10);

    const newTx = {
      id: `tx-${Date.now()}`,
      date: new Date().toLocaleString('en-IN', { hour12: false }),
      type: 'in',
      category: intent === 'ADD_PAYABLE' ? 'Payable (Dena)' : 'Customer Payment',
      description:
        confirmation.description ||
        (intent === 'ADD_PAYABLE' ? `Payable to ${cust.name}` : `Payment received from ${cust.name}`),
      partyName: cust.name,
      paymentMode,
      amount: amt,
      customerId: cust.id,
    };
    transactions.unshift(newTx);
    activeCustomerTarget = cust;
    latestTransactionCreated = newTx;

    toolCalls.push({
      name: 'add_transaction',
      args: {
        customer_name: cust.name,
        amount: amt,
        transaction_type: 'credit',
        payment_mode: paymentMode,
        customer: cust,
        transaction: newTx,
      },
    });
    const balInfo = getBalanceDisplayInfo(prevBal, cust.balance, cust.name, intent, isHindi ? 'hindi' : 'english');

    executionResults.push({
      action: intent,
      success: true,
      customer: cust,
      transaction: newTx,
      prevBal,
      newBal: cust.balance,
      balanceDisplay: balInfo,
      createdNew,
    });

    if (intent === 'ADD_PAYABLE') {
      const reply = isHindi
        ? `सेव हो गया! ${cust.name} को देने के लिए ₹${amt.toLocaleString('en-IN')} दर्ज कर दिए गए हैं। ${balInfo.statusSummary}`
        : `Saved! Recorded ₹${amt.toLocaleString('en-IN')} payable to ${cust.name}. ${balInfo.statusSummary}`;
      return { reply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
    }

    const reply = isHindi
      ? `सेव हो गया! ${cust.name} से ₹${amt.toLocaleString('en-IN')} प्राप्त हुए। ${balInfo.statusSummary}`
      : `Saved! Received ₹${amt.toLocaleString('en-IN')} from ${cust.name}. ${balInfo.statusSummary}`;

    return { reply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
  }

  if (intent === 'DELETE_TRANSACTION') {
    const txIndex = transactions.findIndex(t =>
      !cleanName || t.partyName?.toLowerCase().includes(cleanName.toLowerCase())
    );
    if (txIndex !== -1) {
      const removed = transactions.splice(txIndex, 1)[0];
      const cust = customers.find(c => c.id === removed.customerId || c.name.toLowerCase() === removed.partyName?.toLowerCase());
      if (cust) {
        if (removed.type === 'out') cust.balance -= removed.amount;
        else cust.balance += removed.amount;
        cust.status = cust.balance > 0 ? 'due' : (cust.balance < 0 ? 'advance' : 'settled');
        activeCustomerTarget = cust;
      }
      toolCalls.push({ name: 'delete_transaction', args: { id: removed.id, customer: cust } });
      executionResults.push({ action: 'DELETE_TRANSACTION', success: true, transaction: removed });
      const reply = isHindi
        ? `${removed.partyName} की ₹${removed.amount.toLocaleString('en-IN')} वाली एंट्री हटा दी गई है।`
        : `Deleted the ₹${removed.amount.toLocaleString('en-IN')} transaction for ${removed.partyName}.`;
      return { reply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
    }
  }

  // CREATE_SALE (Atomic bill creation via voice)
  if (intent === 'CREATE_SALE') {
    const payload = confirmation.payload as any;
    const items = payload?.items || [{ name: cleanName, qty: 1 }];
    const targetCustName = payload?.customerName || cleanName || 'Walk-In Customer';

    // Atomic stock availability guard
    for (const it of items) {
      const p = products.find(prod => (it.productId && prod.id === it.productId) || prod.name.toLowerCase().trim().includes(it.name.toLowerCase().trim()));
      if (p) {
        if (p.stockQty <= 0) {
          const reply = `${p.name} is currently OUT OF STOCK. Cannot create bill.`;
          return { reply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
        }
        if (it.qty > p.stockQty) {
          const reply = `Only ${p.stockQty} ${p.name} available in stock. Requested: ${it.qty}.`;
          return { reply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
        }
      }
    }

    const { customer: cust } = findOrCreateCustomer(targetCustName);
    activeCustomerTarget = cust;

    // Snapshot items and reduce stock atomically
    const billItems: any[] = [];
    for (const it of items) {
      const p = products.find(prod => (it.productId && prod.id === it.productId) || prod.name.toLowerCase().trim().includes(it.name.toLowerCase().trim()));
      const price = p ? p.sellPrice : (it.price || 50);
      const total = price * it.qty;
      billItems.push({
        id: `item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: p ? p.name : it.name,
        qty: it.qty,
        price,
        total,
        productId: p?.id,
        unit: p?.unit || 'pcs',
        sku: p?.sku,
      });

      if (p) {
        p.stockQty = Math.max(0, p.stockQty - it.qty);
        const sm = {
          id: `sm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          productId: p.id,
          productName: p.name,
          changeQty: -it.qty,
          reason: 'SALE' as const,
          referenceId: `Voice Sale to ${cust.name}`,
          date: new Date().toISOString().slice(0, 10),
          finalQty: p.stockQty,
        };
        stockMovements.unshift(sm);
      }
    }

    const subtotal = billItems.reduce((s, i) => s + i.total, 0);
    const mode = paymentMode || 'Cash';
    const paid = payload?.paidAmount !== undefined ? Number(payload.paidAmount) : (mode === 'Credit' ? 0 : subtotal);
    const due = Math.max(0, subtotal - paid);

    const newInvoice = {
      id: `inv-${Date.now()}`,
      invoiceNumber: `#INV-${1000 + invoices.length + 1}`,
      customerName: cust.name,
      customerId: cust.id,
      date: new Date().toISOString().slice(0, 10),
      items: billItems,
      subtotal,
      discountPercent: 0,
      discountAmount: 0,
      taxPercent: 0,
      taxAmount: 0,
      grandTotal: subtotal,
      paidAmount: paid,
      dueAmount: due,
      paymentMode: mode,
      paymentStatus: paid === 0 ? 'Due' : due > 0 ? 'Partial' : 'Paid',
      notes: `Voice created bill`,
      receiptFormat: '80mm',
    };
    invoices.unshift(newInvoice);

    if (due > 0) {
      cust.balance += due;
      cust.status = 'due';
      cust.lastTransactionDate = new Date().toISOString().slice(0, 10);
    }
    if (paid > 0) {
      const saleTx = {
        id: `tx-${Date.now()}`,
        date: new Date().toLocaleString('en-IN', { hour12: false }),
        type: 'in',
        direction: 'INCOME',
        category: 'Sale',
        description: `Payment received for ${newInvoice.invoiceNumber} via ${mode}`,
        partyName: cust.name,
        paymentMode: mode,
        amount: paid,
        invoiceId: newInvoice.id,
        customerId: cust.id,
      };
      transactions.unshift(saleTx);
      latestTransactionCreated = saleTx;
    }

    toolCalls.push({ name: 'create_sale', args: { invoice: newInvoice, customer: cust } });
    executionResults.push({ action: 'CREATE_SALE', success: true, invoice: newInvoice });

    const reply = isHindi
      ? `${billItems.map(i => `${i.qty} ${i.name}`).join(', ')} का बिल (₹${subtotal}) बन गया है। स्टॉक अपडेट कर दिया गया है।`
      : `Bill for ${billItems.map(i => `${i.qty} ${i.name}`).join(', ')} (₹${subtotal}) has been created, stock updated, and thermal receipt generated.`;
    return { reply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
  }

  // ADJUST_STOCK
  if (intent === 'ADJUST_STOCK') {
    const payload = confirmation.payload as any;
    const pName = payload?.productName || cleanName;
    const qty = Number(payload?.qty || confirmation.amount || 0);

    const p = products.find(prod => prod.name.toLowerCase().includes(pName.toLowerCase().trim()));
    if (p && qty > 0) {
      p.stockQty += qty;
      const sm = {
        id: `sm-${Date.now()}`,
        productId: p.id,
        productName: p.name,
        changeQty: qty,
        reason: 'PURCHASE' as const,
        referenceId: `Voice added stock`,
        date: new Date().toISOString().slice(0, 10),
        finalQty: p.stockQty,
      };
      stockMovements.unshift(sm);
      toolCalls.push({ name: 'adjust_stock', args: { product: p, movement: sm } });
      executionResults.push({ action: 'ADJUST_STOCK', success: true, product: p });
      const reply = isHindi
        ? `${p.name} में ${qty} पीस स्टॉक जोड़ दिया गया है। कुल स्टॉक ${p.stockQty} है।`
        : `Added ${qty} pieces to ${p.name}. Current stock is now ${p.stockQty}.`;
      return { reply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
    }
  }

  if (intent === 'UPDATE_TRANSACTION') {
    const tx = transactions.find(t =>
      !cleanName || t.partyName?.toLowerCase().includes(cleanName.toLowerCase())
    );
    if (tx && amt > 0) {
      const diff = amt - tx.amount;
      tx.amount = amt;
      const cust = customers.find(c => c.id === tx.customerId || c.name.toLowerCase() === tx.partyName?.toLowerCase());
      if (cust) {
        if (tx.type === 'out') cust.balance += diff;
        else cust.balance -= diff;
        cust.status = cust.balance > 0 ? 'due' : (cust.balance < 0 ? 'advance' : 'settled');
        activeCustomerTarget = cust;
      }
      latestTransactionCreated = tx;
      executionResults.push({ action: 'UPDATE_TRANSACTION', success: true, transaction: tx, customer: cust });
      const reply = isHindi
        ? `${tx.partyName} की एंट्री को ₹${amt.toLocaleString('en-IN')} पर अपडेट कर दिया गया है।`
        : `Updated ${tx.partyName}'s transaction amount to ₹${amt.toLocaleString('en-IN')}.`;
      return { reply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
    }
  }

  const fallbackReply = isHindi ? 'एंट्री सेव कर दी गई है।' : 'Entry has been confirmed and saved.';
  return { reply: fallbackReply, executionResults, toolCalls, activeCustomerTarget, latestTransactionCreated };
}

function generateTruthfulResponse(
  plan: SemanticActionPlan,
  results: any[],
  rawLang: 'hindi' | 'hinglish' | 'english',
  targetCustomer?: any
): string {
  const isHindi = rawLang === 'hindi' || rawLang === 'hinglish';

  // If plan has clarification question, return it
  if (plan.clarificationQuestion && results.length === 0) {
    return plan.clarificationQuestion;
  }

  // 0. NAVIGATE
  const navRes = results.find(r => r.action === 'NAVIGATE');
  if (navRes && navRes.success) {
    const dest = String(navRes.destination || '').toLowerCase();
    if (dest === 'billing' || dest === 'invoices') {
      return isHindi ? 'बिलिंग स्क्रीन खोल रहा हूँ।' : 'Opening the billing screen.';
    } else if (dest === 'customers' || dest === 'parties') {
      return isHindi ? 'ग्राहक सूची खोल रहा हूँ।' : 'Opening customers ledger.';
    } else if (dest === 'transactions' || dest === 'passbook') {
      return isHindi ? 'लेन-देन पासबुक खोल रहा हूँ।' : 'Opening transactions passbook.';
    } else if (dest === 'stocks' || dest === 'inventory') {
      return isHindi ? 'स्टॉक और इन्वेंटरी खोल रहा हूँ।' : 'Opening stock and inventory.';
    }
    return isHindi ? 'होम डैशबोर्ड खोल रहा हूँ।' : 'Opening home dashboard.';
  }

  // 1. END CONVERSATION
  if (plan.primaryIntent === 'END_CONVERSATION') {
    return isHindi ? 'ठीक है, धन्यवाद! आपका दिन शुभ हो।' : 'Alright, thank you! Have a great day.';
  }

  // 2. CANCEL_LAST_ACTION
  const cancelRes = results.find(r => r.action === 'CANCEL_LAST_ACTION');
  if (cancelRes) {
    if (cancelRes.success && cancelRes.undoneTx) {
      return isHindi
        ? `पिछली ₹${cancelRes.undoneTx.amount.toLocaleString('en-IN')} की एंट्री रद्द कर दी गई है।`
        : `Undid the last ₹${cancelRes.undoneTx.amount.toLocaleString('en-IN')} transaction.`;
    }
    return isHindi ? 'रद्द करने के लिए कोई हालिया एंट्री नहीं है।' : 'No recent action to cancel.';
  }

  // 3. NAVIGATE
  const navResult = results.find(r => r.action === 'NAVIGATE');
  const balRes = results.find(r => r.action === 'GET_CUSTOMER_BALANCE' || r.action === 'GET_LEDGER');
  if (navResult && !balRes) {
    const dest = (navResult as any).destination || 'page';
    const friendlyName =
      dest === 'customers'
        ? (isHindi ? 'ग्राहक पेज' : 'Customers page')
        : dest === 'transactions'
        ? (isHindi ? 'लेन-देन पासबुक' : 'Transactions passbook')
        : dest === 'billing'
        ? (isHindi ? 'बिलिंग टैब' : 'Billing tab')
        : dest === 'stocks'
        ? (isHindi ? 'स्टॉक इन्वेंटरी' : 'Stocks inventory')
        : dest === 'customer_ledger_modal'
        ? targetCustomer
          ? (isHindi ? `${targetCustomer.name} का खाता` : `${targetCustomer.name}'s ledger`)
          : (isHindi ? 'खाताबही' : 'Customer ledger')
        : dest === 'settings_modal'
        ? (isHindi ? 'सेटिंग्स' : 'Settings')
        : dest;

    return isHindi ? `${friendlyName} खोला जा रहा है।` : `Opening ${friendlyName}.`;
  }

  // 4. GET_LEDGER / GET_CUSTOMER_BALANCE
  if (balRes && balRes.success) {
    const custName = balRes.customer?.name || targetCustomer?.name || (isHindi ? 'ग्राहक' : 'Customer');
    const bal = balRes.balance ?? targetCustomer?.balance ?? 0;

    if (bal > 0) {
      return isHindi
        ? `${custName} से कुल ₹${bal.toLocaleString('en-IN')} लेने बाकी हैं (उधार)।`
        : `${custName}'s outstanding receivable balance is ₹${bal.toLocaleString('en-IN')}.`;
    } else if (bal < 0) {
      return isHindi
        ? `${custName} के पास ₹${Math.abs(bal).toLocaleString('en-IN')} जमा (एडवांस) है।`
        : `${custName} has an advance balance of ₹${Math.abs(bal).toLocaleString('en-IN')}.`;
    } else {
      return isHindi
        ? `${custName} का पूरा हिसाब चुकता है। कोई बकाया नहीं है।`
        : `${custName}'s account is fully settled with zero dues.`;
    }
  }

  // 5. GET_TOTAL_RECEIVABLE / GET_ACCOUNT_SUMMARY
  const summaryRes = results.find(r => r.action === 'GET_ACCOUNT_SUMMARY' || r.action === 'GET_TOTAL_RECEIVABLE');
  if (summaryRes && summaryRes.success) {
    const total = summaryRes.totalReceivables ?? 0;
    return isHindi
      ? `बाजार से कुल लेना (उधार) ₹${total.toLocaleString('en-IN')} है।`
      : `Total receivables across all customers are ₹${total.toLocaleString('en-IN')}.`;
  }

  // 6. GET_TOTAL_PAYABLE
  const payableRes = results.find(r => r.action === 'GET_TOTAL_PAYABLE');
  if (payableRes && payableRes.success) {
    const totalPayable = payableRes.totalPayables ?? 0;
    return isHindi
      ? `कुल देना (पेएबल) ₹${totalPayable.toLocaleString('en-IN')} है।`
      : `Total payable balance is ₹${totalPayable.toLocaleString('en-IN')}.`;
  }

  // 7. GET_TRANSACTIONS / GET_CUSTOMER_HISTORY
  const histRes = results.find(r => r.action === 'GET_CUSTOMER_HISTORY' || r.action === 'GET_TRANSACTIONS');
  if (histRes && histRes.success) {
    const custName = histRes.customer?.name || targetCustomer?.name;
    const latest = histRes.latest;
    if (latest) {
      const typeStr = latest.type === 'in' ? (isHindi ? 'जमा' : 'received') : (isHindi ? 'उधार' : 'receivable');
      return isHindi
        ? `${custName || latest.partyName} की पिछली एंट्री ₹${latest.amount.toLocaleString('en-IN')} (${typeStr}) की थी।`
        : `Latest transaction for ${custName || latest.partyName} was ₹${latest.amount.toLocaleString('en-IN')} (${typeStr}).`;
    } else {
      return isHindi
        ? `कोई पुराना लेन-देन नहीं मिला${custName ? ` (${custName} के लिए)` : ''}।`
        : `No previous transactions found${custName ? ` for ${custName}` : ''}.`;
    }
  }

  // 8. ADD_TO_BILL
  const addToBillRes = results.find(r => r.action === 'ADD_TO_BILL');
  if (addToBillRes && addToBillRes.success) {
    const items = addToBillRes.items || [];
    const itemSummary = items.map((i: any) => `${i.qty} ${i.name}`).join(', ');
    return isHindi
      ? `बिलिंग में ${itemSummary} जोड़ दिया गया है।`
      : `Added ${itemSummary} to the billing screen.`;
  }

  // 9. UPDATE_BILL_ITEM
  const updateBillRes = results.find(r => r.action === 'UPDATE_BILL_ITEM' || r.action === 'UPDATE_QTY');
  if (updateBillRes && updateBillRes.success) {
    if (updateBillRes.deltaQty) {
      if (updateBillRes.deltaQty > 0) {
        return isHindi
          ? `${updateBillRes.targetProductName} की संख्या ${updateBillRes.deltaQty} बढ़ा दी गई है।`
          : `Increased ${updateBillRes.targetProductName} quantity by ${updateBillRes.deltaQty}.`;
      } else {
        return isHindi
          ? `${updateBillRes.targetProductName} की संख्या ${Math.abs(updateBillRes.deltaQty)} घटा दी गई है।`
          : `Reduced ${updateBillRes.targetProductName} quantity by ${Math.abs(updateBillRes.deltaQty)}.`;
      }
    }
    return isHindi
      ? `${updateBillRes.targetProductName} की संख्या ${updateBillRes.newQty} कर दी गई है।`
      : `Updated ${updateBillRes.targetProductName} quantity to ${updateBillRes.newQty}.`;
  }

  // 10. REMOVE_FROM_BILL
  const removeBillRes = results.find(r => r.action === 'REMOVE_FROM_BILL' || r.action === 'REMOVE_ITEM');
  if (removeBillRes && removeBillRes.success) {
    if (removeBillRes.removeQty && !removeBillRes.removeAll) {
      return isHindi
        ? `बिल में से ${removeBillRes.targetProductName} के ${removeBillRes.removeQty} पीस कम कर दिए गए हैं।`
        : `Reduced ${removeBillRes.removeQty} ${removeBillRes.targetProductName} from the bill.`;
    }
    return isHindi
      ? `${removeBillRes.targetProductName} को बिल से हटा दिया गया है।`
      : `Removed ${removeBillRes.targetProductName} from the bill.`;
  }

  // 11. CLEAR_BILL
  const clearBillRes = results.find(r => r.action === 'CLEAR_BILL');
  if (clearBillRes && clearBillRes.success) {
    return isHindi ? 'बिल साफ कर दिया गया है।' : 'Cleared all items from the bill.';
  }

  return isHindi ? 'समझ गया, काम पूरा हो गया।' : 'Understood, action completed.';
}

// Speech-to-Text Audio Transcription via Sarvam AI with Gemini Fallback
app.post('/api/voice/transcribe', async (req, res) => {
  try {
    const { audioData, mimeType, language } = req.body;
    if (!audioData || typeof audioData !== 'string') {
      return res.status(400).json({ error: 'Audio data is required' });
    }

    const cleanBase64 = String(audioData).replace(/^data:[^;]+;base64,/, '').trim();
    if (!cleanBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)) {
      return res.status(400).json({ error: 'Audio data must be base64 encoded' });
    }
    const estimatedAudioBytes = Math.floor((cleanBase64.length * 3) / 4);
    if (!Number.isFinite(estimatedAudioBytes) || estimatedAudioBytes > maxAudioBytes) {
      return res.status(413).json({ error: 'Audio recording is too large. Please try a shorter command.' });
    }
    const rawMime = mimeType ? String(mimeType).split(';')[0].trim() : 'audio/webm';
    let transcribedText = '';

    // Primary: Sarvam AI Speech-to-Text (saaras:v4)
    const sarvamKey = process.env.SARVAM_API_KEY;
    if (sarvamKey) {
      try {
        const audioBuffer = Buffer.from(cleanBase64, 'base64');
        const ext = rawMime.includes('webm') ? 'webm' : rawMime.includes('wav') ? 'wav' : rawMime.includes('mp4') ? 'mp4' : 'ogg';
        const blob = new Blob([audioBuffer], { type: rawMime });
        const formData = new FormData();
        formData.append('file', blob, `speech.${ext}`);
        formData.append('model', 'saaras:v4');
        formData.append('language_code', language === 'hindi' ? 'hi-IN' : language === 'english' ? 'en-IN' : 'unknown');

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 20000);
        let sarvamRes: Response;
        try {
          sarvamRes = await fetch('https://api.sarvam.ai/speech-to-text', {
            method: 'POST',
            headers: {
              'api-subscription-key': sarvamKey,
            },
            body: formData,
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timeout);
        }

        if (sarvamRes.ok) {
          const sarvamJson = (await sarvamRes.json()) as any;
          if (sarvamJson && sarvamJson.transcript) {
            const rawSarvam = String(sarvamJson.transcript).trim();
            if (!/^(0+:[0-9]+|00:00|likh\s*lo|\.)$/i.test(rawSarvam) && /[a-zA-Z\u0900-\u097F]/.test(rawSarvam)) {
              transcribedText = rawSarvam;
              console.log(`[AudioTranscription] Transcribed via Sarvam AI (${rawMime}): "${transcribedText}"`);
            }
          }
        } else {
          console.warn(`[AudioTranscription] Sarvam REST returned ${sarvamRes.status}`);
        }
      } catch (sarvamErr: any) {
        console.warn('[AudioTranscription] Sarvam REST attempt error:', sarvamErr.message || sarvamErr);
      }
    }

    // Fallback: Gemini multimodal transcription
    if (!transcribedText && ai) {
      const langDirective = language === 'hindi'
        ? 'Transcribe in Hindi (Devanagari or Hinglish as spoken) or English.'
        : 'Transcribe faithfully what the user said in English or Hindi / Hinglish.';

      const candidateModels = ['gemini-flash-lite-latest', 'gemini-3.1-flash-lite-preview', 'gemini-3.8-flash'];

      for (const model of candidateModels) {
        try {
          const result = await ai.models.generateContent({
            model,
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    inlineData: {
                      mimeType: rawMime,
                      data: cleanBase64,
                    },
                  },
                  {
                    text: `You are an expert multilingual speech-to-text transcriber for NotiBook, a shopkeeper ledger and Khatabook app.
${langDirective}
CRITICAL RULES:
1. Return ONLY the exact transcribed words spoken by the user.
2. Do NOT add any preamble, conversational filler, markdown quotes, notes, or explanations.
3. If no audible speech is detected or it is just background noise/silence, return an empty string.`,
                  },
                ],
              },
            ],
          });

          const rawResult = result.text ? result.text.trim() : '';
          const candidate = rawResult.replace(/^["'`]+|["'`]+$/g, '').trim();
          if (candidate && !/^(0+:[0-9]+|00:00|likh\s*lo|\.)$/i.test(candidate) && /[a-zA-Z\u0900-\u097F]/.test(candidate)) {
            transcribedText = candidate;
            console.log(`[AudioTranscription] Transcribed via Gemini (${model}): "${transcribedText}"`);
            break;
          } else if (candidate) {
            console.log(`[AudioTranscription] Discarded non-speech artifact from ${model}: "${candidate}"`);
          }
        } catch (err: any) {
          console.warn(`[AudioTranscription] Model ${model} failed:`, err.message || err);
        }
      }
    }

    if (!transcribedText && !sarvamKey && !ai) {
      return res.status(503).json({ error: 'Voice transcription is not configured. Please use manual billing or contact the site administrator.' });
    }
    console.log(`[AudioTranscription] Final transcript length: ${transcribedText.length}`);
    return res.json({ transcript: transcribedText });
  } catch (err: any) {
    console.error('[AudioTranscription] Error:', err?.message || err);
    return res.status(500).json({ error: 'Voice transcription is temporarily unavailable. Please use manual billing and try again later.' });
  }
});

// Multilingual Voice TTS Endpoint (Sarvam AI Bulbul Neural Voice with graceful fallbacks)
app.post('/api/voice/tts', async (req, res) => {
  try {
    const { text, lang } = req.body;
    const rawText = String(text || '').trim();
    if (!rawText) {
      return res.status(400).json({ error: 'Text is required' });
    }

    const effectiveLang = (lang || detectLanguage(rawText) || 'english') as 'hindi' | 'hinglish' | 'english';
    const spokenText = prepareTextForTTS(rawText, effectiveLang);
    const targetLangCode = effectiveLang === 'english' ? 'en-IN' : 'hi-IN';

    // 1. Primary: Sarvam AI Bulbul Text-to-Speech (Official Indian Neural Male Voice: 'aditya', model: 'bulbul:v3')
    const sarvamKey = process.env.SARVAM_API_KEY;
    if (sarvamKey) {
      try {
        const sarvamRes = await fetch('https://api.sarvam.ai/text-to-speech', {
          method: 'POST',
          headers: {
            'api-subscription-key': sarvamKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            inputs: [spokenText],
            target_language_code: targetLangCode,
            speaker: 'aditya',
            pitch: 0,
            pace: 0.95,
            loudness: 1.0,
            speech_sample_rate: 22050,
            enable_preprocessing: true,
            model: 'bulbul:v3',
          }),
        });

        if (sarvamRes.ok) {
          const sarvamData = (await sarvamRes.json()) as any;
          if (sarvamData?.audios?.[0]) {
            return res.json({
              audioData: sarvamData.audios[0],
              mimeType: 'audio/wav',
              lang: targetLangCode,
              speaker: 'aditya',
              spokenText,
            });
          }
        } else {
          const errText = await sarvamRes.text();
          console.warn(`[TTS] Sarvam Bulbul TTS returned ${sarvamRes.status}:`, errText);
        }
      } catch (sarvamErr: any) {
        console.warn('[TTS] Sarvam Bulbul TTS attempt error:', sarvamErr.message || sarvamErr);
      }
    }

    // 2. Secondary Fallback: Native language neural TTS via Google Translate TTS
    try {
      const targetTl = effectiveLang === 'english' ? 'en' : 'hi';
      const ttsUrl = `https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8&tl=${targetTl}&dt=t&q=${encodeURIComponent(spokenText.slice(0, 200))}`;
      const ttsRes = await fetch(ttsUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
      });
      if (ttsRes.ok) {
        const arrayBuffer = await ttsRes.arrayBuffer();
        if (arrayBuffer.byteLength > 200) {
          const base64Audio = Buffer.from(arrayBuffer).toString('base64');
          return res.json({
            audioData: base64Audio,
            mimeType: 'audio/mpeg',
            lang: targetLangCode,
            spokenText,
          });
        }
      }
    } catch (gErr: any) {
      console.warn('[TTS] Neural TTS fallback warning:', gErr.message || gErr);
    }

    // 3. Tertiary Fallback: Gemini 3.8 Flash Lite TTS
    if (ai) {
      try {
        const isHindi = effectiveLang !== 'english';
        const response = await ai.models.generateContent({
          model: 'gemini-3.8-flash-lite-tts',
          contents: [
            {
              role: 'user',
              parts: [{ text: spokenText }],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: isHindi ? 'Kore' : 'Puck' },
              },
            },
          },
        });
        const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
        if (base64Audio) {
          return res.json({
            audioData: base64Audio,
            mimeType: 'audio/wav',
            lang: targetLangCode,
            spokenText,
          });
        }
      } catch (aiErr: any) {
        console.warn('[TTS] Gemini TTS fallback warning:', aiErr.message || aiErr);
      }
    }

    return res.status(503).json({ error: 'Server TTS unavailable' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'TTS error' });
  }
});

// Authoritative Human Confirmation Endpoint (Executes DB Mutation ONLY after user confirms)
app.post('/api/voice/confirm', (req, res) => {
  try {
    const { confirmation, context } = req.body;
    if (!confirmation || !confirmation.intent) {
      return res.status(400).json({ error: 'Valid confirmation payload is required' });
    }

    const confirmLang = (confirmation.lang || context?.detectedLanguage || 'english') as 'hindi' | 'hinglish' | 'english';
    const {
      reply,
      executionResults,
      toolCalls,
      activeCustomerTarget,
      latestTransactionCreated,
    } = executeConfirmedMutation(confirmation as PendingConfirmation, context, confirmLang);

    return res.json({
      success: true,
      reply,
      executionResults,
      updatedCustomer: activeCustomerTarget,
      newTransaction: latestTransactionCreated,
      toolCall: toolCalls[0],
      toolCalls,
      updatedContext: {
        activeCustomer: activeCustomerTarget
          ? {
              id: activeCustomerTarget.id,
              name: activeCustomerTarget.name,
              phone: activeCustomerTarget.phone,
              balance: activeCustomerTarget.balance,
            }
          : context?.activeCustomer,
        pendingConfirmation: null as any,
        pendingClarification: undefined,
        lastAction: confirmation.intent,
        detectedLanguage: confirmLang,
      },
    });
  } catch (err: any) {
    console.error('[VoiceConfirm] Error:', err);
    return res.status(500).json({ error: err.message || 'Confirmation execution failed' });
  }
});

app.post('/api/voice/chat', async (req, res) => {
  const { message, context } = req.body;
  const rawMessage = String(message || '').trim();

  if (!rawMessage) {
    return res.json({
      reply: 'Yes, I am listening.',
      actions: [],
    });
  }

  const autoDetectedLang = detectLanguage(rawMessage);

  // 0. If there is a pendingConfirmation in context and the user spoke a direct confirmation or cancellation
  if (context?.pendingConfirmation) {
    const pending: PendingConfirmation = context.pendingConfirmation;
    if (isConfirmationUtterance(rawMessage)) {
      const confirmLang = detectLanguage(rawMessage);
      const effectiveLang = (confirmLang !== 'english' ? confirmLang : (pending.lang || context?.detectedLanguage || 'english')) as 'hindi' | 'hinglish' | 'english';
      const {
        reply,
        executionResults,
        toolCalls,
        activeCustomerTarget,
        latestTransactionCreated,
      } = executeConfirmedMutation(pending, context, effectiveLang);

      return res.json({
        reply,
        requiresConfirmation: false,
        executionResults,
        updatedCustomer: activeCustomerTarget,
        newTransaction: latestTransactionCreated,
        toolCall: toolCalls[0],
        toolCalls,
        updatedContext: {
          activeCustomer: activeCustomerTarget
            ? {
                id: activeCustomerTarget.id,
                name: activeCustomerTarget.name,
                phone: activeCustomerTarget.phone,
                balance: activeCustomerTarget.balance,
              }
            : context?.activeCustomer,
          pendingConfirmation: null as any,
          pendingClarification: undefined,
          lastAction: pending.intent,
          detectedLanguage: effectiveLang,
        },
      });
    }

    if (isCancellationUtterance(rawMessage)) {
      const cancelLang = detectLanguage(rawMessage);
      return res.json({
        reply: cancelLang === 'hindi'
          ? 'रद्द कर दिया। कोई बदलाव नहीं किया गया।'
          : cancelLang === 'hinglish'
          ? 'Cancel kar diya. Koi changes nahi kiye gaye.'
          : 'Cancelled. No changes were saved to the ledger.',
        requiresConfirmation: false,
        executionResults: [],
        toolCalls: [],
        updatedContext: {
          ...context,
          pendingConfirmation: null as any,
          pendingClarification: undefined,
          detectedLanguage: cancelLang,
        },
      });
    }
  }

  // 1. Snapshot database for semantic action planner
  const totalReceivables = customers.filter(c => c.balance > 0).reduce((s, c) => s + c.balance, 0);
  const totalPayables = customers.filter(c => c.balance < 0).reduce((s, c) => s + Math.abs(c.balance), 0);
  const dbSnapshot: DatabaseSnapshot = {
    customers: customers.map(c => ({ id: c.id, name: c.name, balance: c.balance, phone: c.phone })),
    products: products.map(p => ({ id: p.id, name: p.name, stockQty: p.stockQty, sellPrice: p.sellPrice })),
    transactions: transactions.slice(0, 15).map(t => ({ id: t.id, partyName: t.partyName, amount: t.amount, type: t.type, date: t.date })),
    totalReceivables,
    totalPayables,
  };

  // 2. Generate Semantic Action Plan (Phase 1: English-only)
  const plan = await planner.plan(rawMessage, context || { recentTurns: [] }, dbSnapshot);
  // Use Gemini's detected language, fallback to text heuristic
  const userLang: 'hindi' | 'hinglish' | 'english' =
    (['hindi', 'hinglish', 'english'].includes(plan.detectedLanguage || '')
      ? (plan.detectedLanguage as 'hindi' | 'hinglish' | 'english')
      : autoDetectedLang) || 'english';

  const interp = plan.structuredInterpretation;
  console.log(
    `[SemanticEngine] Utterance: "${rawMessage}" => Intent: [${plan.primaryIntent}], Person: [${interp?.person_name ?? 'none'}], Amount: [${interp?.amount ?? 'none'}], RequiresConfirmation: [${plan.requiresConfirmation}], Language: [${userLang}]`
  );

  // 3. Handle CONFIRM / CANCEL / MODIFY_PENDING when a PendingConfirmation is active
  const primaryIntentStr = String(plan.primaryIntent || interp?.intent || '');
  if (context?.pendingConfirmation) {
    const pending: PendingConfirmation = context.pendingConfirmation;
    if (primaryIntentStr === 'CONFIRM') {
      const confirmLang = detectLanguage(rawMessage);
      const effectiveLang = (confirmLang !== 'english' ? confirmLang : (pending.lang || userLang || context?.detectedLanguage || 'english')) as 'hindi' | 'hinglish' | 'english';
      const {
        reply,
        executionResults,
        toolCalls,
        activeCustomerTarget,
        latestTransactionCreated,
      } = executeConfirmedMutation(pending, context, effectiveLang);

      return res.json({
        reply,
        requiresConfirmation: false,
        executionResults,
        updatedCustomer: activeCustomerTarget,
        newTransaction: latestTransactionCreated,
        toolCall: toolCalls[0],
        toolCalls,
        updatedContext: {
          activeCustomer: activeCustomerTarget
            ? {
                id: activeCustomerTarget.id,
                name: activeCustomerTarget.name,
                phone: activeCustomerTarget.phone,
                balance: activeCustomerTarget.balance,
              }
            : context?.activeCustomer,
          pendingConfirmation: null as any,
          pendingClarification: undefined,
          lastAction: pending.intent,
          detectedLanguage: effectiveLang,
        },
      });
    }

    if (primaryIntentStr === 'CANCEL') {
      const isHindi = userLang === 'hindi' || userLang === 'hinglish';
      const cancelReply = isHindi
        ? 'रद्द कर दिया। कोई बदलाव नहीं किया गया।'
        : 'Cancelled. No changes were saved to the ledger.';
      return res.json({
        reply: cancelReply,
        requiresConfirmation: false,
        executionResults: [],
        toolCalls: [],
        updatedContext: {
          ...context,
          pendingConfirmation: null as any,
          pendingClarification: undefined,
          detectedLanguage: userLang,
        },
      });
    }

    if (primaryIntentStr === 'MODIFY_PENDING') {
      const updatedAmount = interp?.amount ?? plan.entities?.amount ?? pending.amount;
      const updatedPerson =
        cleanExtractedCustomerName(interp?.person_name || plan.entities?.customerName || '') ||
        pending.personName;
      const updatedPaymentMode = (plan.entities?.paymentMethod as any) || pending.paymentMode || 'Cash';
      const updatedDescription = interp?.description ?? plan.entities?.description ?? pending.description ?? null;

      // Allow switching transaction type if user corrected it (e.g. "no, he owes me" or "make it payment received")
      let updatedIntent = pending.intent;
      const txType = interp?.transaction_type || plan.entities?.transactionType?.toLowerCase();
      if (txType === 'receivable') updatedIntent = 'ADD_RECEIVABLE';
      else if (txType === 'payable') updatedIntent = 'ADD_PAYABLE';
      else if (txType === 'payment_received') updatedIntent = 'RECORD_PAYMENT_RECEIVED';
      else if (txType === 'payment_given') updatedIntent = 'ADD_PAYMENT_GIVEN';

      const dbMatch = resolveCustomerAgainstDatabase(updatedPerson, customers as any);
      const matchedCust = dbMatch.customer;
      const existingBal = matchedCust ? matchedCust.balance : (pending.existingBalance ?? 0);
      const delta =
        updatedIntent === 'RECORD_PAYMENT_RECEIVED' || updatedIntent === 'ADD_PAYABLE'
          ? -(updatedAmount || 0)
          : updatedAmount || 0;

      const isHindi = userLang === 'hindi' || userLang === 'hinglish';
      const calcNewBal = updatedAmount !== null ? existingBal + delta : existingBal;
      const balDisplay = getBalanceDisplayInfo(
        existingBal,
        calcNewBal,
        matchedCust ? matchedCust.name : updatedPerson,
        updatedIntent,
        userLang === 'hindi' ? 'hindi' : 'english'
      );

      const updatedPending: PendingConfirmation = {
        ...pending,
        intent: updatedIntent,
        summaryTitle: getIntentSummaryTitle(updatedIntent, userLang),
        personName: matchedCust ? matchedCust.name : updatedPerson,
        customerId: matchedCust?.id ?? pending.customerId,
        customer_id: matchedCust?.id ?? pending.customer_id,
        customerExists: Boolean(matchedCust),
        amount: updatedAmount,
        paymentMode: updatedPaymentMode,
        description: updatedDescription,
        existingBalance: existingBal,
        newBalancePreview: calcNewBal,
        previousBalanceLabel: balDisplay.prevLabel,
        previousBalanceFormatted: balDisplay.prevFormatted,
        newBalanceLabel: balDisplay.newLabel,
        newBalanceFormatted: balDisplay.newFormatted,
        balanceImpactSummary: balDisplay.statusSummary,
        lang: userLang,
      };
      const modReply = isHindi
        ? `${updatedPending.personName} की पेंडिंग एंट्री बदलकर ₹${(updatedAmount || 0).toLocaleString('en-IN')} (${updatedPaymentMode}) कर दी है। कृपया 'हाँ' बोलें या 'Confirm & Save' दबाएं।`
        : `Updated the pending entry for ${updatedPending.personName} to ₹${(updatedAmount || 0).toLocaleString('en-IN')} (${updatedPaymentMode}). Please tap "Confirm & Save" or say "Yes" to save.`;
      updatedPending.message = modReply;

      return res.json({
        reply: modReply,
        plan,
        structuredInterpretation: interp,
        requiresConfirmation: true,
        pendingConfirmation: updatedPending,
        executionResults: [],
        toolCalls: [],
        updatedContext: {
          ...context,
          pendingConfirmation: updatedPending,
          detectedLanguage: userLang,
        },
      });
    }
  }

  // 3a. Handle CONVERSATIONAL responses directly (greetings, mic checks, general questions)
  if (primaryIntentStr === 'CONVERSATIONAL') {
    const isHindi = userLang === 'hindi' || userLang === 'hinglish';
    const convReply =
      plan.naturalResponseSuggestion ||
      plan.clarificationQuestion ||
      (isHindi
        ? 'हाँ, मैं आपको साफ़ सुन पा रहा हूँ! बताइए, आज NotiBook में क्या दर्ज करना है?'
        : 'Yes, I can hear you! How can I help you with your NotiBook ledger today?');
    return res.json({
      reply: convReply,
      plan,
      structuredInterpretation: interp,
      requiresConfirmation: false,
      executionResults: [],
      toolCalls: [],
      updatedContext: {
        ...context,
        detectedLanguage: userLang,
      },
    });
  }

  // 3b. Check for genuine missing information, ambiguity, or direct clarification
  if (
    plan.clarificationQuestion &&
    (plan.actions.length === 0 || plan.missingInformation.length > 0 || plan.ambiguities.length > 0)
  ) {
    const pendingClarification =
      plan.missingInformation.length > 0
        ? {
            personName: interp?.person_name || plan.entities?.customerName || null,
            amount: interp?.amount || plan.entities?.amount || null,
            intent: (interp?.intent !== 'UNKNOWN' ? interp?.intent : null) as StrictVoiceIntent | null,
          }
        : undefined;

    return res.json({
      reply: plan.clarificationQuestion,
      plan,
      structuredInterpretation: interp,
      requiresConfirmation: false,
      executionResults: [],
      toolCalls: [],
      updatedContext: {
        ...context,
        pendingClarification,
        detectedLanguage: userLang,
      },
    });
  }

  // 4. Handle CREATE_CUSTOMER (either standalone or as first step of a compound command)
  // Creates the customer in the real database immediately and assigns a real DB ID to activeCustomer.
  const hasCreateCustomerAction =
    primaryIntentStr === 'CREATE_CUSTOMER' ||
    plan.actions?.some(a => a.action === 'CREATE_CUSTOMER');
  let preCreatedCustomer: any = null;
  const preCreatedToolCalls: any[] = [];
  const preCreatedResults: any[] = [];

  if (hasCreateCustomerAction) {
    const rawCustName =
      interp?.person_name ||
      plan.entities?.customerName ||
      plan.actions?.find(a => a.action === 'CREATE_CUSTOMER')?.parameters?.customerName ||
      '';
    const cleanCustName = cleanExtractedCustomerName(rawCustName) || rawCustName.trim();
    if (cleanCustName) {
      const dbMatch = resolveCustomerAgainstDatabase(cleanCustName, customers as any);
      if (dbMatch.customer) {
        preCreatedCustomer = dbMatch.customer;
        preCreatedResults.push({ action: 'CREATE_CUSTOMER', success: true, customer: preCreatedCustomer, existed: true });
      } else {
        const newCust = {
          id: `cust-${Date.now()}`,
          name: cleanCustName,
          phone: '',
          address: '',
          balance: 0,
          lastTransactionDate: new Date().toISOString().slice(0, 10),
          status: 'settled' as const,
          createdAt: new Date().toISOString().slice(0, 10),
        };
        customers.unshift(newCust);
        preCreatedCustomer = newCust;
        preCreatedToolCalls.push({
          name: 'add_customer',
          args: { name: newCust.name, phone: newCust.phone, customer: newCust },
        });
        preCreatedResults.push({ action: 'CREATE_CUSTOMER', success: true, customer: newCust, existed: false });
      }
    }

    // If this was a standalone CREATE_CUSTOMER command, return the real database result & activeCustomer immediately!
    if (primaryIntentStr === 'CREATE_CUSTOMER' && !MUTATING_VOICE_INTENTS.has(interp?.intent || '')) {
      const naturalReply =
        (await planner.generateNaturalResponse({
          userUtterance: rawMessage,
          plan,
          executionResults: preCreatedResults,
          activeCustomer: preCreatedCustomer,
          userLang,
        })) ||
        (userLang === 'english'
          ? `Customer "${preCreatedCustomer?.name || cleanCustName}" has been created in your ledger.`
          : `नया ग्राहक "${preCreatedCustomer?.name || cleanCustName}" आपके खाते में बना दिया गया है।`);

      return res.json({
        reply: naturalReply,
        plan,
        structuredInterpretation: interp,
        requiresConfirmation: false,
        executionResults: preCreatedResults,
        updatedCustomer: preCreatedCustomer,
        toolCall: preCreatedToolCalls[0],
        toolCalls: preCreatedToolCalls,
        updatedContext: {
          activeCustomer: preCreatedCustomer
            ? {
                id: preCreatedCustomer.id,
                name: preCreatedCustomer.name,
                phone: preCreatedCustomer.phone,
                balance: preCreatedCustomer.balance,
              }
            : context?.activeCustomer,
          lastEntity: preCreatedCustomer
            ? { type: 'customer', id: preCreatedCustomer.id, name: preCreatedCustomer.name }
            : context?.lastEntity,
          pendingConfirmation: null as any,
          pendingClarification: undefined,
          lastAction: 'CREATE_CUSTOMER',
          detectedLanguage: userLang,
        },
      });
    }
  }

  // 5. Financial Write Intents: Require Human Confirmation before mutating balances/transactions
  // A command that explicitly asks to create/generate a bill with catalogue items
  // is a sale, not merely a draft-bill edit.
  const billingParsed = parseBillingVoiceIntent(message, products as any);

  if (billingParsed.action === 'OPEN_BILLING') {
    const openMsg = userLang === 'hindi'
      ? 'बिलिंग स्क्रीन खोल रहा हूँ। आप कौन से सामान जोड़ना चाहते हैं?'
      : 'Opening the billing screen. Which products would you like to add?';
    return res.json({
      reply: openMsg,
      plan,
      requiresConfirmation: false,
      pendingConfirmation: null,
      executionResults: [{ action: 'NAVIGATE', success: true, destination: 'billing' }],
      toolCalls: [{ name: 'navigate', args: { destination: 'billing' } }],
      updatedContext: {
        ...context,
        detectedLanguage: userLang,
      },
    });
  }

  if (billingParsed.action === 'CLARIFY') {
    const unmatched = billingParsed.unmatchedItems?.join(', ') || 'those items';
    const clarifyMsg = billingParsed.clarificationMessage || (
      userLang === 'hindi'
        ? `कैटलॉग में "${unmatched}" नहीं मिला। कृपया बताएं कि आप कौन सा सामान जोड़ना चाहते हैं।`
        : `I could not find "${unmatched}" in your catalogue. Which product did you mean?`
    );
    return res.json({
      reply: clarifyMsg,
      plan,
      requiresConfirmation: false,
      pendingConfirmation: null,
      executionResults: [],
      toolCalls: [],
      updatedContext: {
        ...context,
        detectedLanguage: userLang,
      },
    });
  }

  // PART 4 FIX: If voice command extracted billing products (ADD_ITEMS), transfer them into the
  // shared Billing page draft via add_to_bill toolCall — do NOT create a pending confirmation
  // or save an invoice automatically. The user confirms on the actual Billing page.
  if (billingParsed.action === 'ADD_ITEMS' && billingParsed.items && billingParsed.items.length > 0) {
    const draftItems = billingParsed.items.map(bi => ({
      name: bi.product.name,
      qty: bi.requestedQty,
      price: bi.product.sellPrice,
      productId: bi.product.id,
      availableStock: bi.product.stockQty,
    }));
    const customerForDraft = billingParsed.customerName || plan.entities?.customerName || null;
    const itemSummary = draftItems.map(i => `${i.qty} ${i.name}`).join(', ');
    const confirmMsg = userLang === 'hindi'
      ? `बिलिंग में ${itemSummary} जोड़ दिया गया है। कृपया बिलिंग पेज पर देखें और कन्फर्म करें।`
      : customerForDraft
      ? `I've added the products to ${customerForDraft}'s bill. Please review the bill on the Billing page.`
      : `I've added ${itemSummary} to the bill. Please review the bill on the Billing page.`;
    // Also navigate to billing tab
    const navigateToolCall = { name: 'navigate', args: { destination: 'billing' } };
    const addToBillToolCall = { name: 'add_to_bill', args: { items: draftItems, customerName: customerForDraft } };
    return res.json({
      reply: confirmMsg,
      plan,
      requiresConfirmation: false,
      pendingConfirmation: null,
      executionResults: [{ action: 'ADD_TO_BILL', success: true, items: draftItems }],
      toolCalls: [navigateToolCall, addToBillToolCall],
      updatedContext: {
        ...context,
        detectedLanguage: userLang,
      },
    });
  }

  const requestsInvoiceCreation = false; // ADD_ITEMS now handled above; no other case triggers invoice creation from voice
  if (MUTATING_VOICE_INTENTS.has(primaryIntentStr) || plan.requiresConfirmation || requestsInvoiceCreation) {
    const strictIntent = (requestsInvoiceCreation ? 'CREATE_SALE' : (interp?.intent || primaryIntentStr)) as StrictVoiceIntent;

    if (requestsInvoiceCreation && billingParsed.customerName) {
      const customerResolution = resolveCustomerAgainstDatabase(billingParsed.customerName, customers as any);
      if (customerResolution.status === 'NOT_FOUND') {
        return res.json({
          reply: `Customer "${customerResolution.searchedName || billingParsed.customerName}" was not found. Would you like to create a new customer, or choose an existing customer?`,
          plan,
          requiresConfirmation: false,
          executionResults: [],
          toolCalls: [],
        });
      }
      if (customerResolution.status === 'AMBIGUOUS') {
        return res.json({
          reply: `More than one customer matches "${billingParsed.customerName}". Please choose: ${(customerResolution.candidates || []).map(c => c.name).join(', ')}.`,
          plan,
          requiresConfirmation: false,
          executionResults: [],
          toolCalls: [],
        });
      }
    }
    let extractedBillItems: any[] | undefined = undefined;
    let computedBillAmount: number | null = null;

    if (strictIntent === 'CREATE_SALE' || billingParsed.action === 'ADD_ITEMS') {
      if (billingParsed.items && billingParsed.items.length > 0) {
        extractedBillItems = billingParsed.items.map(bi => ({
          id: `bi-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: bi.product.name,
          qty: bi.requestedQty,
          price: bi.product.sellPrice,
          total: bi.requestedQty * bi.product.sellPrice,
          productId: bi.product.id,
          unit: bi.product.unit || 'pcs',
          sku: bi.product.sku,
        }));
        computedBillAmount = extractedBillItems.reduce((s, it) => s + it.total, 0);
      }
    }

    const personName =
      preCreatedCustomer?.name ||
      billingParsed.customerName ||
      interp?.person_name ||
      plan.entities?.customerName ||
      context?.activeCustomer?.name ||
      'Customer';
    const rawAmount = interp?.amount ?? plan.entities?.amount ?? null;
    const amount = computedBillAmount !== null ? computedBillAmount : rawAmount;
    const dbMatch = preCreatedCustomer
      ? { customer: preCreatedCustomer }
      : resolveCustomerAgainstDatabase(personName, customers as any);
    const existingCust = dbMatch.customer;
    const existingBal = existingCust ? existingCust.balance : 0;
    const delta =
      strictIntent === 'RECORD_PAYMENT_RECEIVED' || strictIntent === 'ADD_PAYABLE'
        ? -(amount || 0)
        : amount || 0;
    const newBalPreview = amount !== null ? existingBal + delta : existingBal;
    const balDisplay = getBalanceDisplayInfo(
      existingBal,
      newBalPreview,
      existingCust ? existingCust.name : personName,
      strictIntent,
      userLang === 'hindi' ? 'hindi' : 'english'
    );

    const pendingConfirmation: PendingConfirmation = {
      id: `confirm-${Date.now()}`,
      action: 'execute_intent',
      intent: strictIntent,
      secondaryIntent: !existingCust ? 'CREATE_CUSTOMER' : null,
      personName: existingCust ? existingCust.name : personName,
      customerId: existingCust?.id,
      customer_id: existingCust?.id,
      amount,
      currency: 'INR',
      description: interp?.description || plan.entities?.note || null,
      paymentMode: (plan.entities?.paymentMethod as any) || 'Cash',
      isAdditionToExisting: Boolean(interp?.is_addition_to_existing),
      existingBalance: existingBal,
      newBalancePreview: newBalPreview,
      previousBalanceLabel: balDisplay.prevLabel,
      previousBalanceFormatted: balDisplay.prevFormatted,
      newBalanceLabel: balDisplay.newLabel,
      newBalanceFormatted: balDisplay.newFormatted,
      balanceImpactSummary: balDisplay.statusSummary,
      customerExists: Boolean(existingCust),
      billBreakdown: extractedBillItems,
      payload: {
        plan,
        structuredInterpretation: interp,
        productName: plan.entities?.productName,
        qty: plan.entities?.quantity,
        items: extractedBillItems || (plan.entities?.productName
          ? [{ name: plan.entities.productName, qty: plan.entities.quantity || 1 }]
          : undefined),
        customerName: existingCust ? existingCust.name : personName,
      },
      summaryTitle: getIntentSummaryTitle(strictIntent, userLang),
      message: '',
      lang: userLang,
    };

    const preSaveReply = buildPreSaveConfirmationPrompt(pendingConfirmation, userLang);
    pendingConfirmation.message = preSaveReply;

    return res.json({
      reply: preSaveReply,
      plan,
      structuredInterpretation: interp,
      requiresConfirmation: true,
      pendingConfirmation,
      executionResults: preCreatedResults,
      updatedCustomer: preCreatedCustomer || existingCust,
      toolCall: preCreatedToolCalls[0],
      toolCalls: preCreatedToolCalls,
      updatedContext: {
        ...context,
        activeCustomer: (preCreatedCustomer || existingCust)
          ? {
              id: (preCreatedCustomer || existingCust).id,
              name: (preCreatedCustomer || existingCust).name,
              phone: (preCreatedCustomer || existingCust).phone,
              balance: (preCreatedCustomer || existingCust).balance,
            }
          : context?.activeCustomer,
        pendingConfirmation,
        pendingClarification: undefined,
        detectedLanguage: userLang,
      },
    });
  }

  // 6. Read-Only & Navigation Execution Engine (Executes immediately without confirmation)
  const executionResults: any[] = [];
  const toolCalls: any[] = [];
  let activeCustomerTarget: any = null;

  const resolveCustomerParam = (params: any): any => {
    if (params.customerId) {
      const byId = customers.find(c => c.id === params.customerId);
      if (byId) return byId;
    }
    if (params.customerName) {
      const resMatch = resolveCustomerAgainstDatabase(params.customerName, customers as any);
      if (resMatch.customer) return resMatch.customer;
    }
    if (context?.activeCustomer?.id) {
      const byCtxId = customers.find(c => c.id === context.activeCustomer.id);
      if (byCtxId) return byCtxId;
    }
    if (context?.activeCustomer?.name) {
      const byCtxName = resolveCustomerAgainstDatabase(context.activeCustomer.name, customers as any);
      if (byCtxName.customer) return byCtxName.customer;
    }
    return null;
  };

  for (const item of plan.actions) {
    const act = item.action;
    const params = item.parameters || {};

    try {
      if (act === 'NAVIGATE') {
        const dest = params.destination || params.page || params.target || 'home';
        if (params.customerName) {
          const found = resolveCustomerParam(params);
          if (found) activeCustomerTarget = found;
        }
        toolCalls.push({
          name: 'navigate',
          args: {
            target: dest,
            customerName: activeCustomerTarget?.name || null,
          },
        });
        executionResults.push({ action: act, success: true, destination: dest });
      } else if (
        act === 'GET_BALANCE' ||
        act === 'GET_CUSTOMER_BALANCE' ||
        act === 'GET_LEDGER' ||
        act === 'GET_CUSTOMER' ||
        act === 'SEARCH_CUSTOMERS'
      ) {
        const cust = resolveCustomerParam(params);
        if (cust) {
          activeCustomerTarget = cust;
          toolCalls.push({
            name: 'get_balance',
            args: { customer_name: cust.name, balance: cust.balance },
          });
          executionResults.push({ action: 'GET_CUSTOMER_BALANCE', success: true, customer: cust, balance: cust.balance });
        } else if (params.customerName) {
          const notFoundMsg =
            userLang === 'english'
              ? `Could not find any customer named "${params.customerName}".`
              : `"${params.customerName}" नाम का कोई ग्राहक खाते में नहीं मिला।`;
          return res.json({
            reply: notFoundMsg,
            plan,
            structuredInterpretation: interp,
            requiresConfirmation: false,
            executionResults: [],
            toolCalls: [],
          });
        }
      } else if (
        act === 'GET_CUSTOMER_HISTORY' ||
        act === 'GET_TRANSACTIONS' ||
        act === 'GET_LAST_TRANSACTION'
      ) {
        const cust = resolveCustomerParam(params);
        if (cust) {
          activeCustomerTarget = cust;
          const custTxs = transactions.filter(
            (t: any) => t.customerId === cust.id || t.partyName?.toLowerCase() === cust.name.toLowerCase()
          );
          const limit = act === 'GET_LAST_TRANSACTION' ? 1 : 5;
          toolCalls.push({
            name: 'get_transactions',
            args: { customer_name: cust.name, transactions: custTxs.slice(0, limit) },
          });
          executionResults.push({
            action: 'GET_TRANSACTIONS',
            success: true,
            customer: cust,
            count: custTxs.length,
            latest: custTxs[0] || null,
          });
        } else {
          toolCalls.push({
            name: 'get_transactions',
            args: { transactions: transactions.slice(0, 5) },
          });
          executionResults.push({
            action: 'GET_TRANSACTIONS',
            success: true,
            count: transactions.length,
            latest: transactions[0] || null,
          });
        }
      } else if (act === 'GET_ACCOUNT_SUMMARY' || act === 'GET_TOTAL_RECEIVABLE') {
        const total = customers.filter(c => c.balance > 0).reduce((s, c) => s + c.balance, 0);
        toolCalls.push({ name: 'get_account_balance', args: { totalReceivables: total } });
        executionResults.push({ action: act, success: true, totalReceivables: total });
      } else if (act === 'GET_TOTAL_PAYABLE') {
        const totalPay = customers.filter(c => c.balance < 0).reduce((s, c) => s + Math.abs(c.balance), 0);
        executionResults.push({ action: act, success: true, totalPayables: totalPay });
      } else if (act === 'CANCEL_LAST_ACTION') {
        if (transactions.length > 0) {
          const undoneTx = transactions.shift()!;
          const cust = customers.find(c => c.id === undoneTx.customerId || c.name.toLowerCase() === undoneTx.partyName?.toLowerCase());
          if (cust) {
            if (undoneTx.type === 'out') cust.balance -= undoneTx.amount;
            else cust.balance += undoneTx.amount;
            cust.status = cust.balance > 0 ? 'due' : (cust.balance < 0 ? 'advance' : 'settled');
            activeCustomerTarget = cust;
          }
          toolCalls.push({ name: 'delete_transaction', args: { id: undoneTx.id, customer: cust } });
          executionResults.push({ action: act, success: true, undoneTx });
        } else {
          executionResults.push({ action: act, success: false });
        }
      } else if (act === 'END_CONVERSATION') {
        toolCalls.push({ name: 'end_conversation', args: {} });
        executionResults.push({ action: act, success: true });
      } else if (act === 'ADD_TO_BILL') {
        const rawItems = params.items || (params.productName ? [{ name: params.productName, qty: params.quantity || 1 }] : []);
        const resolvedItems = rawItems.map((it: any) => {
          const match = matchProductInCatalogue(it.name, products);
          const p = match?.product;
          return {
            productId: p?.id,
            name: p ? p.name : it.name,
            qty: it.qty || 1,
            price: p ? p.sellPrice : (it.price || 100),
            availableStock: p ? p.stockQty : 99,
          };
        });

        toolCalls.push({
          name: 'add_to_bill',
          args: {
            items: resolvedItems,
            customerName: params.customerName || context?.activeCustomer?.name || null,
          },
        });
        executionResults.push({ action: act, success: true, items: resolvedItems });
      } else if (act === 'UPDATE_BILL_ITEM' || act === 'UPDATE_QTY') {
        const match = matchProductInCatalogue(params.productName || params.targetProductName, products);
        const resolvedName = match ? match.product.name : (params.productName || params.targetProductName);
        const newQty = params.newQty ?? params.quantity;
        const deltaQty = params.deltaQty;
        toolCalls.push({
          name: 'update_bill_qty',
          args: {
            targetProductName: resolvedName,
            newQty,
            deltaQty,
          },
        });
        executionResults.push({ action: act, success: true, targetProductName: resolvedName, newQty, deltaQty });
      } else if (act === 'REMOVE_FROM_BILL' || act === 'REMOVE_ITEM') {
        const match = matchProductInCatalogue(params.productName || params.targetProductName, products);
        const resolvedName = match ? match.product.name : (params.productName || params.targetProductName);
        const removeQty = params.removeQty;
        const removeAll = params.removeAll || !removeQty;
        toolCalls.push({
          name: 'remove_from_bill',
          args: {
            targetProductName: resolvedName,
            removeQty,
            removeAll,
          },
        });
        executionResults.push({
          action: act,
          success: true,
          targetProductName: resolvedName,
          removeQty,
          removeAll,
        });
      } else if (act === 'CLEAR_BILL') {
        toolCalls.push({ name: 'clear_bill', args: {} });
        executionResults.push({ action: act, success: true });
      }
    } catch (e: any) {
      console.warn(`[ExecutionEngine] Action ${act} failed:`, e);
      executionResults.push({ action: act, success: false, error: e.message });
    }
  }

  // For financial transaction intents (ADD_RECEIVABLE, RECORD_PAYMENT_RECEIVED, ADD_PAYABLE,
  // ADD_PAYMENT_GIVEN), our executeIntent() already computed a truthful reply with correct
  // positive amounts via getBalanceDisplayInfo. Use it directly — do NOT let Gemini's
  // generateNaturalResponse override it, as Gemini can produce raw negative numbers (e.g. ₹-750).
  const isFinancialTransactionIntent =
    primaryIntentStr === 'ADD_RECEIVABLE' ||
    primaryIntentStr === 'RECORD_PAYMENT_RECEIVED' ||
    primaryIntentStr === 'ADD_PAYABLE' ||
    primaryIntentStr === 'ADD_PAYMENT_GIVEN' ||
    primaryIntentStr === 'ADD_TO_BILL' ||
    primaryIntentStr === 'CREATE_SALE';

  const truthy = generateTruthfulResponse(plan, executionResults, userLang, activeCustomerTarget);

  const reply = isFinancialTransactionIntent
    ? truthy || (await planner.generateNaturalResponse({
        userUtterance: rawMessage,
        plan,
        executionResults,
        activeCustomer: activeCustomerTarget,
        userLang,
      }))
    : (await planner.generateNaturalResponse({
        userUtterance: rawMessage,
        plan,
        executionResults,
        activeCustomer: activeCustomerTarget,
        userLang,
      })) || truthy;

  return res.json({
    reply,
    plan,
    structuredInterpretation: interp,
    requiresConfirmation: false,
    executionResults,
    updatedCustomer: activeCustomerTarget,
    toolCall: toolCalls[0],
    toolCalls,
    updatedContext: {
      activeCustomer: activeCustomerTarget ? {
        id: activeCustomerTarget.id,
        name: activeCustomerTarget.name,
        phone: activeCustomerTarget.phone,
        balance: activeCustomerTarget.balance,
      } : context?.activeCustomer,
      pendingConfirmation: null as any,
      pendingClarification: undefined,
      lastAction: plan.primaryIntent,
      detectedLanguage: userLang,
    },
  });
});

// Sarvam AI Real-time Streaming Speech-to-Text WebSocket Bridge
const sarvamWss = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  const pathname = request.url ? new URL(request.url, `http://${request.headers.host || 'localhost'}`).pathname : '';
  if (pathname === '/api/voice/sarvam-ws' || pathname === '/api/voice/live-ws') {
    sarvamWss.handleUpgrade(request, socket, head, (ws) => {
      sarvamWss.emit('connection', ws, request);
    });
  }
});

sarvamWss.on('connection', (clientWs, request) => {
  const sarvamKey = process.env.SARVAM_API_KEY;
  if (!sarvamKey) {
    console.error('[SarvamWS] Sarvam voice service is not configured');
    clientWs.send(JSON.stringify({ type: 'error', error: 'Live voice transcription is unavailable. You can continue using manual billing.' }));
    clientWs.close(1008, 'Voice service unavailable');
    return;
  }

  // Parse language code from query parameter (defaults to 'auto' for Hindi, Indian English, and Hinglish)
  let langCode = 'auto';
  try {
    const reqUrl = new URL(request.url || '', `http://${request.headers.host || 'localhost'}`);
    const param = reqUrl.searchParams.get('language_code');
    if (param) langCode = param;
  } catch {}

  console.log(`[SarvamWS] Client connected. Connecting to Sarvam real-time STT (language_code: ${langCode})...`);

  const sarvamUrl = `wss://api.sarvam.ai/speech-to-text-realtime/ws?language_code=${encodeURIComponent(langCode)}&model=saaras:v4&encoding=linear16&sample_rate=16000`;

  let sarvamWs: WebSocket | null = null;
  const audioQueue: string[] = [];
  let isSarvamOpen = false;
  let fullAccumulatedTranscript = '';

  try {
    sarvamWs = new WebSocket(sarvamUrl, {
      headers: {
        'api-subscription-key': sarvamKey,
      },
    });

    sarvamWs.on('open', () => {
      isSarvamOpen = true;
      console.log('[SarvamWS] Connected to official Sarvam AI real-time streaming endpoint');
      clientWs.send(JSON.stringify({ type: 'ready' }));

      // Flush queued client audio
      while (audioQueue.length > 0 && sarvamWs?.readyState === WebSocket.OPEN) {
        const chunk = audioQueue.shift();
        if (chunk) {
          sarvamWs.send(JSON.stringify({
            event: 'audio_input',
            audio: chunk,
          }));
        }
      }
    });

    sarvamWs.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.event === 'transcript.partial') {
          // Real-time live transcript while user is speaking
          const partial = (msg.text || '').trim();
          const liveText = (fullAccumulatedTranscript ? fullAccumulatedTranscript + ' ' : '') + partial;
          clientWs.send(JSON.stringify({
            type: 'interim',
            text: partial,
            fullText: liveText.trim(),
          }));
        } else if (msg.event === 'transcript.final') {
          const seg = (msg.text || '').trim();
          if (seg) {
            fullAccumulatedTranscript = (fullAccumulatedTranscript ? fullAccumulatedTranscript + ' ' : '') + seg;
            fullAccumulatedTranscript = fullAccumulatedTranscript.trim();
          }
          clientWs.send(JSON.stringify({
            type: 'final_segment',
            text: seg,
            fullTranscript: fullAccumulatedTranscript,
            language_code: msg.language_code,
          }));
        } else if (msg.event === 'session.begin') {
          console.log('[SarvamWS] Session started successfully:', msg.request_id);
          clientWs.send(JSON.stringify({ type: 'session_begin', config: msg.config }));
        } else if (msg.event === 'error') {
          console.warn('[SarvamWS] Sarvam error frame:', msg.message || msg);
          clientWs.send(JSON.stringify({ type: 'error', error: msg.message || 'Sarvam error' }));
        }
      } catch (err: any) {
        console.warn('[SarvamWS] Error parsing message from Sarvam:', err.message);
      }
    });

    sarvamWs.on('error', (err) => {
      console.error('[SarvamWS] Error on Sarvam WebSocket:', err.message);
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({ type: 'error', error: err.message }));
      }
    });

    sarvamWs.on('close', (code, reason) => {
      console.log(`[SarvamWS] Sarvam WebSocket closed: ${code} ${reason?.toString() || ''}`);
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({
          type: 'closed',
          fullTranscript: fullAccumulatedTranscript,
        }));
      }
    });
  } catch (initErr: any) {
    console.error('[SarvamWS] Could not initialize Sarvam connection:', initErr);
    clientWs.send(JSON.stringify({ type: 'error', error: initErr.message }));
    return;
  }

  let chunksForwarded = 0;

  // Handle client messages
  clientWs.on('message', (data) => {
    try {
      const parsed = JSON.parse(data.toString());
      if (parsed.type === 'audio' && parsed.audio) {
        chunksForwarded++;
        if (chunksForwarded === 1 || chunksForwarded % 10 === 0) {
          console.log(`[SarvamWS] Forwarding audio stream (chunk #${chunksForwarded}, ${parsed.audio.length} b64 chars)...`);
        }
        if (isSarvamOpen && sarvamWs && sarvamWs.readyState === WebSocket.OPEN) {
          sarvamWs.send(JSON.stringify({
            event: 'audio_input',
            audio: parsed.audio,
          }));
        } else {
          // Queue while connection opens
          if (audioQueue.length < 50) {
            audioQueue.push(parsed.audio);
          }
        }
      } else if (parsed.type === 'ping') {
        clientWs.send(JSON.stringify({ type: 'pong' }));
      } else if (parsed.type === 'flush') {
        console.log(`[SarvamWS] Client requested flush (total chunks: ${chunksForwarded})`);
      } else if (parsed.type === 'stop') {
        console.log(`[SarvamWS] Client requested stop (total chunks: ${chunksForwarded})`);
        setTimeout(() => {
          if (sarvamWs && sarvamWs.readyState === WebSocket.OPEN) {
            try { sarvamWs.close(); } catch {}
          }
        }, 300);
      }
    } catch (err: any) {
      console.warn('[SarvamWS] Error handling client message:', err.message);
    }
  });

  clientWs.on('close', () => {
    console.log('[SarvamWS] Client disconnected');
    if (sarvamWs && sarvamWs.readyState === WebSocket.OPEN) {
      sarvamWs.close();
    }
  });
});

// Vite Middleware for Development / Static serving for Production
async function setupServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  server.listen(Number(port), '0.0.0.0', () => {
    console.log(`[NotiBook] Server listening on http://0.0.0.0:${port}`);
  });
}

setupServer().catch((err) => {
  console.error('[NotiBook] Failed to start server:', err);
});
