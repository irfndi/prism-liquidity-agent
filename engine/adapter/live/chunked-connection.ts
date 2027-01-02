import {
  Connection,
  type AccountInfo,
  type Commitment,
  type ConnectionConfig,
  type Context,
  type GetAccountInfoConfig,
  type GetMultipleAccountsConfig,
  type PublicKey,
  type RpcResponseAndContext,
} from "@solana/web3.js";
import type { ReadCoalescer } from "../../rpc-scale-resilience.js";

/**
 * Public Solana RPCs (for example the keyless fallback legs) cap a single
 * `getMultipleAccounts` request at 10 accounts and answer wider batches with
 * `-32602` / "A maximum of 10 accounts is allowed". Chunking at the connection
 * boundary keeps the result shape identical (same order, per-key nulls, first
 * chunk error propagated) on every endpoint while never sending a wider batch.
 */
const MAX_MULTIPLE_ACCOUNTS_PER_REQUEST = 10;

function splitMultipleAccountsRequests<T>(
  keys: ReadonlyArray<T>,
  chunkSize: number = MAX_MULTIPLE_ACCOUNTS_PER_REQUEST,
): T[][] {
  const size = Math.max(1, Math.floor(chunkSize));
  const chunks: T[][] = [];
  for (let offset = 0; offset < keys.length; offset += size) {
    chunks.push(keys.slice(offset, offset + size));
  }
  return chunks;
}

type AccountReadConfig = Commitment | GetAccountInfoConfig | GetMultipleAccountsConfig;

/** Stable identity of a read's config: two reads with the same key only
 *  coalesce when their commitment/slice/encoding request is identical. */
function isCommitment(config: AccountReadConfig): config is Commitment {
  return Object.prototype.toString.call(config) === "[object String]";
}

function readConfigKey(config: AccountReadConfig | undefined): string {
  if (config === undefined) return "";
  if (isCommitment(config)) return config;
  const dataSlice = config.dataSlice;
  return [
    config.commitment ?? "",
    dataSlice === undefined ? "" : `${dataSlice.offset}:${dataSlice.length}`,
    config.minContextSlot ?? "",
  ].join("|");
}

class ChunkedAccountConnection extends Connection {
  private readonly coalesceScope: string;

  constructor(
    endpoint: string,
    options?: ConnectionConfig,
    private readonly coalescer?: ReadCoalescer,
  ) {
    super(endpoint, options);
    this.coalesceScope = endpoint;
  }

  private coalesce<T>(key: string, work: () => Promise<T>): Promise<T> {
    return this.coalescer === undefined
      ? work()
      : this.coalescer.run(`${this.coalesceScope}|${key}`, work);
  }

  private readAccount<T>(key: string, work: () => Promise<T>): Promise<T> {
    return this.coalesce(`getAccountInfo:${key}`, work);
  }

  override async getAccountInfo(
    publicKey: PublicKey,
    commitmentOrConfig?: Commitment | GetAccountInfoConfig,
  ): Promise<AccountInfo<Buffer> | null> {
    const key = `${publicKey.toBase58()}:${readConfigKey(commitmentOrConfig)}`;
    return this.readAccount(key, () => super.getAccountInfo(publicKey, commitmentOrConfig));
  }

  override async getAccountInfoAndContext(
    publicKey: PublicKey,
    commitmentOrConfig?: Commitment | GetAccountInfoConfig,
  ): Promise<RpcResponseAndContext<AccountInfo<Buffer> | null>> {
    const key = `context:${publicKey.toBase58()}:${readConfigKey(commitmentOrConfig)}`;
    return this.readAccount(key, () =>
      super.getAccountInfoAndContext(publicKey, commitmentOrConfig),
    );
  }

  private async readMultipleAccounts<T>(
    kind: "getMultipleAccounts" | "getMultipleAccountsContext",
    publicKeys: PublicKey[],
    config: AccountReadConfig | undefined,
    fetchChunk: (chunk: PublicKey[]) => Promise<T>,
  ): Promise<T[]> {
    const chunks: T[] = [];
    for (const chunk of splitMultipleAccountsRequests(publicKeys)) {
      const key = `${kind}:${chunk.map((key) => key.toBase58()).join(",")}:${readConfigKey(config)}`;
      chunks.push(await this.coalesce(key, () => fetchChunk(chunk)));
    }
    return chunks;
  }

  override async getMultipleAccountsInfo(
    publicKeys: PublicKey[],
    commitmentOrConfig?: Commitment | GetMultipleAccountsConfig,
  ): Promise<(AccountInfo<Buffer> | null)[]> {
    if (publicKeys.length <= MAX_MULTIPLE_ACCOUNTS_PER_REQUEST) {
      const key = `${publicKeys.map((key) => key.toBase58()).join(",")}:${readConfigKey(commitmentOrConfig)}`;
      return this.coalesce(`getMultipleAccounts:${key}`, () =>
        super.getMultipleAccountsInfo(publicKeys, commitmentOrConfig),
      );
    }
    const chunks = await this.readMultipleAccounts<readonly (AccountInfo<Buffer> | null)[]>(
      "getMultipleAccounts",
      publicKeys,
      commitmentOrConfig,
      (chunk) => super.getMultipleAccountsInfo(chunk, commitmentOrConfig),
    );
    const infos: (AccountInfo<Buffer> | null)[] = [];
    for (const chunk of chunks) infos.push(...chunk);
    return infos;
  }

  override async getMultipleAccountsInfoAndContext(
    publicKeys: PublicKey[],
    commitmentOrConfig?: Commitment | GetMultipleAccountsConfig,
  ): Promise<RpcResponseAndContext<(AccountInfo<Buffer> | null)[]>> {
    if (publicKeys.length <= MAX_MULTIPLE_ACCOUNTS_PER_REQUEST) {
      const key = `${publicKeys.map((key) => key.toBase58()).join(",")}:${readConfigKey(commitmentOrConfig)}`;
      return this.coalesce(`getMultipleAccountsContext:${key}`, () =>
        super.getMultipleAccountsInfoAndContext(publicKeys, commitmentOrConfig),
      );
    }
    const responses = await this.readMultipleAccounts<{
      readonly context: Context;
      readonly value: (AccountInfo<Buffer> | null)[];
    }>("getMultipleAccountsContext", publicKeys, commitmentOrConfig, (chunk) =>
      super.getMultipleAccountsInfoAndContext(chunk, commitmentOrConfig),
    );
    const value: (AccountInfo<Buffer> | null)[] = [];
    let oldestContext: Context | null = null;
    for (const response of responses) {
      value.push(...response.value);
      if (oldestContext === null || response.context.slot < oldestContext.slot) {
        oldestContext = response.context;
      }
    }
    // SAFETY: the loop runs at least once because this branch has > chunk size keys.
    return { context: oldestContext!, value };
  }
}

export function createAdapterConnection(
  url: string,
  options?: ConnectionConfig,
  coalescer?: ReadCoalescer,
): Connection {
  return new ChunkedAccountConnection(url, options, coalescer);
}
