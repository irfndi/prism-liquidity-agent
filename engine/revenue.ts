// Tier definitions — based on wallet size and referral count.
// Pure functions/constants only: there is no Effect service wrapper (the
// former RevenueService tag had no production consumer and was deleted).
export const TIERS = {
  free: {
    name: "free",
    minWalletSol: 0,
    minReferrals: 0,
    platformFeeRate: 0,
    managementFeeRate: 0,
    performanceFeeRate: 0,
    maxFreeSol: 0,
  },
  pro: {
    name: "pro",
    minWalletSol: 10,
    minReferrals: 3,
    platformFeeRate: 0.05, // 5%
    managementFeeRate: 0.01, // 1% annual
    performanceFeeRate: 0.05, // 5% of profits
    maxFreeSol: 0,
  },
  fund: {
    name: "fund",
    minWalletSol: 100,
    minReferrals: 10,
    platformFeeRate: 0.1, // 10%
    managementFeeRate: 0.015, // 1.5% annual
    performanceFeeRate: 0.1, // 10% of profits
    maxFreeSol: 0,
  },
};
