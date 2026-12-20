import type { Connection, GetProgramAccountsFilter, PublicKey } from "@solana/web3.js";
import {
  isNumberValue,
  isObject,
  isStringValue,
  type JsonObject,
  type JsonValue,
} from "../types-and-constants.js";

/**
 * Wallet program-account discovery (position heads/tails) is the most
 * credit-expensive read in the live profile: Helius bills standard
 * `getProgramAccounts` at 10 credits/call while `getProgramAccountsV2`
 * (paginated, cursor-based) is 1 credit per page. This module keeps the
 * standard web3 path for every other provider and switches Helius endpoints
 * to raw V2 requests through the same metered Connection (so wire metering,
 * provider rotation and request timeouts still apply). A method/capability
 * error on V2 falls back to the legacy call rather than failing the cycle.
 */

export interface RawProgramAccountRow {
  readonly pubkey: string;
  readonly data: JsonValue | Buffer;
}

export interface RawProgramAccountsResult {
  readonly slot: number;
  readonly rows: ReadonlyArray<RawProgramAccountRow>;
}

export interface RawProgramAccountsQuery {
  readonly programId: PublicKey;
  readonly filters: ReadonlyArray<GetProgramAccountsFilter>;
  readonly dataSlice: { readonly offset: number; readonly length: number };
}

interface ConnectionWithRpcRequest {
  readonly _rpcRequest?: (methodName: string, args: ReadonlyArray<JsonValue>) => Promise<JsonValue>;
}

interface RpcErrorEnvelope {
  readonly code: JsonValue | undefined;
  readonly message: JsonValue | undefined;
}

type RpcEnvelope =
  | { readonly ok: true; readonly result: JsonValue | undefined }
  | { readonly ok: false; readonly error: RpcErrorEnvelope };

const PROGRAM_ACCOUNTS_V2_PAGE_LIMIT = 10_000;
const PROGRAM_ACCOUNTS_V2_MAX_PAGES = 25;

function isHeliusHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "helius-rpc.com" || host.endsWith(".helius-rpc.com");
}

function isHeliusRpcEndpoint(endpoint: string): boolean {
  try {
    return isHeliusHost(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

class ProgramAccountsV2RpcError extends Error {
  readonly code: number | undefined;

  constructor(error: RpcErrorEnvelope) {
    const message = isStringValue(error.message) ? error.message : "Unknown RPC error";
    super(`getProgramAccountsV2 error: ${message}`);
    this.name = "ProgramAccountsV2RpcError";
    this.code = isNumberValue(error.code) ? error.code : undefined;
  }
}

function isUnsupportedProgramAccountsV2Error(err: Error): boolean {
  if (!(err instanceof ProgramAccountsV2RpcError)) return false;
  if (err.code === -32601 || err.code === -32602) return true;
  const message = err.message.toLowerCase();
  return (
    message.includes("method not found") ||
    message.includes("not supported") ||
    message.includes("unsupported") ||
    message.includes("invalid params")
  );
}

/** Mirror web3's `applyDefaultMemcmpEncodingToFilters`: base58 is the default. */
function filtersToJson(
  filters: ReadonlyArray<GetProgramAccountsFilter>,
): ReadonlyArray<JsonObject> {
  return filters.map((filter) => {
    if ("memcmp" in filter) {
      const memcmp = filter.memcmp;
      return {
        memcmp: {
          offset: memcmp.offset,
          bytes: memcmp.bytes,
          encoding: memcmp.encoding ?? "base58",
        },
      };
    }
    return { dataSize: filter.dataSize };
  });
}

function parseV2Envelope(raw: JsonValue): RpcEnvelope {
  if (!isObject(raw)) {
    throw new Error("getProgramAccountsV2 returned a non-object response");
  }
  const error = raw["error"];
  if (isObject(error)) {
    return {
      ok: false,
      error: { code: error["code"], message: error["message"] },
    };
  }
  return { ok: true, result: raw["result"] };
}

interface DecodedV2Page {
  readonly slot: number;
  readonly accounts: ReadonlyArray<RawProgramAccountRow>;
  readonly nextKey: string | null;
}

function decodeV2AccountRow(account: JsonValue): RawProgramAccountRow {
  if (!isObject(account)) throw new Error("getProgramAccountsV2 account entry malformed");
  const pubkey = account["pubkey"];
  const accountData = account["account"];
  if (!isStringValue(pubkey) || !isObject(accountData)) {
    throw new Error("getProgramAccountsV2 account entry malformed");
  }
  const data = accountData["data"];
  if (data === undefined) {
    throw new Error("getProgramAccountsV2 account entry malformed");
  }
  return { pubkey, data };
}

interface DecodedV2PageValue {
  readonly accounts: ReadonlyArray<RawProgramAccountRow>;
  readonly nextKey: string | null;
}

function decodeV2PageValue(value: JsonValue | undefined): DecodedV2PageValue {
  if (!isObject(value)) throw new Error("getProgramAccountsV2 accounts missing");
  const accountsValue = value["accounts"];
  if (!Array.isArray(accountsValue)) {
    throw new Error("getProgramAccountsV2 accounts missing");
  }
  const accounts = accountsValue.map(decodeV2AccountRow);
  const nextKey = value["paginationKey"];
  return {
    accounts,
    nextKey: isStringValue(nextKey) && nextKey.length > 0 ? nextKey : null,
  };
}

function decodeV2Slot(result: JsonObject): number {
  const context = result["context"];
  if (!isObject(context) || !isNumberValue(context["slot"])) {
    throw new Error("getProgramAccountsV2 context slot missing");
  }
  return context["slot"];
}

function decodePage(envelope: RpcEnvelope): DecodedV2Page {
  if (!envelope.ok) throw new ProgramAccountsV2RpcError(envelope.error);
  if (!isObject(envelope.result)) {
    throw new Error("getProgramAccountsV2 result missing");
  }
  const slot = decodeV2Slot(envelope.result);
  const page = decodeV2PageValue(envelope.result["value"]);
  return { slot, accounts: page.accounts, nextKey: page.nextKey };
}

async function fetchProgramAccountsV2On(
  conn: Connection & ConnectionWithRpcRequest,
  query: RawProgramAccountsQuery,
): Promise<RawProgramAccountsResult> {
  const rpcRequest = conn._rpcRequest;
  if (rpcRequest === undefined) {
    return fetchProgramAccountsLegacyOn(conn, query);
  }
  const baseConfig: JsonObject = {
    encoding: "base64",
    commitment: "confirmed",
    dataSlice: { offset: query.dataSlice.offset, length: query.dataSlice.length },
    filters: filtersToJson(query.filters),
    limit: PROGRAM_ACCOUNTS_V2_PAGE_LIMIT,
    withContext: true,
  };
  const rows: RawProgramAccountRow[] = [];
  let slot: number | null = null;
  let paginationKey: string | undefined;
  let completed = false;
  for (let page = 0; page < PROGRAM_ACCOUNTS_V2_MAX_PAGES; page += 1) {
    const config: JsonObject =
      paginationKey === undefined ? baseConfig : { ...baseConfig, paginationKey };
    const raw = await rpcRequest.call(conn, "getProgramAccountsV2", [
      query.programId.toBase58(),
      config,
    ]);
    const decoded = decodePage(parseV2Envelope(raw));
    slot = decoded.slot;
    rows.push(...decoded.accounts);
    // Helius may return a non-null cursor even on the final/empty page; an
    // empty page is the documented end-of-pagination signal.
    if (decoded.accounts.length === 0 || decoded.nextKey === null) {
      completed = true;
      break;
    }
    paginationKey = decoded.nextKey;
  }
  if (!completed) {
    throw new Error(
      `getProgramAccountsV2 exceeded ${PROGRAM_ACCOUNTS_V2_MAX_PAGES} pages without completing`,
    );
  }
  if (slot === null) {
    throw new Error("getProgramAccountsV2 context slot missing");
  }
  return { slot, rows };
}

async function fetchProgramAccountsLegacyOn(
  conn: Connection,
  query: RawProgramAccountsQuery,
): Promise<RawProgramAccountsResult> {
  const response = await conn.getProgramAccounts(query.programId, {
    encoding: "base64",
    filters: [...query.filters],
    dataSlice: query.dataSlice,
    withContext: true,
  });
  const rows: RawProgramAccountRow[] = [];
  for (const entry of response.value) {
    // SAFETY: base64+sliced reads return Buffer data at runtime (verified
    // live); web3's typings widen it to ParsedAccountData.
    const data = entry.account.data as Buffer;
    rows.push({ pubkey: entry.pubkey.toBase58(), data });
  }
  return { slot: response.context.slot, rows };
}

export async function fetchProgramAccountsWithContextOn(
  conn: Connection,
  query: RawProgramAccountsQuery,
): Promise<RawProgramAccountsResult> {
  if (isHeliusRpcEndpoint(conn.rpcEndpoint)) {
    // SAFETY: `_rpcRequest` is an own instance method created by the pinned
    // @solana/web3.js Connection constructor (verified in index.cjs.js:6299);
    // the optional interface only names that runtime method.
    const rpcConn = conn as Connection & ConnectionWithRpcRequest;
    if (rpcConn._rpcRequest !== undefined) {
      try {
        return await fetchProgramAccountsV2On(rpcConn, query);
      } catch (cause) {
        if (!(cause instanceof Error) || !isUnsupportedProgramAccountsV2Error(cause)) {
          throw cause;
        }
      }
    }
  }
  return fetchProgramAccountsLegacyOn(conn, query);
}
