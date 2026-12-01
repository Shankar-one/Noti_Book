# NotiBook – AI-Powered Retail Business Assistant & Smart Khata

> **Smarter Business. All in One Place.**
>
> An intelligent, multilingual, voice-powered business management platform designed to simplify billing, inventory, customer management, and digital bookkeeping for retail merchants and shopkeepers.

<p align="center">
  <a href="https://noti-book.onrender.com"><strong>🚀 LIVE DEMO</strong></a>
  &nbsp; | &nbsp;
  <a href="https://github.com/Shankar-one/Noti_Book">GitHub Repository</a>
</p>

---

## 🚀 Live Application

**Try NotiBook:** https://noti-book.onrender.com

**Demo Credentials:**

| Field | Value |
|---|---|
| Username | `demo` |
| Password | `demo123` |

The demo provides access to the merchant workspace with sample retail products, customer records, and ledger transactions.

---

## 📌 About NotiBook

NotiBook is an AI-first merchant operating system that modernizes traditional retail and kirana store bookkeeping.

It combines multilingual voice interaction, intelligent billing, inventory tracking, customer credit (Khata) management, and financial insights into one unified workspace.

Powered by **Sarvam AI** and **Google Gemini**, NotiBook allows merchants to manage everyday business operations using natural voice commands in Hindi, Indian English, and Hinglish.

Instead of navigating complicated menus or manually entering every transaction, shopkeepers can simply speak to **Jarvis**, their intelligent AI business assistant.

### Example Voice Commands

- "Create a bill for Rahul: two notebooks, three blue pens, and five pencils."
- "Add ₹500 receivable from Sunita Patel."
- "Sharma ji paid ₹2,500 via UPI."
- "Open the stock section."

NotiBook converts conversational commands into structured business actions, with confirmation before financial changes are committed.

---

## 🎯 Problem Statement

Small retail merchants and shopkeepers face several challenges:

1. **Slow Billing:** Manual product entry and calculations create delays during busy hours.
2. **Traditional Khata Management:** Paper-based ledgers are vulnerable to errors, damage, and lost records.
3. **Language Barriers:** Many existing POS systems rely heavily on English-based interfaces.
4. **Inventory Complexity:** Managing product catalogues, stock movements, and low-stock items requires time and effort.

### Our Solution

NotiBook brings billing, digital bookkeeping, inventory, customer management, and AI-powered voice automation together in one accessible platform.

---

## ✨ Key Features

### 🎙️ 1. Jarvis – AI Voice Assistant

- Real-time speech-to-text powered by Sarvam AI (`saaras:v4`).
- Multilingual voice interaction in Hindi, Indian English, and Hinglish.
- Intelligent command understanding using Google Gemini 2.5 Flash.
- Voice-controlled navigation across business modules.
- Automatic extraction of customer names, products, quantities, and payment methods.
- Human confirmation before executing financial operations.

### 🧾 2. Smart Billing & POS

- Fast product search and one-click product addition.
- Automatic bill calculations.
- Cash, UPI, Split Payment, and Credit (Khata) support.
- Printable thermal invoices in 58mm and 80mm formats.
- Stock validation and low-stock warnings.
- Sales returns and invoice cancellation with inventory updates.

### 👥 3. Customer Management & Digital Khata

- Digital customer ledger.
- Receivables (You Receive) and Payables (You Owe).
- Customer transaction history.
- Balance settlement and credit limit alerts.
- WhatsApp payment reminders.

### 📦 4. Catalogue & Inventory Management

- Product catalogue management.
- PDF catalogue and supplier invoice parsing.
- Clean and Populated display modes.
- Stock movement tracking.
- Purchase, Sale, Return, and Adjustment records.
- Low-stock indicators and quick stock adjustments.

### 📊 5. Executive Dashboard

- Today's sales.
- Customer count.
- Total receivables and payables.
- Net profit overview.
- Quick business operation shortcuts.

---

## 🛠️ Technology Stack

| Layer | Technology |
|---|---|
| Frontend | React 19, TypeScript, Vite 8 |
| Styling | Tailwind CSS 4, Lucide Icons |
| Backend | Node.js, Express |
| Speech-to-Text | Sarvam AI – Saaras v4 |
| AI Assistant | Google Gemini 2.5 Flash |
| Database | Supabase (PostgreSQL) |
| PDF Processing | pdf-parse, Gemini Vision |
| Communication | REST APIs, WebSockets |
| Deployment | Docker, Render |

---

## 🏗️ Architecture

NotiBook uses a full-stack architecture:

1. The frontend captures user interactions and microphone audio.
2. The Express backend handles API requests and the Sarvam AI WebSocket connection.
3. Sarvam AI converts speech into text.
4. Google Gemini interprets the command and extracts business actions.
5. The application presents the proposed action for user confirmation.
6. Confirmed operations update the relevant billing, customer, ledger, or inventory records.

---

## 🚀 Getting Started

### Prerequisites

- Node.js v20 or higher, or Bun v1.0 or higher.
- npm or Bun package manager.
- Docker (optional).
- A modern browser with microphone permissions for voice features.

### 1. Clone the Repository

```bash
git clone https://github.com/Shankar-one/Noti_Book.git

cd Noti_Book
```

### 2. Install Dependencies

Using Bun:

```bash
bun install
```

Or using npm:

```bash
npm install
```

### 3. Configure Environment Variables

Create your environment file:

```bash
cp .env.example .env
```

Configure the required values:

```env
PORT=3000
NODE_ENV=development

GEMINI_API_KEY=your_gemini_api_key
SARVAM_API_KEY=your_sarvam_api_key

TRUST_PROXY=true

VOICE_MAX_AUDIO_BYTES=10485760

VITE_SUPABASE_URL=your_supabase_url
VITE_SUPABASE_ANON_KEY=your_supabase_anon_key
```

**Important:** Keep private API keys on the backend. Never commit your `.env` file or expose private credentials through frontend environment variables.

### 4. Start the Development Server

Using Bun:

```bash
bun run dev
```

Or using npm:

```bash
npm run dev
```

### 5. Open the Application

```text
http://localhost:3000
```

---

## 🐳 Docker Deployment

NotiBook includes a production-ready Dockerfile and Docker Compose configuration.

### Run with Docker

```bash
git clone https://github.com/Shankar-one/Noti_Book.git

cd Noti_Book

docker compose up --build
```

Open:

```text
http://localhost:3000
```

Health check:

```text
GET /healthz
```

Expected response:

```json
{"status":"ok"}
```

### Production Deployment Requirements

For full voice functionality, deploy the frontend and Express backend together on a hosting platform supporting persistent WebSocket connections and HTTPS.

Supported deployment options include Docker-based hosting on Render, Railway, Fly.io, and suitable cloud infrastructure.

**Important:** Do not deploy this repository as a Vercel static-only site for full voice billing. The Express backend and `/api/voice/sarvam-ws` WebSocket bridge are required.

Configure these server-side environment variables:

| Variable | Purpose |
|---|---|
| `SARVAM_API_KEY` | Real-time speech recognition and voice services |
| `GEMINI_API_KEY` | AI command understanding |
| `NODE_ENV` | Production configuration |
| `PORT` | Hosting platform port |
| `TRUST_PROXY` | Reverse proxy configuration |

The hosting platform should provide HTTPS, enable WebSocket upgrades, and use `/healthz` as the health check endpoint.

---

## 🔄 Offline Mode & Graceful Fallbacks

NotiBook includes fallback functionality to support application evaluation without requiring private API credentials.

- **Sarvam AI unavailable:** Live voice transcription is reported as unavailable; manual billing remains accessible.
- **Gemini unavailable:** Deterministic rule-based command planning and keyword parsing provide fallback functionality.
- **Supabase unavailable:** The application uses its integrated local persistence fallback.
- **Docker evaluation:** Core merchant workspace features can be evaluated without API keys.

Live AI voice functionality requires valid Sarvam AI and Gemini API credentials.

---

## 🔐 Security

- Private API keys are stored on the backend.
- Environment files and local credentials are excluded through `.gitignore`.
- Financial operations require explicit user confirmation.
- Backend API and WebSocket communication use the same public origin in the recommended deployment architecture.

---

## 📋 Demo Information

**Live Website:** https://noti-book.onrender.com

**GitHub:** https://github.com/Shankar-one/Noti_Book

**Demo Username:** `demo`

**Demo Password:** `demo123`

---

## 📜 License

This project is licensed under the Apache-2.0 License.

---

<p align="center">
  **NotiBook – Making Retail Smarter, Simpler, and Voice-Powered.**
</p>
