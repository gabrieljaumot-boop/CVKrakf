// Only the real site (and local Netlify dev) may call this from a browser.
// This doesn't stop direct server-to-server calls, but it stops other
// websites from embedding a fetch to this endpoint and spending your
// Anthropic budget on their traffic.
const ALLOWED_ORIGINS = [
  'https://yourcvy.com',
  'https://www.yourcvy.com',
  'http://localhost:8888',
];

function getOrigin(event) {
  return event.headers && (event.headers.origin || event.headers.Origin);
}
function corsHeaders(event) {
  const origin = getOrigin(event);
  const allowOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': allowOrigin, 'Vary': 'Origin' };
}

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: { ...corsHeaders(event), 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  // Reject cross-origin callers before spending any Anthropic API budget.
  // A same-origin browser request (the real site) sends no Origin header at all
  // in some browsers, or sends the site's own origin — both are allowed.
  const origin = getOrigin(event);
  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return { statusCode: 403, headers: corsHeaders(event), body: JSON.stringify({ error: 'Origin not allowed' }) };
  }

  const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
  if (!ANTHROPIC_API_KEY) {
    console.error('[chat fn] ANTHROPIC_API_KEY is not set!');
    return {
      statusCode: 500,
      headers: corsHeaders(event),
      body: JSON.stringify({ error: 'API key not configured on server' }),
    };
  }

  let body;
  try {
    body = JSON.parse(event.body);
  } catch (e) {
    return {
      statusCode: 400,
      headers: corsHeaders(event),
      body: JSON.stringify({ error: 'Invalid JSON' }),
    };
  }

  console.log('[chat fn] model:', body.model, '| max_tokens:', body.max_tokens);

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    });

    const data = await response.json();

    if (!response.ok) {
      console.error('[chat fn] Anthropic error:', response.status, JSON.stringify(data));
    }

    return {
      statusCode: response.status,
      headers: corsHeaders(event),
      body: JSON.stringify(data),
    };
  } catch (err) {
    console.error('[chat fn] fetch error:', err.message);
    return {
      statusCode: 500,
      headers: corsHeaders(event),
      body: JSON.stringify({ error: err.message }),
    };
  }
};
