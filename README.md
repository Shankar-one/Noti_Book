# NotiBook - AI-Powered Retail Business Assistant & Smart Khata

> **Smarter Business. All in One Place.**  
> An intelligent, multilingual digital ledger, voice-powered billing, and inventory management workspace designed for retail merchants and shopkeepers.

---

## 1. Introduction

**NotiBook** is an AI-first merchant operating system that modernizes traditional retail and kirana store bookkeeping. By combining real-time multilingual voice command processing (Hindi, Indian English, Hinglish) with instant billing, stock tracking, and customer credit (Khata) management, NotiBook empowers small and medium business owners to manage daily transactions effortlessly without tedious typing or navigating complex accounting menus.

---

## 2. Problem Statement

Small retail merchants and shopkeepers in India face several friction points:

1. **Slow Billing & Queues:** Manual entry of customer names, products, prices, and quantities during peak hours creates long checkout queues.
2. **Khata (Credit) Tracking Errors:** Paper ledger notebooks are prone to miscalculations, damage, and lost customer payment records.
3. **Language Barriers in Tech:** Most ERP and POS systems enforce English-only keyboards and rigid workflows, alienating tier-2 and tier-3 shopkeepers who communicate comfortably in spoken Hindi or Hinglish.
4. **Catalogue Ingestion Overhead:** Adding dozens or hundreds of supplier products manually into a POS takes hours of data entry.

**The NotiBook Solution:**
A unified, responsive workspace where merchants can speak naturally:
> *"Create a bill for Rahul: two notebooks, three blue pens, and five pencils"*
> *"Add ₹500 receivable from Sunita Patel"*
> *"Sharma ji paid ₹2,500 via UPI"*

NotiBook translates conversational voice directly into atomic ledger adjustments, inventory updates, and printable thermal invoices in real time.

---

## 3. Main Features

- 🎙️ **Jarvis Real-Time Voice Billing & Assistant:**
  - High-performance streaming speech-to-text powered by **Sarvam AI (`saaras:v4`)** over native WebSockets.
  - Natural multilingual understanding across **Hindi, Indian English, and Hinglish**.
  - Intelligent entity extraction (quantities, product names, customer names, payment methods).
  - Voice-controlled live screen navigation (Billing, Customers, Passbook, Stock).
  - Explicit human-in-the-loop confirmation before financial mutations.

- 🧾 **Fast POS Billing & Thermal Invoices:**
  - Fast search and 1-click addition of catalogue products.
  - Multi-payment support: Cash, UPI, Split, and Credit (Khata).
  - Thermal receipt generation (58mm and 80mm formats) with instant printable preview.
  - Atomic stock validation: Prevents selling out-of-stock items and warns on low stock.
  - Sales returns and invoice cancellations with automated inventory restocking.

- 👥 **Customer Khata (Digital Ledger):**
  - Instant tracking of receivables (*You Receive*) and payables (*You Owe*).
  - Customer transaction history, balance settlement, and credit limit alerts.
  - 1-Click WhatsApp payment reminders with pre-filled payment request templates.

- 📦 **Catalogue & Inventory Management:**
  - Fast PDF Catalogue parsing: Upload wholesale supplier price lists or invoices.
  - Clean vs. Populated display states: Review new imports in a temporary preview before committing.
  - Stock movement audit logs (Purchase, Sale, Return, Adjustment).
  - Low-stock visual thresholds and quick stock adjustments.

- 📊 **Executive Home Dashboard:**
  - Real-time financial metrics: Today's sales, customer count, receivables, payables, and net profit.
  - Quick action shortcuts for busy counter operations.

---

## 4. Tech Stack & Integrations

| Layer | Technology | Details |
|---|---|---|
| **Frontend** | React 19, TypeScript, Vite 8 | Ultra-fast single page application with modern hooks |
| **Styling** | Tailwind CSS 4, Lucide Icons | Clean, responsive design optimized for desktop and mobile POS |
| **Backend** | Express, Node.js / Bun, tsx | RESTful API endpoints and WebSocket connection proxy |
| **Speech-to-Text** | Sarvam AI (`saaras:v4`) | Real-time multilingual audio streaming over WebSockets |
| **Action Planner** | Google Gemini 2.5 Flash | Semantic action planning, reasoning, and catalogue matching |
| **Database** | Supabase (PostgreSQL) | Cloud persistent store with in-memory / localStorage offline fallback |
| **PDF Extraction** | pdf-parse / Gemini Vision | Dual-engine document and catalogue table ingestion |

---

## 5. System Requirements

- **Node.js**: v20.0.0 or higher (or **Bun** v1.0.0 or higher)
- **Package Manager**: `npm` or `bun`
- **Docker** (optional): Docker Desktop or Docker Engine with Docker Compose v2+
- **Modern Browser**: Chrome, Edge, Safari, or Firefox with microphone access enabled for voice features.

---

## 6. How to Run Using Docker

The repository includes a production-ready `Dockerfile` and `docker-compose.yml`.

1. **Clone the repository:**
   ```bash
   git clone https://github.com/Shankar-one/Noti_Book.git
   cd Noti_Book
   ```

2. **Start the container:**
   ```bash
   docker compose up --build
   ```

3. **Open the application:**
   Navigate to [http://localhost:3000](http://localhost:3000) in your web browser.

---

## 7. How to Run Locally

### Option A: Using Bun (Recommended)

1. **Install dependencies:**
   ```bash
   bun install
   ```

2. **Start the development server:**
   ```bash
   bun run dev
   ```

3. **Open the application:**
   Navigate to [http://localhost:3000](http://localhost:3000).

---

### Option B: Using Node.js & npm

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Start the development server:**
   ```bash
   npm run dev
   ```

3. **Open the application:**
   Navigate to [http://localhost:3000](http://localhost:3000).

---

## 8. Environment Variable Configuration

NotiBook is configured to run out-of-the-box in **Zero-Config Offline Demo Mode**.

To enable cloud persistence or live voice streaming, create a `.env` file in the root directory:

```bash
cp .env.example .env
```

Edit `.env` with your API keys:

```env
PORT=3000
NODE_ENV=development

# Google Gemini API Key (Optional: for natural language planning)
GEMINI_API_KEY=your_gemini_api_key_here

# Sarvam AI API Key (Optional: for real-time speech recognition)
SARVAM_API_KEY=your_sarvam_api_key_here

# Supabase Database (Optional: for cloud persistence)
VITE_SUPABASE_URL=https://your-project-id.supabase.co
VITE_SUPABASE_ANON_KEY=your_supabase_publishable_anon_key_here
```

> **Note:** `.env` and local credential files are strictly ignored by `.gitignore` to prevent leaking private secrets.

---

## 9. Prototype Demo Credentials

For hackathon evaluation and demonstration:

| Field | Value |
|---|---|
| **Username** | `demo` |
| **Password** | `demo123` |

Entering these credentials provides instant access to the full merchant workspace, seeded with realistic retail products, customer records, and ledger transactions.

---

## 10. Graceful Fallbacks & Offline Capability

- **Missing Sarvam AI Key:** If `SARVAM_API_KEY` is not provided, the voice assistant gracefully notifies the user in the UI without crashing the application.
- **Missing Gemini API Key:** The system automatically falls back to deterministic rule-based semantic action planning and keyword parsing.
- **Missing Supabase Configuration:** The application automatically utilizes its integrated in-memory / localStorage database engine with full offline functionality.
- **Hardware Agnostic:** Responsive layout designed for counter tablets, POS monitors, laptops, and smartphones.

---

## 11. License

Apache-2.0 License. Designed for hackathon submission and demonstration.
