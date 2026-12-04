/**
 * Telegram Expense Recorder
 * Telegram → Cloudflare Worker → Google Apps Script
 *          → Gemini → Firestore + Google Sheets
 */

const CFG = {
  build: '2026-12-04-alias1',
  timezone: 'Asia/Jakarta',
  currency: 'IDR',
  currencySymbol: 'Rp',
  model: 'gemini-3.5-flash-lite',

  categories: [
    'Food & Beverage', 'Transportation', 'Groceries', 'Shopping',
    'Entertainment', 'Utilities', 'Health', 'Travel', 'Education',
    'Subscriptions', 'Personal Care', 'Other'
  ],

  subcategories: {
    'Food & Beverage': [
      'Restaurant', 'Coffee', 'Fast Food',
      'Food Delivery', 'Snacks', 'Drinks'
    ],
    'Transportation': [
      'Ride-hailing', 'Fuel', 'Parking',
      'Toll', 'Public Transport', 'Vehicle Maintenance'
    ],
    'Groceries': [
      'Supermarket', 'Fresh Produce',
      'Household Supplies'
    ],
    'Shopping': [
      'Clothing', 'Electronics', 'Accessories',
      'Home & Living', 'Online Shopping'
    ],
    'Entertainment': [
      'Movies', 'Games', 'Events',
      'Hobbies'
    ],
    'Utilities': [
      'Electricity', 'Water', 'Internet',
      'Mobile', 'Gas'
    ],
    'Health': [
      'Pharmacy', 'Doctor', 'Hospital',
      'Dental', 'Fitness'
    ],
    'Travel': [
      'Flights', 'Accommodation', 'Local Transport',
      'Travel Activities'
    ],
    'Education': [
      'Courses', 'Books', 'Training',
      'Learning Subscriptions'
    ],
    'Subscriptions': [
      'Software', 'Streaming', 'Memberships',
      'Digital Services'
    ],
    'Personal Care': [
      'Haircut', 'Skincare', 'Cosmetics',
      'Personal Hygiene'
    ],
    'Other': [
      'Miscellaneous'
    ]
  },

  paymentMethods: [
    'Cash', 'Debit Card', 'Credit Card',
    'Bank Transfer', 'QRIS', 'E-Wallet', 'PayLater'
  ],

  banks: [
    'BCA', 'Blu', 'CIMB Niaga', 'UOB', 'Mandiri', 'Grab', 'GoPay', 'Other'
  ],

  maxReceiptBytes: 19 * 1024 * 1024,
  pendingMinutes: 15,

  // Diagnostics
  logKeep: 20,
  logDetailMax: 200
};

/* =========================================================
   WEBHOOK ENTRY POINTS
========================================================= */

function doPost(e) {
  let update = null;

  try {
    const envelope = JSON.parse(
      (e && e.postData && e.postData.contents) || '{}'
    );

    const expectedSecret = PropertiesService
      .getScriptProperties()
      .getProperty('INTERNAL_SECRET');

    if (!envelope.secret || envelope.secret !== expectedSecret) {
      console.error('Unauthorized webhook request');
      logEvent_('auth_fail', 'INTERNAL_SECRET mismatch between Worker and Script Properties');
      return json_({ ok: false, error: 'unauthorized' });
    }

    if (!envelope.update) {
      logEvent_('bad_request', 'envelope has no update');
      return json_({ ok: false, error: 'missing update' });
    }

    update = envelope.update;
    logEvent_('recv', describeUpdate_(update));

    handleUpdate_(update);
    return json_({ ok: true });

  } catch (err) {
    console.error(err.stack || err);
    logEvent_('error', String(err.message || err));

    if (update) notifyError_(update);

    return json_({ ok: false, error: String(err) });
  }
}

function doGet() {
  const events = getEvents_();
  const last = events.length ? events[events.length - 1].t : null;

  return json_({
    ok: true,
    service: 'telegram-expense-recorder',
    build: CFG.build,
    last_event_at: last
  });
}

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* =========================================================
   DIAGNOSTICS
   Event buffer lives in Script Properties, so it does not
   depend on Cloud Logging, Firestore or Sheets.
========================================================= */

function logEvent_(type, detail) {
  try {
    const props = PropertiesService.getScriptProperties();
    const raw = props.getProperty('DIAG_EVENTS');
    const list = raw ? JSON.parse(raw) : [];

    list.push({
      t: new Date().toISOString(),
      type: String(type),
      d: String(detail || '').slice(0, CFG.logDetailMax)
    });

    while (list.length > CFG.logKeep) list.shift();

    // Script Property values are capped near 9 KB.
    while (JSON.stringify(list).length > 8500 && list.length > 1) list.shift();

    props.setProperty('DIAG_EVENTS', JSON.stringify(list));
  } catch (e) {
    console.error('logEvent_ failed: ' + (e.stack || e));
  }
}

function getEvents_() {
  try {
    const raw = PropertiesService
      .getScriptProperties()
      .getProperty('DIAG_EVENTS');

    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function describeUpdate_(u) {
  const m = u.message || u.edited_message;

  if (m) {
    let kind = 'other';

    if (m.photo) {
      kind = 'photo';
    } else if (m.document) {
      kind = 'document';
    } else if (m.text) {
      kind = m.text.charAt(0) === '/'
        ? m.text.split(/\s/)[0].slice(0, 20)
        : 'text';
    }

    return `update ${u.update_id} ${kind} from ${m.from && m.from.id}`;
  }

  if (u.callback_query) {
    const cb = u.callback_query;
    const action = String(cb.data || '').split(':')[0];

    return `update ${u.update_id} callback ${action} from ${cb.from && cb.from.id}`;
  }

  return `update ${u.update_id} other`;
}

function notifyError_(u) {
  try {
    const m = u.message || u.edited_message;
    const cb = u.callback_query;

    const from = m ? m.from : (cb ? cb.from : null);
    const chatId = m
      ? m.chat.id
      : (cb && cb.message ? cb.message.chat.id : null);

    if (!chatId || !from || !isAllowed_(String(from.id))) return;

    tgSend_(chatId, 'Something went wrong. Send /debug for details.');
  } catch (e) {
    console.error('notifyError_ failed: ' + (e.stack || e));
  }
}

function formatEvents_() {
  const events = getEvents_().slice(-10);

  if (!events.length) return 'No events recorded yet.';

  const lines = events.map(ev => {
    const time = Utilities.formatDate(
      new Date(ev.t),
      CFG.timezone,
      'dd MMM HH:mm:ss'
    );

    return `${time}  ${ev.type}  ${ev.d}`;
  });

  return ('Build ' + CFG.build + '\nRecent events:\n\n' + lines.join('\n'))
    .slice(0, 3500);
}

function runChecks_() {
  const out = ['Build: ' + CFG.build];

  const required = [
    'TELEGRAM_BOT_TOKEN',
    'FIRESTORE_PROJECT_ID',
    'GEMINI_API_KEY',
    'GOOGLE_SHEET_ID',
    'INTERNAL_SECRET',
    'ALLOWED_TELEGRAM_IDS'
  ];

  const props = PropertiesService.getScriptProperties();
  const missing = required.filter(k => !props.getProperty(k));

  out.push(
    missing.length
      ? 'FAIL properties: missing ' + missing.join(', ')
      : 'OK properties: all ' + required.length + ' set'
  );

  function check(name, fn) {
    try {
      out.push('OK ' + name + ': ' + fn());
    } catch (e) {
      out.push('FAIL ' + name + ': ' + String(e.message || e).slice(0, 250));
    }
  }

  check('telegram getMe', function () {
    const r = telegramApi_('getMe');
    if (!r.ok) throw new Error(JSON.stringify(r));
    return '@' + r.result.username;
  });

  check('telegram webhook', function () {
    const r = telegramApi_('getWebhookInfo');
    if (!r.ok) throw new Error(JSON.stringify(r));

    const w = r.result;

    if (!w.url) throw new Error('no webhook URL registered');

    let s = 'registered, pending ' + (w.pending_update_count || 0);

    if (w.last_error_date) {
      s += ', last error ' +
        Utilities.formatDate(
          new Date(w.last_error_date * 1000),
          CFG.timezone,
          'dd MMM HH:mm:ss'
        ) +
        ': ' + w.last_error_message;
    } else {
      s += ', no delivery errors';
    }

    return s;
  });

  check('firestore', function () {
    const project = requiredProp_('FIRESTORE_PROJECT_ID');

    const r = firestoreFetch_(
      `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents:runQuery`,
      'post',
      {
        structuredQuery: {
          from: [{ collectionId: 'users' }],
          limit: 1
        }
      }
    );

    return 'reachable (' + r.length + ' row)';
  });

  check('google sheet', function () {
    const sheet = getExpenseSheet_();
    return sheet.getParent().getName() + ' / ' + sheet.getName();
  });

  check('gemini model', function () {
    const r = UrlFetchApp.fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${CFG.model}`,
      {
        method: 'get',
        headers: { 'x-goog-api-key': requiredProp_('GEMINI_API_KEY') },
        muteHttpExceptions: true
      }
    );

    if (r.getResponseCode() >= 300) {
      throw new Error(
        'HTTP ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 150)
      );
    }

    return CFG.model + ' available';
  });

  return out;
}

// Run from the Apps Script editor. Output appears in the execution log.
function runHealthCheck() {
  Logger.log(runChecks_().join('\n'));
}

// Run from the Apps Script editor to print the event buffer.
function showEvents() {
  Logger.log(formatEvents_());
}

/* =========================================================
   TELEGRAM UPDATE HANDLER
========================================================= */
function handleUpdate_(u) {
  const msg = u.message || u.edited_message;

  if (msg) {
    const userId = String(msg.from && msg.from.id || '');

    if (!isAllowed_(userId)) {
      console.warn('Unauthorized Telegram user: ' + userId);
      logEvent_('unauthorized_user', 'Telegram user ' + userId + ' is not in ALLOWED_TELEGRAM_IDS');
      return;
    }

    ensureUser_(userId, msg.from);

    const isImageDocument = msg.document && (
      /^image\//i.test(msg.document.mime_type || '') ||
      /\.(jpg|jpeg|png|gif|webp)$/i.test(msg.document.file_name || '')
    );

    if (msg.photo || isImageDocument) {
      const file = msg.photo
        ? msg.photo[msg.photo.length - 1]
        : msg.document;

      if (file.file_size && file.file_size > CFG.maxReceiptBytes) {
        return tgSend_(
          msg.chat.id,
          'Image is too large. Please send an image under 19 MB.'
        );
      }

      try {
        const extracted = extractReceipt_(file.file_id);

        savePendingAndAsk_(
          userId,
          msg.chat.id,
          extracted,
          u.update_id,
          msg.message_id,
          'receipt'
        );

      } catch (err) {
        console.error('Receipt processing failed: ' + (err.stack || err));
        logEvent_('receipt_fail', String(err.message || err));

        tgSend_(
          msg.chat.id,
          'I could not process that receipt. ' +
          String(err.message || err).slice(0, 300) +
          '\n\nYou can enter it manually, for example: `50000 lunch`.'
        );
      }

      return;
    }

    if (msg.text) {
      handleText_(
        userId,
        msg.chat.id,
        msg.text,
        u.update_id,
        msg.message_id
      );
    }

    return;
  }

  const cb = u.callback_query;

  if (cb) {
    const userId = String(cb.from && cb.from.id || '');

    if (!isAllowed_(userId)) {
      logEvent_('unauthorized_user', 'Telegram user ' + userId + ' is not in ALLOWED_TELEGRAM_IDS');
      return;
    }

    tgAnswerCallback_(cb.id);

    const parts = String(cb.data || '').split(':');
    const action = parts[0];

    if (action === 'confirm') {
      confirmPending_(userId, cb.message.chat.id, parts[1]);

    } else if (action === 'cancel') {
      cancelPending_(userId, cb.message.chat.id, parts[1]);

    } else if (action === 'edit') {
      tgSend_(
        cb.message.chat.id,
        'Reply with one of these commands, then confirm again:\n\n' +
        'EDIT AMOUNT 75000\n' +
        'EDIT CATEGORY Shopping\n' +
        'EDIT SUBCATEGORY Clothing\n' +
        'EDIT MERCHANT Kopi Kenangan\n' +
        'EDIT DATE 2026-11-28\n' +
        'EDIT PAYMENT QRIS\n' +
        'EDIT BANK BCA'
      );
    }
  }
}

/* =========================================================
   USER MANAGEMENT
========================================================= */
function isAllowed_(userId) {
  const raw = PropertiesService
    .getScriptProperties()
    .getProperty('ALLOWED_TELEGRAM_IDS') || '';

  return raw.split(',').map(s => s.trim()).filter(Boolean).includes(userId);
}

function ensureUser_(uid, from) {
  const path = `users/${uid}`;

  if (!fsGet_(path)) {
    fsPatch_(path, {
      telegram_user_id: uid,
      first_name: from.first_name || '',
      currency: CFG.currency,
      timezone: CFG.timezone,
      created_at: new Date().toISOString()
    });
  }
}

/* =========================================================
   TEXT COMMANDS AND MANUAL EXPENSES
========================================================= */
function handleText_(uid, chatId, text, updateId, messageId) {
  const t = text.trim();

  if (/^\/(start|help)\b/i.test(t)) {
    return tgSend_(chatId, helpText_());
  }

  if (/^\/ping\b/i.test(t)) {
    return tgSend_(chatId, runChecks_().join('\n'));
  }

  if (/^\/debug\b/i.test(t)) {
    return tgSend_(chatId, formatEvents_());
  }

  if (/^\/cancel\b/i.test(t) || /^cancel$/i.test(t)) {
    return cancelPending_(uid, chatId);
  }

  if (/^\/today\b/i.test(t) || /^today$/i.test(t)) {
    return report_(uid, chatId, 'today');
  }

  if (/^\/week\b/i.test(t) || /^week$/i.test(t)) {
    return report_(uid, chatId, 'week');
  }

  if (/^\/month\b/i.test(t) || /^month$/i.test(t)) {
    return report_(uid, chatId, 'month');
  }

  if (/^edit\s+/i.test(t)) {
    return editPending_(uid, chatId, t);
  }

  const match = t.match(/^\s*(?:rp\s*)?([\d][\d.,]*)\s+(.+)$/i);

  if (!match) {
    return tgSend_(
      chatId,
      'Send a receipt photo, or enter an expense like:\n\n' +
      '`50000 lunch`\n\nUse /help to see commands.'
    );
  }

  const amount = parseAmount_(match[1]);

  if (!(amount > 0)) {
    return tgSend_(chatId, 'I could not read the amount. Example: `50000 lunch`');
  }

  const desc = match[2].trim();
  const category = guessCategory_(desc);

  const data = {
    merchant: null,
    transaction_date: new Date().toISOString(),
    amount: amount,
    currency: CFG.currency,
    category: category,
    subcategory: guessSubcategory_(category, desc),
    payment_method: detectManualPaymentMethod_(desc),
    bank: detectManualBank_(desc),
    description: desc,
    confidence: 0.8
  };

  savePendingAndAsk_(uid, chatId, data, updateId, messageId, 'text');
}

/* =========================================================
   RECEIPT OCR — GEMINI
========================================================= */
function extractReceipt_(fileId) {
  const token = requiredProp_('TELEGRAM_BOT_TOKEN');

  const fileMeta = telegramApi_('getFile', { file_id: fileId });

  if (!fileMeta.ok || !fileMeta.result || !fileMeta.result.file_path) {
    throw new Error('Telegram getFile failed');
  }

  const filePath = fileMeta.result.file_path;
  const url = `https://api.telegram.org/file/bot${token}/${filePath}`;

  const imageResp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });

  if (imageResp.getResponseCode() !== 200) {
    throw new Error('Could not download receipt image');
  }

  const bytes = imageResp.getBlob().getBytes();

  if (!bytes.length) throw new Error('Downloaded receipt image is empty');
  if (bytes.length > CFG.maxReceiptBytes) throw new Error('Image exceeds processing limit');

  const mime = detectImageMime_(bytes, filePath);

  if (!mime) {
    throw new Error('Unsupported image format. Please send JPG, PNG or WEBP.');
  }

  const b64 = Utilities.base64Encode(bytes);

  const prompt = `
You are an expense transaction extraction assistant.

Analyze the supplied image. It may be:
1. A printed purchase receipt.
2. A mobile banking transaction screenshot.
3. An e-wallet transaction screenshot.
4. A QRIS payment confirmation.
5. An unknown financial document.

For printed receipts:
- Extract the final amount paid.
- Identify the merchant.
- Extract the transaction date.
- Identify payment method and bank/provider when visible.

For banking and e-wallet screenshots:
- Extract transaction amount, status, direction, sender, recipient,
  provider/bank, transaction date and reference number when visible.

Rules:
1. Never assume a transaction was successful.
2. Only classify as success when the screenshot provides evidence.
3. Do not record incoming transfers as expenses.
4. Do not confuse account balance with transaction amount.
5. Do not confuse transfer fees with transaction amount.
6. Do not use the sender's bank as the recipient's bank.
7. Never invent missing values.
8. Use null when a field cannot be identified.
9. Preserve the original currency.
10. Return valid JSON only.
11. Select category from the category list below.
12. Select subcategory only from the subcategories belonging to that category.
13. If the subcategory cannot be identified, return null.
14. Do not select a subcategory from another category.

Categories and allowed subcategories:
${JSON.stringify(CFG.subcategories, null, 2)}

Return this JSON structure:
{
  "document_type": "receipt | payment_proof | unknown",
  "transaction_status": "success | pending | failed | cancelled | unknown",
  "transaction_direction": "outgoing | incoming | unknown",
  "merchant": null,
  "recipient": null,
  "amount": null,
  "currency": "IDR",
  "transaction_date": null,
  "payment_method": null,
  "bank": null,
  "reference_number": null,
  "category": "Other",
  "subcategory": null,
  "description": null,
  "confidence": 0
}`;

  const apiKey = requiredProp_('GEMINI_API_KEY');

  // Key goes in a header, not the URL, so network errors cannot leak it.
  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/${CFG.model}:generateContent`;

  const payload = {
    contents: [{
      parts: [
        { text: prompt },
        {
          inline_data: {
            mime_type: mime,
            data: b64
          }
        }
      ]
    }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json'
    }
  };

  const r = UrlFetchApp.fetch(endpoint, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': apiKey },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  const responseText = r.getContentText() || '{}';
  let body;

  try {
    body = JSON.parse(responseText);
  } catch (e) {
    throw new Error('Gemini returned an invalid response');
  }

  if (r.getResponseCode() >= 300) {
    throw new Error(
      'Gemini API error: ' +
      (body.error && body.error.message || responseText)
    );
  }

  const out = body.candidates &&
    body.candidates[0] &&
    body.candidates[0].content &&
    body.candidates[0].content.parts &&
    body.candidates[0].content.parts[0].text;

  if (!out) throw new Error('Gemini returned no extraction');

  let data;

  try {
    data = JSON.parse(out);
  } catch (e) {
    throw new Error('Gemini returned invalid receipt JSON');
  }

  data.amount = data.amount === null || data.amount === undefined
    ? null
    : Number(data.amount);

  data.currency = data.currency || CFG.currency;

  data.category = normalizeChoice_(data.category, CFG.categories) || 'Other';

  data.subcategory = normalizeSubcategory_(
    data.category,
    data.subcategory
  );

  data.payment_method = normalizePaymentMethod_(data.payment_method);
  data.bank = normalizeBank_(data.bank);
  data.transaction_date = normalizeDate_(data.transaction_date);

  if (!(data.amount > 0)) {
    throw new Error(
      'Could not identify a valid final amount. ' +
      'Please enter it manually, e.g. 50000 lunch.'
    );
  }

  if (
    data.transaction_status &&
    data.transaction_status !== 'success'
  ) {
    throw new Error(
      'The transaction does not appear to be successful. ' +
      'Please verify it or enter the expense manually.'
    );
  }

  if (
    data.transaction_direction &&
    data.transaction_direction === 'incoming'
  ) {
    throw new Error('This appears to be an incoming transaction, not an expense.');
  }

  return data;
}

function detectImageMime_(bytes, filePath) {
  const b = bytes;

  if (b.length >= 3 &&
      (b[0] & 255) === 0xFF &&
      (b[1] & 255) === 0xD8 &&
      (b[2] & 255) === 0xFF) return 'image/jpeg';

  if (b.length >= 8 &&
      (b[0] & 255) === 0x89 &&
      (b[1] & 255) === 0x50 &&
      (b[2] & 255) === 0x4E &&
      (b[3] & 255) === 0x47 &&
      (b[4] & 255) === 0x0D &&
      (b[5] & 255) === 0x0A &&
      (b[6] & 255) === 0x1A &&
      (b[7] & 255) === 0x0A) return 'image/png';

  if (b.length >= 6) {
    const signature = String.fromCharCode.apply(null, b.slice(0, 6));
    if (signature === 'GIF89a' || signature === 'GIF87a') return 'image/gif';
  }

  if (b.length >= 12 &&
      String.fromCharCode.apply(null, b.slice(0, 4)) === 'RIFF' &&
      String.fromCharCode.apply(null, b.slice(8, 12)) === 'WEBP') {
    return 'image/webp';
  }

  const extension = String(filePath).split('.').pop().toLowerCase();

  return {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp'
  }[extension] || null;
}

/* =========================================================
   PENDING EXPENSE AND CONFIRMATION
========================================================= */
function savePendingAndAsk_(uid, chatId, data, updateId, messageId, source) {
  const pending = {
    data: data,
    update_id: String(updateId),
    message_id: String(messageId),
    source: source,
    status: 'pending',
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + CFG.pendingMinutes * 60000).toISOString()
  };

  fsPatch_(`users/${uid}/pending/current`, pending);
  sendConfirmation_(chatId, pending);
}

function sendConfirmation_(chatId, pending) {
  const d = pending.data;

  const amount = d.amount ? formatIDR_(d.amount) : 'Not detected';

  const date = d.transaction_date
    ? Utilities.formatDate(new Date(d.transaction_date), CFG.timezone, 'dd MMM yyyy HH:mm')
    : 'Not detected';

  const text =
    `*Review expense*\n\n` +
    `Amount: *${amount}*\n` +
    `Merchant: ${escapeMd_(d.merchant || 'Not detected')}\n` +
    `Date: ${date}\n` +
    `Category: ${escapeMd_(d.category || 'Other')}\n` +
    `Subcategory: ${escapeMd_(d.subcategory || 'Not specified')}\n` +
    `Payment Method: ${escapeMd_(d.payment_method || 'Not specified')}\n` +
    `Bank / Provider: ${escapeMd_(d.bank || 'Not specified')}\n` +
    `Description: ${escapeMd_(d.description || '-')}\n\n` +
    `Confirm to save this expense. This receipt image is not stored.`;

  const keyboard = {
    inline_keyboard: [[
      { text: 'Confirm', callback_data: `confirm:${pending.update_id}` },
      { text: 'Edit', callback_data: `edit:${pending.update_id}` },
      { text: 'Cancel', callback_data: `cancel:${pending.update_id}` }
    ]]
  };

  tgSend_(chatId, text, keyboard, 'Markdown');
}

/* =========================================================
   CONFIRM AND SAVE EXPENSE
========================================================= */
function confirmPending_(uid, chatId, updateId) {
  const path = `users/${uid}/pending/current`;
  const p = fsGet_(path);

  if (!p || p.status !== 'pending' ||
      (updateId && String(p.update_id) !== String(updateId))) {
    return tgSend_(chatId, 'There is no matching pending expense.');
  }

  if (new Date(p.expires_at).getTime() < Date.now()) {
    fsDelete_(path);
    return tgSend_(chatId, 'This confirmation expired. Please send the receipt again.');
  }

  const d = p.data;

  if (!(Number(d.amount) > 0)) {
    return tgSend_(chatId, 'Amount is missing. Use EDIT AMOUNT 50000, then confirm.');
  }

  const category = normalizeChoice_(d.category, CFG.categories) || 'Other';

  const expenseId = `tg_${p.update_id}`;

  const expense = {
    telegram_user_id: uid,
    merchant: d.merchant || null,
    transaction_date: normalizeDate_(d.transaction_date) || new Date().toISOString(),
    amount: Number(d.amount),
    currency: d.currency || CFG.currency,
    category: category,
    subcategory: normalizeSubcategory_(category, d.subcategory),
    payment_method: normalizePaymentMethod_(d.payment_method),
    bank: normalizeBank_(d.bank),
    description: d.description || null,
    source: p.source,
    telegram_update_id: String(p.update_id),
    telegram_message_id: String(p.message_id),
    created_at: new Date().toISOString()
  };

  // Firestore is the source of truth.
  fsPatch_(`users/${uid}/expenses/${expenseId}`, expense);

  let sheetSyncMessage = '';

  try {
    syncExpenseToSheet_(expenseId, expense);
  } catch (sheetError) {
    console.error('Google Sheets sync failed: ' + (sheetError.stack || sheetError));
    logEvent_('sheet_sync_fail', expenseId + ': ' + String(sheetError.message || sheetError));
    sheetSyncMessage =
      '\n\nExpense saved to Firestore, but Google Sheets sync failed. Send /debug for details.';
  }

  fsDelete_(path);

  tgSend_(
    chatId,
    `Saved: *${formatIDR_(expense.amount)}* — ` +
    `${escapeMd_(expense.category)}` +
    (expense.subcategory ? ` / ${escapeMd_(expense.subcategory)}` : '') +
    `\n${escapeMd_(expense.merchant || expense.description || '')}` +
    sheetSyncMessage,
    null,
    'Markdown'
  );
}

/* =========================================================
   CANCEL PENDING EXPENSE
========================================================= */
function cancelPending_(uid, chatId, updateId) {
  const path = `users/${uid}/pending/current`;
  const p = fsGet_(path);

  if (p && (!updateId || String(p.update_id) === String(updateId))) {
    fsDelete_(path);
  }

  if (chatId) {
    tgSend_(chatId, 'Pending expense cancelled. Nothing was saved.');
  }
}

/* =========================================================
   EDIT PENDING EXPENSE
========================================================= */
function editPending_(uid, chatId, command) {
  const path = `users/${uid}/pending/current`;
  const p = fsGet_(path);

  if (!p || p.status !== 'pending') {
    return tgSend_(chatId, 'No pending expense to edit.');
  }

  const m = command.match(
    /^edit\s+(amount|category|subcategory|merchant|date|payment(?:\s+method)?|bank)\s+(.+)$/i
  );

  if (!m) {
    return tgSend_(
      chatId,
      'Available edit commands:\n\n' +
      'EDIT AMOUNT 75000\n' +
      'EDIT CATEGORY Shopping\n' +
      'EDIT SUBCATEGORY Clothing\n' +
      'EDIT MERCHANT Store name\n' +
      'EDIT DATE 2026-11-28\n' +
      'EDIT PAYMENT QRIS\n' +
      'EDIT BANK BCA'
    );
  }

  const field = m[1].toLowerCase().replace(/\s+/g, ' ');
  const value = m[2].trim();

  if (field === 'amount') {
    const n = parseAmount_(value);
    if (!(n > 0)) return tgSend_(chatId, 'Invalid amount.');
    p.data.amount = n;
  }

  if (field === 'category') {
    const cat = normalizeChoice_(value, CFG.categories);

    if (!cat) {
      return tgSend_(chatId, `Category must be one of:\n${CFG.categories.join(', ')}`);
    }

    p.data.category = cat;

    // Clear subcategory if it does not belong to the new category.
    p.data.subcategory = normalizeSubcategory_(cat, p.data.subcategory);
  }

  if (field === 'subcategory') {
    const category = normalizeChoice_(p.data.category, CFG.categories) || 'Other';
    const subcategory = normalizeSubcategory_(category, value);

    if (!subcategory) {
      const allowed = CFG.subcategories[category] || [];

      return tgSend_(
        chatId,
        `Invalid subcategory for ${category}.\n\nAllowed values:\n${allowed.join(', ')}`
      );
    }

    p.data.subcategory = subcategory;
  }

  if (field === 'merchant') {
    p.data.merchant = value;
  }

  if (field === 'date') {
    const dt = new Date(value + (value.length === 10 ? 'T12:00:00+07:00' : ''));

    if (isNaN(dt.getTime())) {
      return tgSend_(chatId, 'Invalid date. Use YYYY-MM-DD.');
    }

    p.data.transaction_date = dt.toISOString();
  }

  if (field === 'payment' || field === 'payment method') {
    const method = normalizePaymentMethod_(value);

    if (!method) {
      return tgSend_(chatId, `Payment method must be one of:\n${CFG.paymentMethods.join(', ')}`);
    }

    p.data.payment_method = method;
  }

  if (field === 'bank') {
    const bank = normalizeBank_(value);

    if (!bank) {
      return tgSend_(chatId, `Bank/provider must be one of:\n${CFG.banks.join(', ')}`);
    }

    p.data.bank = bank;
  }

  fsPatch_(path, p);
  sendConfirmation_(chatId, p);
}

/* =========================================================
   EXPENSE REPORTS
========================================================= */
function report_(uid, chatId, period) {
  const now = new Date();

  const local = Utilities.formatDate(now, CFG.timezone, 'yyyy-MM-dd');
  let start;

  if (period === 'today') {
    start = new Date(`${local}T00:00:00+07:00`);
  } else if (period === 'week') {
    const day = Number(Utilities.formatDate(now, CFG.timezone, 'u'));
    start = new Date(new Date(`${local}T00:00:00+07:00`).getTime() - (day - 1) * 86400000);
  } else {
    start = new Date(`${local.slice(0, 7)}-01T00:00:00+07:00`);
  }

  let end;

  if (period === 'today') {
    end = new Date(start.getTime() + 86400000);
  } else if (period === 'week') {
    end = new Date(start.getTime() + 7 * 86400000);
  } else {
    const year = Number(local.slice(0, 4));
    const month = Number(local.slice(5, 7));

    end = new Date(
      `${month === 12 ? year + 1 : year}-` +
      `${String(month === 12 ? 1 : month + 1).padStart(2, '0')}-01T00:00:00+07:00`
    );
  }

  let docs;

  try {
    docs = fsQueryExpenses_(uid, start.toISOString(), end.toISOString());
  } catch (err) {
    console.error('Report query failed: ' + (err.stack || err));
    logEvent_('report_fail', String(err.message || err));
    return tgSend_(chatId, 'Could not load the report. Send /debug for details.');
  }

  const total = docs.reduce((s, x) => s + Number(x.amount || 0), 0);

  const byCat = {};
  const byPayment = {};
  const byBank = {};

  docs.forEach(x => {
    const category = x.category || 'Other';
    const method = x.payment_method || 'Not specified';
    const bank = x.bank || 'Not specified';

    byCat[category] = (byCat[category] || 0) + Number(x.amount || 0);
    byPayment[method] = (byPayment[method] || 0) + Number(x.amount || 0);
    byBank[bank] = (byBank[bank] || 0) + Number(x.amount || 0);
  });

  function lines_(obj) {
    return Object.keys(obj)
      .sort((a, b) => obj[b] - obj[a])
      .map(k => `${escapeMd_(k)}: ${formatIDR_(obj[k])}`);
  }

  const label = period === 'today'
    ? 'Today'
    : period === 'week'
      ? 'This week'
      : 'This month';

  const categoryLines = lines_(byCat);
  const paymentLines = lines_(byPayment);
  const bankLines = lines_(byBank);

  const text =
    `*${label}*\n\n` +
    `Transactions: ${docs.length}\n` +
    `Total: *${formatIDR_(total)}*\n\n` +
    `*By Category*\n` +
    (categoryLines.length ? categoryLines.join('\n') : 'No expenses recorded.') +
    `\n\n*By Payment Method*\n` +
    (paymentLines.length ? paymentLines.join('\n') : 'No expenses recorded.') +
    `\n\n*By Bank / Provider*\n` +
    (bankLines.length ? bankLines.join('\n') : 'No expenses recorded.');

  tgSend_(chatId, text, null, 'Markdown');
}

/* =========================================================
   FIRESTORE EXPENSE QUERY
========================================================= */
function fsQueryExpenses_(uid, start, end) {
  const parent = fsBase_() + `/users/${uid}:runQuery`;

  const body = {
    structuredQuery: {
      from: [{ collectionId: 'expenses' }],
      where: {
        compositeFilter: {
          op: 'AND',
          filters: [
            {
              fieldFilter: {
                field: { fieldPath: 'transaction_date' },
                op: 'GREATER_THAN_OR_EQUAL',
                value: { timestampValue: start }
              }
            },
            {
              fieldFilter: {
                field: { fieldPath: 'transaction_date' },
                op: 'LESS_THAN',
                value: { timestampValue: end }
              }
            }
          ]
        }
      },
      limit: 500
    }
  };

  const r = firestoreFetch_(parent, 'post', body);

  return (r || [])
    .filter(x => x.document)
    .map(x => fromFsFields_(x.document.fields || {}));
}

/* =========================================================
   CATEGORY AND SUBCATEGORY DETECTION
========================================================= */
function guessCategory_(s) {
  const x = String(s || '').toLowerCase();

  // Food & Beverage
  if (/food|lunch|dinner|breakfast|brunch|coffee|kopi|makan|minum|resto|restaurant|cafe|warung|warteg|nasi|\bmie\b|bakso|sate|ayam|burger|pizza|sushi|boba|\bteh\b|\bjus\b|snack|jajan|bakery|roti|dessert|es krim|ice cream|starbucks|janji jiwa|kenangan|\bfore\b|tomoro|mcd|mcdonald|kfc|go-?food|grab-?food|shopee-?food/.test(x)) {
    return 'Food & Beverage';
  }

  // Transportation
  if (/grab|gojek|\bgocar\b|\bgoride\b|taxi|bluebird|maxim|indrive|ojek|ojol|\bbus\b|\btrain\b|kereta|\bkrl\b|\bmrt\b|\blrt\b|transjakarta|commuter|\btol\b|\btoll\b|e-?toll|flazz|brizzi|tapcash|parking|parkir|transport|fuel|bensin|pertalite|pertamax|pertamina|spbu|shell|bengkel|servis motor|service motor|\boli\b|ban mobil|cuci mobil/.test(x)) {
    return 'Transportation';
  }

  // Groceries
  if (/grocery|groceries|supermarket|hypermart|indomaret|alfamart|superindo|ranch market|lotte mart|giant|sayur|buah|daging|telur|beras|\bpasar\b|\bmarket\b|sembako|galon/.test(x)) {
    return 'Groceries';
  }

  // Entertainment
  if (/movie|cinema|bioskop|\bxxi\b|\bcgv\b|game|steam|playstation|nintendo|concert|konser|festival|\bevent\b|karaoke|bowling|timezone|wahana|theme park|museum|hobi|hobby/.test(x)) {
    return 'Entertainment';
  }

  // Utilities
  if (/electricity|listrik|\bpln\b|token listrik|\bwater\b|\bair\b|pdam|internet|wifi|indihome|biznet|first ?media|telkomsel|\bxl\b|\baxis\b|indosat|smartfren|by\.?u|mobile|pulsa|paket data|kuota|data plan|\bgas\b|lpg|elpiji|\bpgn\b/.test(x)) {
    return 'Utilities';
  }

  // Health
  if (/pharmacy|apotek|apotik|kimia farma|k24|obat|vitamin|doctor|dokter|dokter gigi|dentist|dental|hospital|rumah sakit|\brs\b|clinic|klinik|halodoc|alodokter|bpjs|medical|\blab\b|check-?up|optik|kacamata|gym|fitness|yoga|pilates|\bpt\b/.test(x)) {
    return 'Health';
  }

  // Travel
  if (/flight|pesawat|garuda|citilink|lion air|airasia|airport|bandara|hotel|accommodation|penginapan|villa|hostel|airbnb|agoda|traveloka|tiket\.com|booking\.com|travel|holiday|liburan|wisata|\btour\b|\bvisa\b|passport|paspor|bagasi|luggage/.test(x)) {
    return 'Travel';
  }

  // Education
  if (/course|kursus|\bles\b|tuition|\bspp\b|sekolah|school|kuliah|udemy|coursera|\bbooks?\b|buku|gramedia|training|seminar|workshop|ujian|exam|learning/.test(x)) {
    return 'Education';
  }

  // Subscriptions
  if (/subscription|langganan|netflix|spotify|youtube premium|disney|\bhbo\b|vidio|\bviu\b|prime video|icloud|apple music|app store|google one|chatgpt|openai|claude|anthropic|canva|notion|adobe|github|software|membership/.test(x)) {
    return 'Subscriptions';
  }

  // Personal Care
  if (/haircut|potong rambut|barber|salon|skincare|cosmetic|makeup|\bspa\b|massage|pijat|creambath|\bnails?\b|manicure|pedicure|parfum|perfume|guardian/.test(x)) {
    return 'Personal Care';
  }

  // Shopping
  if (/shopee|tokopedia|lazada|blibli|tiktok shop|zalora|uniqlo|h&m|\bzara\b|\bmall\b|baju|clothes|clothing|shirt|kaos|celana|jaket|shoes|sepatu|\btas\b|\bbags?\b|aksesoris|accessories|jam tangan|watch|electronics|elektronik|laptop|handphone|headphone|charger|ikea|ace hardware|informa|furniture|amazon|online shop/.test(x)) {
    return 'Shopping';
  }

  return 'Other';
}

function guessSubcategory_(category, description) {
  const x = String(description || '').toLowerCase();

  const rules = {
    'Food & Beverage': [
      [/coffee|kopi|cafe|café/, 'Coffee'],
      [/fast food|mcdonald|burger king|kfc/, 'Fast Food'],
      [/gofood|grabfood|food delivery/, 'Food Delivery'],
      [/snack|camilan/, 'Snacks'],
      [/drink|minuman|juice|jus/, 'Drinks'],
      [/restaurant|resto|lunch|dinner|breakfast|makan/, 'Restaurant']
    ],
    'Transportation': [
      [/grab|gojek|uber|ride.?hailing/, 'Ride-hailing'],
      [/fuel|bensin|pertamax|shell/, 'Fuel'],
      [/parking|parkir/, 'Parking'],
      [/toll|tol/, 'Toll'],
      [/bus|train|kereta|mrt|lrt|transjakarta/, 'Public Transport'],
      [/service|maintenance|bengkel/, 'Vehicle Maintenance']
    ],
    'Groceries': [
      [/supermarket|indomaret|alfamart|hypermart/, 'Supermarket'],
      [/sayur|buah|vegetable|fruit/, 'Fresh Produce'],
      [/household|cleaning|detergent/, 'Household Supplies']
    ],
    'Shopping': [
      [/clothing|baju|shirt|pants|jeans/, 'Clothing'],
      [/phone|laptop|electronics|gadget/, 'Electronics'],
      [/accessories|aksesoris/, 'Accessories'],
      [/furniture|home|living/, 'Home & Living'],
      [/shopee|tokopedia|online shopping/, 'Online Shopping']
    ],
    'Entertainment': [
      [/movie|cinema|bioskop/, 'Movies'],
      [/game|gaming/, 'Games'],
      [/concert|event|ticket/, 'Events'],
      [/hobby/, 'Hobbies']
    ],
    'Utilities': [
      [/electricity|listrik|pln/, 'Electricity'],
      [/water|air/, 'Water'],
      [/internet|wifi/, 'Internet'],
      [/mobile|pulsa|phone credit/, 'Mobile'],
      [/gas|elpiji|lpg/, 'Gas']
    ],
    'Health': [
      [/pharmacy|apotek|obat/, 'Pharmacy'],
      [/doctor|dokter/, 'Doctor'],
      [/hospital|rumah sakit|clinic/, 'Hospital'],
      [/dental|dentist|gigi/, 'Dental'],
      [/gym|fitness/, 'Fitness']
    ],
    'Travel': [
      [/flight|airline|pesawat/, 'Flights'],
      [/hotel|accommodation|penginapan/, 'Accommodation'],
      [/taxi|grab|gojek|transport/, 'Local Transport'],
      [/tour|activity|attraction/, 'Travel Activities']
    ],
    'Education': [
      [/course|kelas/, 'Courses'],
      [/book|buku/, 'Books'],
      [/training|workshop/, 'Training'],
      [/learning subscription/, 'Learning Subscriptions']
    ],
    'Subscriptions': [
      [/software|saas|app/, 'Software'],
      [/netflix|spotify|disney|streaming/, 'Streaming'],
      [/membership/, 'Memberships'],
      [/digital service/, 'Digital Services']
    ],
    'Personal Care': [
      [/haircut|barber|salon/, 'Haircut'],
      [/skincare/, 'Skincare'],
      [/cosmetic|makeup/, 'Cosmetics'],
      [/hygiene|soap|shampoo/, 'Personal Hygiene']
    ]
  };

  const categoryRules = rules[category] || [];

  for (const rule of categoryRules) {
    if (rule[0].test(x)) return rule[1];
  }

  return category === 'Other' ? 'Miscellaneous' : null;
}

/* =========================================================
   BANK AND PAYMENT METHOD ALIASES
   Rules are checked top to bottom and the first match wins.
   Used for manual text, EDIT commands and receipt extraction.
   Every name here must also exist in CFG.banks or
   CFG.paymentMethods, otherwise the rule is skipped.
========================================================= */

const BANK_RULES = [
  ['Blu',        /\bblu(?:\s*(?:by\s*)?bca)?\b/],
  ['BCA',        /\b(?:m-?bca|klik-?bca|bca|bank\s*central\s*asia)\b/],
  ['CIMB Niaga', /\bcimb(?:\s*niaga)?\b|\bocto(?:\s*mobile)?\b/],
  ['UOB',        /\buob\b/],
  ['Mandiri',    /\b(?:mandiri|livin)\b/],
  ['GoPay',      /\bgo-?pay\b/],
  ['Grab',       /\bgrab[\s-]?pay\b/]
];

const PAYMENT_RULES = [
  ['QRIS',          /\b(?:qris|qr\s*(?:code\s*)?pay(?:ment)?)\b/],
  ['PayLater',      /\b(?:(?:go|shopee)?-?pay\s*-?later|spaylater|kredivo|akulaku|atome)\b/],
  ['Credit Card',   /\b(?:(?:credit|kredit)\s*card|kartu\s*kredit|cc)\b/],
  ['Debit Card',    /\b(?:debit(?:\s*card)?|kartu\s*debit)\b/],
  ['Bank Transfer', /\b(?:bank\s*transfer|transfer|trf|tf)\b/],
  ['E-Wallet',      /\b(?:e-?wallet|digital\s*wallet|dompet\s*digital)\b/],
  ['Cash',          /\b(?:cash|tunai)\b/]
];

function matchRule_(rules, text, allowed) {
  const x = String(text || '').toLowerCase();

  for (const rule of rules) {
    if (allowed && !allowed.includes(rule[0])) continue;
    if (rule[1].test(x)) return rule[0];
  }

  return null;
}

// Exact name first (case-insensitive), then alias match.
function normalizeBank_(value) {
  return normalizeChoice_(value, CFG.banks) ||
    matchRule_(BANK_RULES, value, CFG.banks);
}

function normalizePaymentMethod_(value) {
  return normalizeChoice_(value, CFG.paymentMethods) ||
    matchRule_(PAYMENT_RULES, value, CFG.paymentMethods);
}

function detectManualPaymentMethod_(text) {
  return matchRule_(PAYMENT_RULES, text, CFG.paymentMethods);
}

function detectManualBank_(text) {
  return matchRule_(BANK_RULES, text, CFG.banks);
}

function normalizeSubcategory_(category, subcategory) {
  if (!category || !subcategory) return null;

  const allowed = CFG.subcategories[category] || [];
  return normalizeChoice_(subcategory, allowed);
}

/* =========================================================
   GENERAL HELPERS
========================================================= */

function parseAmount_(s) {
  return Number(String(s).replace(/[^0-9]/g, ''));
}

function normalizeDate_(v) {
  if (!v) return null;

  const d = new Date(v);

  return isNaN(d.getTime()) ? null : d.toISOString();
}

function normalizeChoice_(value, choices) {
  if (!value || typeof value !== 'string') return null;

  const normalized = value.trim().toLowerCase();

  return choices.find(x => x.toLowerCase() === normalized) || null;
}

function formatIDR_(n) {
  return 'Rp' + Math.round(Number(n)).toLocaleString('id-ID');
}

function escapeMd_(s) {
  return String(s).replace(/([_*`\[])/g, '\\$1');
}

/* =========================================================
   TELEGRAM HELP
========================================================= */

function helpText_() {
  return (
    '*Expense Recorder*\n\n' +
    'Send a receipt photo to extract a transaction.\n' +
    'Send `50000 lunch` for manual entry.\n' +
    'Confirm before anything is saved.\n\n' +
    '*Commands:*\n' +
    '/today — today\n' +
    '/week — this week\n' +
    '/month — this month\n' +
    '/cancel — discard pending expense\n' +
    '/ping — system check\n' +
    '/debug — recent events\n\n' +
    '*Edit pending expense:*\n' +
    '`EDIT AMOUNT 75000`\n' +
    '`EDIT CATEGORY Shopping`\n' +
    '`EDIT SUBCATEGORY Clothing`\n' +
    '`EDIT MERCHANT Store name`\n' +
    '`EDIT DATE 2026-11-28`\n' +
    '`EDIT PAYMENT QRIS`\n' +
    '`EDIT BANK BCA`\n\n' +
    '*Shortcuts:* cc = Credit Card, cimb = CIMB Niaga, ' +
    'trf = Bank Transfer, blu = Blu\n\n' +
    '*Payment methods:*\n' +
    CFG.paymentMethods.join(', ') +
    '\n\n*Banks / Providers:*\n' +
    CFG.banks.join(', ')
  );
}

/* =========================================================
   GOOGLE SHEETS INTEGRATION
========================================================= */

function getExpenseSheet_() {
  const spreadsheetId = requiredProp_('GOOGLE_SHEET_ID');
  const ss = SpreadsheetApp.openById(spreadsheetId);

  let sheet = ss.getSheetByName('Expenses');

  if (!sheet) sheet = ss.insertSheet('Expenses');

  const headers = [
    'Expense ID',
    'Transaction Date',
    'Transaction Time',
    'Merchant',
    'Amount',
    'Category',
    'Subcategory',
    'Payment Method',
    'Bank / Provider',
    'Expense Type',
    'Description',
    'Source'
  ];

  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();

  if (lastRow === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    return sheet;
  }

  const oldHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0];

  const needsMigration =
    headers.length !== oldHeaders.length ||
    headers.some((header, index) => header !== oldHeaders[index]);

  if (needsMigration) {
    const oldData = lastRow > 1
      ? sheet.getRange(2, 1, lastRow - 1, lastCol).getValues()
      : [];

    const headerIndex = {};
    oldHeaders.forEach((header, index) => {
      headerIndex[header] = index;
    });

    const migratedData = oldData.map(oldRow =>
      headers.map(header => {
        const index = headerIndex[header];
        return index !== undefined ? oldRow[index] : '';
      })
    );

    sheet.clearContents();
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);

    if (migratedData.length > 0) {
      sheet.getRange(2, 1, migratedData.length, headers.length).setValues(migratedData);
    }

    sheet.setFrozenRows(1);
    console.log('SHEET STRUCTURE MIGRATED');
  }

  return sheet;
}

function syncExpenseToSheet_(expenseId, expense) {
  console.log('SHEET SYNC START:', expenseId);

  const sheet = getExpenseSheet_();
  const timezone = CFG.timezone || 'Asia/Jakarta';

  const rawDate = expense.transaction_date || '';
  const date = rawDate ? new Date(rawDate) : null;
  const validDate = date && !isNaN(date.getTime());

  const transactionDate = validDate
    ? Utilities.formatDate(date, timezone, 'yyyy-MM-dd')
    : '';

  const transactionTime = expense.transaction_time
    ? expense.transaction_time
    : validDate
      ? Utilities.formatDate(date, timezone, 'HH:mm:ss')
      : '';

  const row = [
    String(expenseId),
    transactionDate,
    transactionTime,
    expense.merchant || '',
    Number(expense.amount) || 0,
    expense.category || 'Other',
    expense.subcategory || '',
    expense.payment_method || '',
    expense.bank || '',
    expense.expense_type || '',
    expense.description || '',
    expense.source || ''
  ];

  if (row.length !== 12) {
    throw new Error('Expected exactly 12 columns.');
  }

  const lastRow = sheet.getLastRow();
  let targetRow = 0;

  if (lastRow > 1) {
    const ids = sheet.getRange(2, 1, lastRow - 1, 1)
      .getDisplayValues()
      .flat()
      .map(id => String(id).trim());

    const index = ids.indexOf(String(expenseId));

    if (index !== -1) targetRow = index + 2;
  }

  if (targetRow > 0) {
    sheet.getRange(targetRow, 1, 1, 12).setValues([row]);
    console.log('EXISTING ROW UPDATED:', expenseId, 'Row:', targetRow);
  } else {
    targetRow = sheet.getLastRow() + 1;
    sheet.getRange(targetRow, 1, 1, 12).setValues([row]);
    console.log('NEW ROW INSERTED:', expenseId, 'Row:', targetRow);
  }

  sheet.getRange(targetRow, 5).setNumberFormat('"Rp" #,##0');
  SpreadsheetApp.flush();

  console.log('SHEET SYNC SUCCESS:', expenseId);
}

function retrySheetSync_(uid, expenseId) {
  const expense = fsGet_(`users/${uid}/expenses/${expenseId}`);

  if (!expense) throw new Error('Expense not found in Firestore');

  syncExpenseToSheet_(expenseId, expense);
  Logger.log('Expense synced successfully: ' + expenseId);
}

function testGoogleSheetConnection() {
  const sheet = getExpenseSheet_();

  Logger.log(
    'Google Sheets connection OK: ' +
    sheet.getParent().getName() +
    ' / ' +
    sheet.getName()
  );
}

/* =========================================================
   FIRESTORE REST API
========================================================= */
function fsBase_() {
  return (
    `https://firestore.googleapis.com/v1/projects/` +
    `${requiredProp_('FIRESTORE_PROJECT_ID')}` +
    `/databases/(default)/documents`
  );
}

function firestoreFetch_(url, method, body) {
  const token = ScriptApp.getOAuthToken();

  const options = {
    method: method,
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true
  };

  if (body) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(body);
  }

  const r = UrlFetchApp.fetch(url, options);
  const code = r.getResponseCode();
  const txt = r.getContentText();

  if (code === 404 && method === 'get') return null;

  if (code >= 300) {
    throw new Error(`Firestore ${code}: ${txt}`);
  }

  return txt ? JSON.parse(txt) : {};
}

function fsGet_(path) {
  try {
    const r = firestoreFetch_(fsBase_() + '/' + path, 'get');
    return r ? fromFsFields_(r.fields || {}) : null;
  } catch (e) {
    if (String(e).includes('Firestore 404')) return null;
    throw e;
  }
}

function fsPatch_(path, obj) {
  const fields = toFsFields_(obj);

  const mask = Object.keys(fields)
    .map(k => 'updateMask.fieldPaths=' + encodeURIComponent(k))
    .join('&');

  return firestoreFetch_(
    fsBase_() + '/' + path + '?' + mask,
    'patch',
    { fields: fields }
  );
}

function fsDelete_(path) {
  try {
    return firestoreFetch_(fsBase_() + '/' + path, 'delete');
  } catch (e) {
    if (String(e).includes('Firestore 404')) return null;
    throw e;
  }
}

/* =========================================================
   FIRESTORE FIELD CONVERSION
========================================================= */
function toFsFields_(o) {
  const out = {};

  Object.keys(o).forEach(k => {
    const v = o[k];

    if (v === null || v === undefined) {
      out[k] = { nullValue: null };

    } else if (typeof v === 'boolean') {
      out[k] = { booleanValue: v };

    } else if (typeof v === 'number') {
      out[k] = { doubleValue: v };

    } else if (
      ['transaction_date', 'created_at', 'expires_at'].includes(k) &&
      typeof v === 'string' &&
      !isNaN(new Date(v).getTime())
    ) {
      out[k] = { timestampValue: new Date(v).toISOString() };

    } else if (typeof v === 'object') {
      out[k] = { mapValue: { fields: toFsFields_(v) } };

    } else {
      out[k] = { stringValue: String(v) };
    }
  });

  return out;
}

function fromFsFields_(f) {
  const out = {};

  Object.keys(f).forEach(k => {
    const v = f[k];

    if ('stringValue' in v) {
      out[k] = v.stringValue;
    } else if ('integerValue' in v) {
      out[k] = Number(v.integerValue);
    } else if ('doubleValue' in v) {
      out[k] = v.doubleValue;
    } else if ('booleanValue' in v) {
      out[k] = v.booleanValue;
    } else if ('timestampValue' in v) {
      out[k] = v.timestampValue;
    } else if ('nullValue' in v) {
      out[k] = null;
    } else if (v.mapValue) {
      out[k] = fromFsFields_(v.mapValue.fields || {});
    }
  });

  return out;
}

/* =========================================================
   TELEGRAM BOT API
========================================================= */
function telegramApi_(method, payload) {
  const token = requiredProp_('TELEGRAM_BOT_TOKEN');

  const r = UrlFetchApp.fetch(
    `https://api.telegram.org/bot${token}/${method}`,
    {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload || {}),
      muteHttpExceptions: true
    }
  );

  const result = JSON.parse(r.getContentText() || '{}');

  if (!result.ok) {
    console.error(`Telegram ${method} failed: ` + JSON.stringify(result));
  }

  return result;
}

function tgSend_(chatId, text, keyboard, parseMode) {
  const p = {
    chat_id: chatId,
    text: text,
    disable_web_page_preview: true
  };

  if (keyboard) p.reply_markup = keyboard;
  if (parseMode) p.parse_mode = parseMode;

  const r = telegramApi_('sendMessage', p);

  if (!r.ok) {
    console.error('Telegram sendMessage failed: ' + JSON.stringify(r));
    logEvent_('send_fail', String(r.description || JSON.stringify(r)));
  }

  return r;
}

function tgAnswerCallback_(id) {
  return telegramApi_('answerCallbackQuery', {
    callback_query_id: id
  });
}

/* =========================================================
   SCRIPT PROPERTIES
========================================================= */
function requiredProp_(k) {
  const v = PropertiesService.getScriptProperties().getProperty(k);
  if (!v) throw new Error('Missing Script Property: ' + k);

  return v;
}

/* =========================================================
   MANUAL FIRESTORE CONNECTION TEST
========================================================= */
function testFirestoreConnection() {
  const project = requiredProp_('FIRESTORE_PROJECT_ID');

  const r = firestoreFetch_(
    `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents:runQuery`,
    'post',
    {
      structuredQuery: {
        from: [{ collectionId: 'users' }],
        limit: 1
      }
    }
  );

  Logger.log('Firestore connection OK. Result rows: ' + r.length);
}
