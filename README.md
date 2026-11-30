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

## 6. Production deployment (voice billing)

Voice billing is a full-stack feature: the browser captures microphone audio, this Express server proxies the realtime WebSocket to Sarvam AI, and the server sends the final transcript to Gemini for billing-intent extraction. Deploy the included Docker image to a platform that supports long-lived WebSockets and HTTPS (for example, a Docker service on Render, Railway, Fly.io, ECS, Cloud Run with WebSockets enabled, or your own reverse proxy).

Do **not** deploy this repository as a Vercel static site for voice billing. The included Express server and `/api/voice/sarvam-ws` WebSocket bridge must run with the frontend on the same public origin. Static-only/serverless deployments will not provide that bridge.

### Required hosting-platform secrets

Configure these as server-side environment variables in the hosting dashboard. Do not prefix them with `VITE_`, do not commit them, and do not add them to browser storage:

| Variable | Required for | Notes |
|---|---|---|
| `SARVAM_API_KEY` | Sarvam realtime STT, recorded-audio STT, and Sarvam TTS | Private server secret from Sarvam AI. |
| `GEMINI_API_KEY` | Gemini billing-intent extraction and AI fallbacks | Private server secret from Google AI Studio. |
| `NODE_ENV=production` | Production server | Required for static asset serving from `dist`. |
| `PORT` | Hosting platform listener | Most platforms inject this; default is `3000`. |
| `TRUST_PROXY=true` | HTTPS-terminating reverse proxies | Enable on managed hosts / load balancers. |
| `VOICE_MAX_AUDIO_BYTES` | Optional audio request ceiling | Defaults to `10485760` (10 MiB). |
| `CORS_ORIGINS` | Optional separate frontend origin | Comma-separated HTTPS origins. The recommended deployment is same-origin, so leave unset. |

`VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are optional Supabase browser configuration values. The Supabase anon/publishable key is not a private service-role key; never configure a Supabase service-role key in the frontend or in any `VITE_*` variable.

### Quick Evaluation with Docker (Zero API Keys Required)

Judges can run and evaluate NotiBook immediately without requiring any private API keys:

```bash
git clone https://github.com/Shankar-one/Noti_Book.git
cd Noti_Book
docker compose up --build
```

- **Application URL:** [http://localhost:3000](http://localhost:3000)
- **Health Check Endpoint:** `GET http://localhost:3000/healthz` (Returns HTTP 200 `{"status":"ok"}`)
- **Demo Credentials:** Username `demo`, Password `demo123`

The core merchant workspace, POS billing, digital ledger, customers, inventory, and thermal receipts work out-of-the-box in zero-config offline mode!

### Deploy with Docker (With Full Voice AI)

The repository includes a production-ready `Dockerfile` and `docker-compose.yml`.

1. **Clone the repository:**
   ```bash
   git clone https://github.com/Shankar-one/Noti_Book.git
   cd Noti_Book
   ```

2. **Set the required secrets in the host's secret manager** (or a local `.env` file that is never committed):

   ```env
   GEMINI_API_KEY=...
   SARVAM_API_KEY=...
   TRUST_PROXY=true
   ```

3. **Build and start the container:**
   ```bash
   docker compose up --build
   ```

4. **Configure the platform health check** to `GET /healthz`, attach a public HTTPS domain, and ensure WebSocket upgrades are enabled for `/api/voice/sarvam-ws`.

5. **Open the application:**
   Navigate to [http://localhost:3000](http://localhost:3000) in your web browser.

### Production acceptance test

After deployment, test from the public `https://` URL (not localhost):

1. Open the site in Chrome, Edge, Safari, or Firefox and allow the microphone.
2. Start Jarvis and speak a real command, such as: “Create a bill for Rahul: two notebooks.”
3. Confirm that a real transcript appears, the proposed bill is shown, and the confirmation step creates the expected invoice only after approval.
4. Temporarily remove or disable `SARVAM_API_KEY` in a non-production environment and verify the UI says live Sarvam transcription is unavailable while the normal manual billing controls still work.

Microphone capture requires HTTPS on a public website; `localhost` is the browser's development exception. The API and WebSocket use same-origin relative URLs, so do not split the frontend and backend across domains unless you also implement an authenticated API gateway that preserves WebSocket upgrades.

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

# Private backend-only Google Gemini API Key (billing-intent extraction)
GEMINI_API_KEY=your_gemini_api_key_here

# Private backend-only Sarvam AI API Key (real-time STT and TTS)
SARVAM_API_KEY=your_sarvam_api_key_here

# Required on managed HTTPS hosts that terminate TLS before Express
TRUST_PROXY=true

# Optional 10 MiB recorded-audio ceiling
VOICE_MAX_AUDIO_BYTES=10485760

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

- **Missing or unavailable Sarvam AI:** The UI clearly says live transcription is unavailable; manual billing remains available and no simulated transcript is generated.
- **Missing Gemini API Key:** The system automatically falls back to deterministic rule-based semantic action planning and keyword parsing.
- **Missing Supabase Configuration:** The application automatically utilizes its integrated in-memory / localStorage database engine with full offline functionality.
- **Hardware Agnostic:** Responsive layout designed for counter tablets, POS monitors, laptops, and smartphones.

---

## 11. License

Apache-2.0 License. Designed for hackathon submission and demonstration.
