/**
 * @file src/config/pricing.mjs
 * Single Burnoff pricing engine facade re-exporting model resolution, rate cards, and valuation.
 */

export { CATALOG_STALE_DAYS, getCatalogMetadata } from './loader.mjs';
export {
  DEFAULT_UNMAPPED_CACHED_WEIGHT,
  MODEL_REROUTES,
  RATE_CARD_MODELS,
  resolveScheduledReroute,
  detectAssumedModelAlias
} from './pricing/resolve-model.mjs';
export {
  RATE_CARD_VERSION,
  SUBSCRIPTION_QUOTA_CONSTANTS,
  CATALOG_QUOTA_MULTIPLIERS,
  inferEffortTier,
  resolveSubscriptionQuotaWeight,
  resolveModelRateCard
} from './pricing/rate-card.mjs';
export { valuateCall, valuateBatch } from './pricing/valuate.mjs';

import {
  DEFAULT_UNMAPPED_CACHED_WEIGHT,
  MODEL_REROUTES,
  RATE_CARD_MODELS,
  resolveScheduledReroute
} from './pricing/resolve-model.mjs';
import {
  RATE_CARD_VERSION,
  SUBSCRIPTION_QUOTA_CONSTANTS,
  CATALOG_QUOTA_MULTIPLIERS,
  inferEffortTier,
  resolveSubscriptionQuotaWeight,
  resolveModelRateCard
} from './pricing/rate-card.mjs';
import { valuateCall, valuateBatch } from './pricing/valuate.mjs';

export default {
  RATE_CARD_VERSION,
  DEFAULT_UNMAPPED_CACHED_WEIGHT,
  SUBSCRIPTION_QUOTA_CONSTANTS,
  CATALOG_QUOTA_MULTIPLIERS,
  RATE_CARD_MODELS,
  MODEL_REROUTES,
  resolveScheduledReroute,
  inferEffortTier,
  resolveSubscriptionQuotaWeight,
  resolveModelRateCard,
  valuateCall,
  valuateBatch
};
