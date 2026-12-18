// BTC/USD live price API, paid per call via x402 v2 (exact scheme, USDC on Base).
// Unpaid request -> HTTP 402 with PAYMENT-REQUIRED header (base64 JSON).
// Paid request   -> verify + settle via PayAI facilitator, then return the price.

const PAY_TO = '0x49272a7f0d4ab2911b8f4430d5605b3a5a08405b';
const NETWORK = 'eip155:8453'; // Base mainnet
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const AMOUNT = '1000'; // 0.001 USDC (6 decimals)
const FACILITATOR = 'https://facilitator.payai.network';

function requirements(resourceUrl) {
  return {
    scheme: 'exact',
    network: NETWORK,
    amount: AMOUNT,
    asset: USDC_BASE,
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { name: 'USD Coin', version: '2' },
  };
}

function paymentRequired(resourceUrl) {
  return {
    x402Version: 2,
    error: 'Payment required',
    resource: {
      url: resourceUrl,
      description:
        'Live BTC/USD spot price as JSON. Pay 0.001 USDC on Base per call via x402; no API key needed. Returns symbol, price_usd, source and timestamp.',
      mimeType: 'application/json',
    },
    accepts: [requirements(resourceUrl)],
    extensions: {
      bazaar: {
        info: {
          input: { type: 'http', method: 'GET', queryParams: {} },
          output: {
            type: 'json',
            example: {
              symbol: 'BTC/USD',
              price_usd: 97412.55,
              source: 'Binance public API',
              timestamp: '2026-12-18T05:05:00.000Z',
            },
          },
        },
        schema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: {
            input: {
              type: 'object',
              properties: {
                type: { type: 'string', const: 'http' },
                method: { type: 'string', const: 'GET' },
                queryParams: { type: 'object', properties: {} },
              },
              required: ['type', 'method'],
            },
            output: {
              type: 'object',
              properties: {
                type: { type: 'string' },
                example: { type: 'object' },
              },
            },
          },
          required: ['input'],
        },
      },
    },
  };
}

async function fetchBtcPrice() {
  try {
    const r = await fetch('https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT', {
      signal: AbortSignal.timeout(8000),
    });
    if (r.ok) {
      const j = await r.json();
      const price = Number(j.price);
      if (Number.isFinite(price) && price > 0) {
        return { price_usd: price, source: 'Binance public API' };
      }
    }
  } catch {}
  const r = await fetch(
    'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd',
    { signal: AbortSignal.timeout(8000) }
  );
  if (!r.ok) throw new Error('price sources unavailable');
  const j = await r.json();
  const price = Number(j?.bitcoin?.usd);
  if (!Number.isFinite(price) || price <= 0) throw new Error('price sources unavailable');
  return { price_usd: price, source: 'CoinGecko public API' };
}

async function facilitator(path, paymentPayload, paymentRequirements) {
  const r = await fetch(`${FACILITATOR}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements }),
    signal: AbortSignal.timeout(30000),
  });
  return r.json().catch(() => ({}));
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, PAYMENT-SIGNATURE, X-PAYMENT'
  );
  res.setHeader('Access-Control-Expose-Headers', 'PAYMENT-REQUIRED, PAYMENT-RESPONSE');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });

  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const resourceUrl = `${proto}://${host}/api/btc-price`;
  const reqs = requirements(resourceUrl);

  const paymentHeader = req.headers['payment-signature'] || req.headers['x-payment'];
  if (!paymentHeader) {
    const body = paymentRequired(resourceUrl);
    res.setHeader(
      'PAYMENT-REQUIRED',
      Buffer.from(JSON.stringify(body)).toString('base64')
    );
    return res.status(402).json(body);
  }

  let paymentPayload;
  try {
    paymentPayload = JSON.parse(Buffer.from(paymentHeader, 'base64').toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'invalid payment header encoding' });
  }

  const verify = await facilitator('/verify', paymentPayload, reqs).catch(() => null);
  if (!verify?.isValid) {
    const body = paymentRequired(resourceUrl);
    body.error = verify?.invalidReason || 'payment verification failed';
    res.setHeader(
      'PAYMENT-REQUIRED',
      Buffer.from(JSON.stringify(body)).toString('base64')
    );
    return res.status(402).json(body);
  }

  let data;
  try {
    data = await fetchBtcPrice();
  } catch {
    // Do not settle if we cannot deliver.
    return res.status(502).json({ error: 'price source unavailable, not charged' });
  }

  const settle = await facilitator('/settle', paymentPayload, reqs).catch(() => null);
  if (!settle?.success) {
    return res
      .status(402)
      .json({ error: settle?.errorReason || 'payment settlement failed' });
  }

  res.setHeader(
    'PAYMENT-RESPONSE',
    Buffer.from(
      JSON.stringify({
        success: true,
        payer: settle.payer,
        transaction: settle.transaction,
        network: NETWORK,
        amount: AMOUNT,
      })
    ).toString('base64')
  );
  return res.status(200).json({
    symbol: 'BTC/USD',
    price_usd: data.price_usd,
    source: data.source,
    timestamp: new Date().toISOString(),
  });
}
