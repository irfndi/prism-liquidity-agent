// Generates the golden fixture table for the Robinhood Chain descriptor guard
// and transfer-restriction permission kernels
// (`native/blood/robinhood_permissions_kernels.blood`).
//
// The Blood kernels are the primary specification and the independent BigInt
// reference in `scripts/blood/robinhood-spec.ts` is the fixture generator's
// companion oracle.
//
// Regenerate with: bun run scripts/blood/gen-robinhood-permissions-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  robinhoodChainIdOk,
  robinhoodDescriptorOk,
  robinhoodTransferRestrictionAllows,
  type RobinhoodPermissionFlags,
} from "./robinhood-spec.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/robinhood-permissions-cases.json",
);

interface DescriptorRow {
  readonly name: string;
  readonly network_code: number;
  readonly eip155_chain_id: number;
  readonly native_decimals: number;
  readonly stock_token_decimals: number;
  readonly expected_chain_id_ok: boolean;
  readonly expected_descriptor_ok: boolean;
}

interface PermissionRow {
  readonly name: string;
  readonly known: boolean;
  readonly paused: boolean;
  readonly frozen: boolean;
  readonly blacklisted: boolean;
  readonly whitelist_required: boolean;
  readonly whitelisted: boolean;
  readonly transfer_agent_blocked: boolean;
  readonly jurisdiction_blocked: boolean;
  readonly expected_allows: boolean;
}

const descriptorCases: DescriptorRow[] = [];
const permissionCases: PermissionRow[] = [];

function addDescriptor(
  name: string,
  networkCode: number,
  chainId: number,
  nativeDecimals: number,
  stockDecimals: number,
): void {
  const chainBig = BigInt(chainId);
  descriptorCases.push({
    name,
    network_code: networkCode,
    eip155_chain_id: chainId,
    native_decimals: nativeDecimals,
    stock_token_decimals: stockDecimals,
    expected_chain_id_ok: robinhoodChainIdOk(chainBig),
    expected_descriptor_ok: robinhoodDescriptorOk(
      networkCode,
      chainBig,
      nativeDecimals,
      stockDecimals,
    ),
  });
}

addDescriptor("mainnet-exact", 0, 4663, 18, 18);
addDescriptor("testnet-exact", 1, 46630, 18, 18);
addDescriptor("mainnet-with-testnet-id", 0, 46630, 18, 18);
addDescriptor("testnet-with-mainnet-id", 1, 4663, 18, 18);
addDescriptor("unknown-network-code-two", 2, 4663, 18, 18);
addDescriptor("unknown-chain-id", 0, 1, 18, 18);
addDescriptor("native-decimals-six", 0, 4663, 6, 18);
addDescriptor("stock-decimals-six", 0, 4663, 18, 6);
addDescriptor("off-by-one-chain-id", 0, 4664, 18, 18);
addDescriptor("testnet-off-by-one-chain-id", 1, 46629, 18, 18);

function addPermission(name: string, flags: Partial<RobinhoodPermissionFlags>): void {
  const full: RobinhoodPermissionFlags = {
    known: true,
    paused: false,
    frozen: false,
    blacklisted: false,
    whitelistRequired: false,
    whitelisted: false,
    transferAgentBlocked: false,
    jurisdictionBlocked: false,
    ...flags,
  };
  permissionCases.push({
    name,
    known: full.known,
    paused: full.paused,
    frozen: full.frozen,
    blacklisted: full.blacklisted,
    whitelist_required: full.whitelistRequired,
    whitelisted: full.whitelisted,
    transfer_agent_blocked: full.transferAgentBlocked,
    jurisdiction_blocked: full.jurisdictionBlocked,
    expected_allows: robinhoodTransferRestrictionAllows(full),
  });
}

addPermission("permissive-token", {});
addPermission("unknown-token-fails-closed", { known: false });
addPermission("paused-token", { paused: true });
addPermission("frozen-account", { frozen: true });
addPermission("blacklisted-account", { blacklisted: true });
addPermission("whitelist-required-unlisted", { whitelistRequired: true });
addPermission("whitelist-required-listed", { whitelistRequired: true, whitelisted: true });
addPermission("transfer-agent-blocked", { transferAgentBlocked: true });
addPermission("jurisdiction-blocked", { jurisdictionBlocked: true });
addPermission("all-clear-flags-false-whitelist-ignored", { whitelisted: true });
addPermission("paused-and-listed-still-blocked", {
  paused: true,
  whitelistRequired: true,
  whitelisted: true,
});
addPermission("unknown-and-listed-still-blocked", {
  known: false,
  whitelistRequired: true,
  whitelisted: true,
});

writeFileSync(
  FIXTURE_PATH,
  `${JSON.stringify({ descriptor_cases: descriptorCases, permission_cases: permissionCases }, null, 2)}\n`,
);
process.stdout.write(
  `robinhood permissions fixture: ${descriptorCases.length} descriptor + ${permissionCases.length} permission cases -> ${FIXTURE_PATH}\n`,
);
