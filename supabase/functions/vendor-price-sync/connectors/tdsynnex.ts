// TD SYNNEX Partner API connector (US).
//
// Auth:   POST https://sso.us.tdsynnex.com/oauth2/v1/token (client_credentials),
//         token good for 7200 s. Cached per environment for the isolate's life.
// Prices: POST {base}/api/v1/webservice/json/GetPriceAvailability
//         ≤ 100 items, by synnexSKU or mfgPN, matched back by lineNumber.
//         version 2.8 adds msrp. priceType is always sent (the API defaults
//         to PROMOTION when it's omitted).
//
// Secrets (Supabase function secrets):
//   production: TDSYNNEX_CLIENT_ID, TDSYNNEX_CLIENT_SECRET
//   sandbox:    TDSYNNEX_UAT_CLIENT_ID, TDSYNNEX_UAT_CLIENT_SECRET
//   optional:   TDSYNNEX_TOKEN_URL / TDSYNNEX_UAT_TOKEN_URL to override the SSO host.

import {
  VendorApiError, type EnvGetter, type LookupItem, type VendorConnector, type VendorEnvironment, type VendorQuote,
} from './types.ts';

const HOSTS: Record<VendorEnvironment, string> = {
  sandbox: 'https://api-uat.us.tdsynnex.com',
  production: 'https://api.us.tdsynnex.com',
};
const DEFAULT_TOKEN_URL = 'https://sso.us.tdsynnex.com/oauth2/v1/token';
const API_VERSION = '2.8';

function secretNames(environment: VendorEnvironment) {
  const p = environment === 'sandbox' ? 'TDSYNNEX_UAT_' : 'TDSYNNEX_';
  return { id: `${p}CLIENT_ID`, secret: `${p}CLIENT_SECRET`, tokenUrl: `${p}TOKEN_URL` };
}

const tokens = new Map<VendorEnvironment, { token: string; expiresAt: number }>();

async function getToken(env: EnvGetter, environment: VendorEnvironment, force = false): Promise<string> {
  const cached = tokens.get(environment);
  if (!force && cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const names = secretNames(environment);
  const clientId = env(names.id);
  const clientSecret = env(names.secret);
  if (!clientId || !clientSecret) throw new VendorApiError(`TD SYNNEX ${environment} credentials are not set (${names.id}, ${names.secret})`);

  const res = await fetch(env(names.tokenUrl) || DEFAULT_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }),
  });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok || !body?.access_token) {
    const why = body?.error_description || body?.error || text.slice(0, 200) || res.statusText;
    throw new VendorApiError(`TD SYNNEX token request failed (${res.status}): ${why}`, res.status, res.status >= 500);
  }
  const ttl = Number(body.expires_in) > 0 ? Number(body.expires_in) * 1000 : 7_200_000;
  tokens.set(environment, { token: body.access_token, expiresAt: Date.now() + ttl });
  return body.access_token;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[$,]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};
const strOrNull = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};

// Whole-request rejections caused by a bad item (one bad part number fails all
// 100 lines), e.g. "Client.InvalidMfgPartNumber — Found invalid mfgPN value".
const ITEM_REJECTION = /Invalid(MfgPartNumber|Sku|SynnexSku|CustomerPartNo|PartNumber)|invalid (mfgPN|sku)/i;
export const isItemRejection = (message: string) => ITEM_REJECTION.test(message);

/** Parse a GetPriceAvailability response body. Throws on an in-body error. */
export function parsePriceAvailability(body: any): VendorQuote[] {
  if (body?.errorMessage) {
    const msg = `TD SYNNEX: ${body.errorMessage}${body.errorDetail ? ` — ${body.errorDetail}` : ''}`;
    throw new VendorApiError(msg, null, false, isItemRejection(msg));
  }
  const list = Array.isArray(body?.PriceAvailabilityList) ? body.PriceAvailabilityList : [];
  return list.map((r: any): VendorQuote => ({
    line: Number(r.lineNumber) || 0,
    sku: strOrNull(r.synnexSKU),
    mfgPN: strOrNull(r.mfgPN),
    mfgCode: strOrNull(r.mfgCode),
    status: strOrNull(r.status) ?? 'Unknown',
    description: strOrNull(r.description),
    price: numOrNull(r.price),
    msrp: numOrNull(r.msrp),
    qty: r.totalQuantity === null || r.totalQuantity === undefined ? null : Number(r.totalQuantity),
  }));
}

/** Request body for a lookup (exported for the verify script). */
export function buildRequest(items: LookupItem[], priceType: string) {
  return {
    version: API_VERSION,
    skuList: items.map((i) => ({
      lineNumber: i.line,
      ...(i.sku ? { synnexSKU: i.sku } : { mfgPN: i.mfgPN }),
      priceType,
    })),
  };
}

export const tdsynnex: VendorConnector = {
  key: 'tdsynnex',
  batchSize: 100,
  minIntervalMs: 150,
  priceTypes: { regular: 'REGULAR', promo: 'PROMOTION' },

  missingSecrets(env, environment) {
    const n = secretNames(environment);
    return [n.id, n.secret].filter((k) => !env(k));
  },

  async lookup(env, environment, items, priceType) {
    if (items.length === 0) return [];
    if (items.length > 100) throw new VendorApiError('TD SYNNEX lookups are limited to 100 items');
    const body = JSON.stringify(buildRequest(items, priceType));
    let token = await getToken(env, environment);
    let refreshed = false;

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${HOSTS[environment]}/api/v1/webservice/json/GetPriceAvailability`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body,
        });
      } catch (e) {
        if (attempt < 3) { await sleep(1000 * 2 ** attempt); continue; }
        throw new VendorApiError(`TD SYNNEX network error: ${(e as Error).message}`, null, true);
      }

      if (res.status === 401 && !refreshed) {
        refreshed = true;
        token = await getToken(env, environment, true);
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt < 4) {
          const retryAfter = parseFloat(res.headers.get('retry-after') ?? '');
          await sleep(Number.isFinite(retryAfter) ? retryAfter * 1000 : 2000 * 2 ** attempt);
          continue;
        }
        throw new VendorApiError(
          res.status === 429 ? 'TD SYNNEX rate limit (429) — will resume on the next tick' : `TD SYNNEX server error ${res.status}`,
          res.status, true,
        );
      }

      const text = await res.text();
      let parsed: any = null;
      try { parsed = JSON.parse(text); } catch { /* fall through */ }
      if (!res.ok) {
        const why = parsed?.data?.errorMessage || parsed?.errorMessage || text.slice(0, 200) || res.statusText;
        const msg = `TD SYNNEX ${res.status}: ${why}`;
        throw new VendorApiError(msg, res.status, false, res.status === 400 && isItemRejection(msg));
      }
      if (parsed === null) throw new VendorApiError(`TD SYNNEX returned a non-JSON body: ${text.slice(0, 120)}`);
      return parsePriceAvailability(parsed);
    }
  },
};
