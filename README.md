# Telegram Expense Recorder

Log expenses from Telegram. Send a receipt photo, a bank or e-wallet screenshot, or a one-line text like `50000 lunch`. The bot extracts the fields, asks you to confirm, then saves to Firestore and mirrors the row to Google Sheets.

**Stack:** Telegram Bot API, Cloudflare Worker, Google Apps Script, Gemini API, Firestore, Google Sheets.

**Defaults:** IDR currency, `Asia/Jakarta` timezone, Gemini model set in `CFG.model` (currently `gemini-3.5-flash-lite`).

## Architecture

```mermaid
flowchart LR
    U["User (Telegram app)"] -->|"text or image"| TG["Telegram Bot API"]
    TG -->|"webhook + X-Telegram-Bot-Api-Secret-Token"| CW["Cloudflare Worker<br/>worker.js"]
    CW -->|"POST {secret, update}"| GAS["Apps Script Web App<br/>Code.gs"]

    subgraph GOOGLE["Google"]
        GAS -->|"image bytes + prompt"| GEM["Gemini API"]
        GAS -->|"REST + OAuth (IAM)"| FS[("Firestore<br/>source of truth")]
        GAS -->|"SpreadsheetApp upsert"| GS["Google Sheets<br/>Expenses tab"]
    end

    GAS -->|"getFile / sendMessage"| TG
    TG -->|"confirmation buttons, reports"| U
```

Two shared secrets guard the path. Telegram proves itself to the Worker with the webhook secret token. The Worker proves itself to Apps Script with `INTERNAL_SECRET`. Apps Script then checks the sender's numeric Telegram ID against `ALLOWED_TELEGRAM_IDS`.

### Receipt flow

```mermaid
sequenceDiagram
    actor U as User
    participant T as Telegram
    participant W as Worker
    participant A as Apps Script
    participant G as Gemini
    participant F as Firestore
    participant S as Sheets

    U->>T: Send receipt photo
    T->>W: Webhook update
    W->>A: POST secret + update
    A->>T: getFile, download image
    A->>G: Image + extraction prompt
    G-->>A: JSON (amount, merchant, category...)
    A->>F: Write pending/current (15 min expiry)
    A->>T: Review card with Confirm / Edit / Cancel
    U->>T: Tap Confirm
    T->>W: callback_query
    W->>A: POST secret + update
    A->>F: Write expenses/tg_{update_id}
    A->>S: Upsert row by Expense ID
    A->>F: Delete pending/current
    A->>T: "Saved" message
```

## Behavior

- Receipt images are downloaded temporarily by Apps Script, sent to Gemini, and never stored in Drive or Firestore.
- Nothing is written until you tap Confirm.
- Firestore is the source of truth. Google Sheets is a reporting mirror. If the Sheets sync fails, the expense is still saved and the bot tells you so.
- The expense document ID is `tg_{telegram_update_id}`, so repeated confirm taps update the same document instead of creating duplicates. Sheet rows are upserted by Expense ID for the same reason.
- Pending items expire after 15 minutes.
- Incoming transfers are not recorded as expenses. The Gemini prompt is instructed to flag direction and status, and to return `null` instead of guessing.

## Repository layout

```text
.
├── apps-script/
│   ├── Code.gs
│   └── appsscript.json
├── worker/
│   └── worker.js
├── .gitignore
└── README.md
```

## Setup

### 1. Google Cloud and Firestore

1. Create a Google Cloud project and note the Project ID.
2. In Firebase Console, add the same project and create a Cloud Firestore database in Native mode.
3. Pick the location carefully. It cannot be changed later. `asia-southeast1` (Singapore) is a reasonable latency choice for Indonesia if offered.
4. Keep the project on the Spark plan if you want a hard no-billing posture. Do not attach a billing account.
5. In Google Cloud Console, enable the Cloud Firestore API.
6. Grant the Apps Script owner's Google account `roles/datastore.user` at project level. Do not grant Owner or Editor to make it work.

### 2. Telegram bot

1. Message `@BotFather`, run `/newbot`, and copy the bot token.
2. Keep the token out of source code and out of Git.
3. Find your numeric Telegram user ID (not your username) using a trusted user-ID bot, or temporarily log `message.from.id` while testing.

### 3. Gemini API key

1. Create a key in Google AI Studio.
2. Confirm the model in `CFG.model` is enabled for your key and free tier in your region. Models get retired, so check before deploying.
3. Free-tier content may be used by Google to improve its products. Do not send receipts containing information you are not comfortable with Google processing.

### 4. Google Sheet

1. Create a Google Sheet with the same Google account that owns the Apps Script project.
2. Copy the spreadsheet ID from the URL (`/spreadsheets/d/<ID>/edit`).
3. The `Expenses` tab and its 12 columns are created automatically on first sync. If the header layout changes in a later version, existing rows are migrated by header name.

### 5. Apps Script

1. Go to `https://script.google.com` and create a standalone project.
2. Replace the default `Code.gs` with `apps-script/Code.gs`.
3. Open Project Settings, enable "Show appsscript.json manifest file", and replace its contents with `apps-script/appsscript.json`.
4. In Project Settings, add these Script Properties:

| Property | Value |
|---|---|
| `FIRESTORE_PROJECT_ID` | Google Cloud project ID |
| `TELEGRAM_BOT_TOKEN` | BotFather token |
| `GEMINI_API_KEY` | AI Studio key |
| `GOOGLE_SHEET_ID` | Spreadsheet ID from step 4 |
| `INTERNAL_SECRET` | Random string, at least 32 characters |
| `ALLOWED_TELEGRAM_IDS` | Your numeric Telegram ID (comma-separated for more users) |

5. Run `testFirestoreConnection` once and authorize the scopes. Expect `Firestore connection OK`.
6. Run `testGoogleSheetConnection`. Expect `Google Sheets connection OK`.
7. Deploy, New deployment, type Web app. Execute as **Me**, access **Anyone**. Copy the `/exec` URL.

The `/exec` URL is protected only by `INTERNAL_SECRET`, which the Worker injects. Do not share the URL.

After any later code change, publish a new version via Deploy, Manage deployments, Edit, New version. Otherwise `/exec` keeps serving the old code.

### 6. Cloudflare Worker

1. In Cloudflare Dashboard, go to Workers & Pages, Create, Worker.
2. Paste `worker/worker.js` and deploy.
3. Add these variables as secrets:

| Variable | Value |
|---|---|
| `APPS_SCRIPT_URL` | Apps Script `/exec` URL |
| `TELEGRAM_WEBHOOK_SECRET` | Second random string, characters `A-Z a-z 0-9 _ -` only |
| `INTERNAL_SECRET` | Identical to the Apps Script property |

4. Copy the Worker's HTTPS URL. That is your webhook URL.

### 7. Register the Telegram webhook

```bash
curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://<YOUR_WORKER>.workers.dev","secret_token":"<TELEGRAM_WEBHOOK_SECRET>","allowed_updates":["message","callback_query"],"drop_pending_updates":true}'
```

Expected: `{"ok":true,"result":true,...}`. To inspect the webhook later, call `getWebhookInfo` on the same base URL.

### 8. Test

1. Send `/start` to the bot.
2. Send `50000 lunch`, confirm, then send `/today`.
3. Send a receipt image. Check the extracted fields, edit if needed, then confirm.
4. Check Firestore: `users/{your_id}/expenses`. Check the `Expenses` tab in your sheet.
5. Test Cancel and verify no expense document or sheet row is created.

## Commands

| Command | Action |
|---|---|
| `/start`, `/help` | Show help |
| `/today`, `/week`, `/month` | Spending report |
| `/cancel` | Discard the pending expense |
| `50000 lunch` | Manual entry |
| `EDIT AMOUNT 75000` | Edit the pending expense |
| `EDIT CATEGORY Shopping` | |
| `EDIT SUBCATEGORY Clothing` | |
| `EDIT MERCHANT Store name` | |
| `EDIT DATE 2026-11-28` | |
| `EDIT PAYMENT QRIS` | |
| `EDIT BANK BCA` | |

Categories, subcategories, payment methods, and banks are defined in `CFG` at the top of `Code.gs`.

## Data model

Firestore:

```text
users/{telegram_user_id}
users/{telegram_user_id}/pending/current
users/{telegram_user_id}/expenses/tg_{telegram_update_id}
```

Google Sheets, tab `Expenses`:

```text
Expense ID | Transaction Date | Transaction Time | Merchant | Amount | Category |
Subcategory | Payment Method | Bank / Provider | Expense Type | Description | Source
```

`Expense Type` is reserved and currently left empty. `Source` is `receipt` or `text`.

## Operations

If a Sheets sync fails, the expense is already in Firestore. Re-run it manually from the Apps Script editor with `retrySheetSync_(uid, expenseId)`.

## Limitations and hardening

- **Failure visibility.** The Worker waits for Apps Script and returns 502 to Telegram on an HTTP failure, which triggers a Telegram retry. But `doPost` catches application errors and returns HTTP 200 with `{ok:false}`, and the Worker only logs that body. App-level failures are visible in logs, not to Telegram. There is no queue or dead-letter mechanism.
- **Latency.** Receipt extraction (download, Gemini call, Firestore write) runs inside the webhook request. Slow Gemini responses can approach Telegram's webhook timeout and cause retries.
- **Quotas.** Apps Script limits executions to 6 minutes and caps daily URL Fetch calls. Cloudflare and Gemini free-tier limits can change.
- **File size.** The bot rejects images over 19 MB (Telegram's `getFile` limit is 20 MB).
- **Model availability.** Free-tier access and rate limits depend on model, region, and account.
- **IAM is the security boundary.** Firestore REST calls authenticate through Google OAuth and bypass Firestore Security Rules.
- **Privacy.** No receipt image is stored by this app, but Telegram and Google process it in transit and during inference.
- **Not implemented:** budgets, recurring transactions, exports, multi-currency conversion, web dashboard.

## Security notes for the repository

- All credentials live in Script Properties and Cloudflare secrets. None belong in the repo.
- If a token or key is ever committed, rotate it immediately. Removing it in a later commit does not remove it from history.
- `appsscript.json` grants broad scopes (Sheets, Firestore, external requests). Review before reuse.

[![Sandi Utomo](https://img.shields.io/badge/Made%20by-Sandi%20Utomo%20😎-5A6AE8?style=flat-square&logo=github&logoColor=white)](https://github.com/sandiutomo)
[![Sandi Utomo](https://img.shields.io/badge/LinkedIn-Sandi%20Utomo-0A66C2?style=flat-square&logo=linkedin&logoColor=white)](https://www.linkedin.com/in/sandiutomo/)
