// YourCVy payments — Stripe Checkout for the one-time €5 PDF download.
//
//   GET  /.netlify/functions/checkout                         -> { enabled, amount, currency }
//   POST /.netlify/functions/checkout {action:"create", ...}  -> { url }  (redirect the browser there)
//   POST /.netlify/functions/checkout {action:"verify", sessionId} -> { paid }
//
// Netlify environment variables:
//   STRIPE_SECRET_KEY   required to take payments (sk_test_... to try, sk_live_... for real).
//                       While it is missing, "enabled" is false and the site offers the
//                       download free ("free during launch") instead of faking a payment.
//   STRIPE_PRICE_ID     optional. A Stripe Price (price_...) to charge. Without it the
//                       function charges PRICE_CENTS in EUR with an inline line item.
//   PRICE_CENTS         optional, default 500 (= €5.00). Ignored when STRIPE_PRICE_ID is set.
//   ALLOWED_ORIGINS     optional, extra comma-separated origins allowed to call this.
//
// No npm packages needed: this talks to Stripe's REST API with fetch.

const STRIPE_API = 'https://api.stripe.com/v1';
const STRIPE_TIMEOUT_MS = 15000;
const PRICE_CENTS = parseInt(process.env.PRICE_CENTS || '500', 10) || 500;
const SESSION_ID_RX = /^cs_(test|live)_[A-Za-z0-9]{10,255}$/;
const NAME_RX = /^[A-Za-z0-9 \-&+·.']{1,60}$/;

function allowedOrigins() {
  const list = [
    'https://yourcvy.com',
    'https://www.yourcvy.com',
    'http://localhost:8888',
    process.env.URL,
    process.env.DEPLOY_PRIME_URL,
    process.env.DEPLOY_URL,
    ...(process.env.ALLOWED_ORIGINS || '').split(','),
  ];
  return list.map((o) => (o || '').trim().replace(/\/$/, '')).filter(Boolean);
}

function header(event, name) {
  const h = event.headers || {};
  return h[name] || h[name.toLowerCase()] || '';
}

function callerOrigin(event) {
  const origin = header(event, 'origin');
  if (origin) return origin.replace(/\/$/, '');
  const referer = header(event, 'referer');
  if (referer) {
    try { return new URL(referer).origin; } catch (e) { /* ignore */ }
  }
  return '';
}

function respond(event, status, data) {
  const origin = callerOrigin(event);
  const allowed = allowedOrigins();
  return {
    statusCode: status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
      'Vary': 'Origin',
      'Cache-Control': 'no-store',
    },
    body: JSON.stringify(data),
  };
}

const fail = (event, status, code, message) => respond(event, status, { error: code, message });

// Stripe expects application/x-www-form-urlencoded with bracket notation for nested fields.
function formEncode(obj, prefix, out) {
  out = out || new URLSearchParams();
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (typeof value === 'object') formEncode(value, name, out);
    else out.append(name, String(value));
  }
  return out;
}

async function stripe(path, { method = 'GET', params } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STRIPE_TIMEOUT_MS);
  try {
    const res = await fetch(STRIPE_API + path, {
      method,
      headers: {
        Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
        ...(params ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: params ? formEncode(params).toString() : undefined,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

// Where Stripe sends the customer back: the page they came from if it is ours,
// otherwise the site's main URL.
function returnBase(event) {
  const origin = callerOrigin(event);
  if (allowedOrigins().includes(origin)) return origin;
  return (process.env.URL || 'https://yourcvy.com').replace(/\/$/, '');
}

async function createSession(event, body) {
  const layout = typeof body.layout === 'string' && NAME_RX.test(body.layout) ? body.layout : '';
  const palette = typeof body.palette === 'string' && NAME_RX.test(body.palette) ? body.palette : '';
  const base = returnBase(event);

  const lineItem = process.env.STRIPE_PRICE_ID
    ? { price: process.env.STRIPE_PRICE_ID, quantity: 1 }
    : {
      quantity: 1,
      price_data: {
        currency: 'eur',
        unit_amount: PRICE_CENTS,
        product_data: {
          name: 'YourCVy — CV PDF download',
          description: layout && palette ? `Your CV as a print-ready PDF (${layout} · ${palette})` : 'Your CV as a print-ready PDF',
        },
      },
    };

  const params = {
    mode: 'payment',
    submit_type: 'pay',
    locale: 'auto',
    allow_promotion_codes: 'true',
    billing_address_collection: 'auto',
    line_items: { 0: lineItem },
    success_url: `${base}/?checkout=success&session_id={CHECKOUT_SESSION_ID}#preview`,
    cancel_url: `${base}/?checkout=cancelled#preview`,
    custom_text: {
      submit: {
        message: 'Your CV PDF downloads as soon as payment is confirmed. Not happy with it? Email hello@yourcvy.com within 14 days and we will refund you in full.',
      },
    },
    metadata: {
      product: 'cv_pdf',
      layout,
      palette,
      terms_version: '2026-10-01',
    },
    payment_intent_data: { description: 'YourCVy CV PDF download' },
  };

  let result;
  try {
    result = await stripe('/checkout/sessions', { method: 'POST', params });
  } catch (err) {
    console.error('[checkout] create failed:', err && err.name);
    return fail(event, 502, 'stripe_unreachable', 'Could not reach the payment provider. Please try again.');
  }
  if (!result.ok || !result.data.url) {
    const e = result.data && result.data.error;
    console.error('[checkout] Stripe error', result.status, e && e.type, e && e.code);
    return fail(event, 502, 'stripe_error', 'The payment page could not be opened. Please try again.');
  }
  return respond(event, 200, { url: result.data.url, id: result.data.id });
}

async function verifySession(event, body) {
  const id = typeof body.sessionId === 'string' ? body.sessionId : '';
  if (!SESSION_ID_RX.test(id)) return fail(event, 400, 'bad_session', 'Invalid payment reference.');
  let result;
  try {
    result = await stripe('/checkout/sessions/' + encodeURIComponent(id));
  } catch (err) {
    console.error('[checkout] verify failed:', err && err.name);
    return fail(event, 502, 'stripe_unreachable', 'Could not reach the payment provider.');
  }
  if (!result.ok) {
    if (result.status === 404) return respond(event, 200, { paid: false, status: 'not_found' });
    console.error('[checkout] Stripe verify error', result.status);
    return fail(event, 502, 'stripe_error', 'Could not check the payment.');
  }
  const s = result.data;
  const paid = s.status === 'complete' && (s.payment_status === 'paid' || s.payment_status === 'no_payment_required');
  return respond(event, 200, {
    paid,
    status: s.payment_status || s.status || 'unknown',
    layout: (s.metadata && s.metadata.layout) || '',
    palette: (s.metadata && s.metadata.palette) || '',
  });
}

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: {
        'Access-Control-Allow-Origin': allowedOrigins().includes(callerOrigin(event)) ? callerOrigin(event) : allowedOrigins()[0],
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Vary': 'Origin',
      },
      body: '',
    };
  }

  const enabled = !!process.env.STRIPE_SECRET_KEY;

  if (event.httpMethod === 'GET') {
    return respond(event, 200, { enabled, amount: PRICE_CENTS, currency: 'eur' });
  }
  if (event.httpMethod !== 'POST') return fail(event, 405, 'method_not_allowed', 'Use GET or POST.');

  if (!allowedOrigins().includes(callerOrigin(event))) {
    return fail(event, 403, 'origin_not_allowed', 'This endpoint only serves yourcvy.com.');
  }
  if (!enabled) return fail(event, 503, 'payments_disabled', 'Payments are not switched on yet.');

  let body;
  try {
    body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '{}'));
  } catch (e) {
    return fail(event, 400, 'invalid_json', 'Request body must be JSON.');
  }
  if (body && body.action === 'create') return createSession(event, body);
  if (body && body.action === 'verify') return verifySession(event, body);
  return fail(event, 400, 'unknown_action', 'action must be create or verify.');
};

exports._test = { formEncode, returnBase, allowedOrigins };
