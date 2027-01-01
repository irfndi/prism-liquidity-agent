import {
  Connection,
  type AccountInfo,
  type Commitment,
  type ConnectionConfig,
  type Context,
  type GetMultipleAccountsConfig,
  type PublicKey,
  type RpcResponseAndContext,
} from "@solana/web3.js";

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

class ChunkedAccountConnection extends Connection {
  override async getMultipleAccountsInfo(
    publicKeys: PublicKey[],
    commitmentOrConfig?: Commitment | GetMultipleAccountsConfig,
  ): Promise<(AccountInfo<Buffer> | null)[]> {
    if (publicKeys.length <= MAX_MULTIPLE_ACCOUNTS_PER_REQUEST) {
      return super.getMultipleAccountsInfo(publicKeys, commitmentOrConfig);
    }
    const infos: (AccountInfo<Buffer> | null)[] = [];
    for (const chunk of splitMultipleAccountsRequests(publicKeys)) {
      const chunkInfos = await super.getMultipleAccountsInfo(chunk, commitmentOrConfig);
      infos.push(...chunkInfos);
    }
    return infos;
  }

  override async getMultipleAccountsInfoAndContext(
    publicKeys: PublicKey[],
    commitmentOrConfig?: Commitment | GetMultipleAccountsConfig,
  ): Promise<RpcResponseAndContext<(AccountInfo<Buffer> | null)[]>> {
    if (publicKeys.length <= MAX_MULTIPLE_ACCOUNTS_PER_REQUEST) {
      return super.getMultipleAccountsInfoAndContext(publicKeys, commitmentOrConfig);
    }
    const value: (AccountInfo<Buffer> | null)[] = [];
    let oldestContext: Context | null = null;
    for (const chunk of splitMultipleAccountsRequests(publicKeys)) {
      const response = await super.getMultipleAccountsInfoAndContext(chunk, commitmentOrConfig);
      value.push(...response.value);
      if (oldestContext === null || response.context.slot < oldestContext.slot) {
        oldestContext = response.context;
      }
    }
    // SAFETY: the loop runs at least once because this branch has > chunk size keys.
    return { context: oldestContext!, value };
  }
}

export function createAdapterConnection(url: string, options?: ConnectionConfig): Connection {
  return new ChunkedAccountConnection(url, options);
}
