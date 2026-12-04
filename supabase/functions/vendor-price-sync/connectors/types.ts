// Shared connector contract for vendor-price-sync.
//
// A connector knows how to authenticate with one partner API and price up to
// `batchSize` items per call. Everything after the lookup (matching to catalog
// products, applying prices, logging) is vendor-neutral and lives in the
// engine. Adding a vendor = a new module implementing VendorConnector plus a
// row in public.vendor_connections with the same `key`.
//
// No Deno globals at module scope here or in connectors, so the pure parts can
// be exercised from Node (scripts/verify-vendor-matching.mts).

export type VendorEnvironment = 'sandbox' | 'production';

/** One item in a lookup request. Exactly one of sku / mfgPN is set. */
export interface LookupItem {
  line: number;
  sku?: string;
  mfgPN?: string;
}

/** One priced (or unpriced) result line from a vendor. */
export interface VendorQuote {
  line: number;
  sku: string | null;
  mfgPN: string | null;
  mfgCode: string | null;
  status: string;            // vendor's own status text, e.g. 'Active', 'Not found'
  description: string | null;
  price: number | null;      // null when not Active / zero
  msrp: number | null;
  qty: number | null;
}

/** Reads a secret / env var. Deno.env.get in the function, process.env in scripts. */
export type EnvGetter = (name: string) => string | undefined;

export interface VendorConnector {
  key: string;
  batchSize: number;
  /** Minimum gap between API calls, to stay polite and under rate limits. */
  minIntervalMs: number;
  /** Price types the connector understands; the first is the regular price. */
  priceTypes: { regular: string; promo: string | null };
  /** Which secrets are missing for an environment (empty = ready). */
  missingSecrets(env: EnvGetter, environment: VendorEnvironment): string[];
  lookup(env: EnvGetter, environment: VendorEnvironment, items: LookupItem[], priceType: string): Promise<VendorQuote[]>;
}

export class VendorApiError extends Error {
  readonly status: number | null;
  readonly transient: boolean;
  /**
   * The vendor rejected the whole request because of one or more bad items
   * (e.g. an invalid part number). The engine splits the batch to isolate them.
   */
  readonly itemRejected: boolean;
  constructor(message: string, status: number | null = null, transient = false, itemRejected = false) {
    super(message);
    this.name = 'VendorApiError';
    this.status = status;
    this.transient = transient;
    this.itemRejected = itemRejected;
  }
}
