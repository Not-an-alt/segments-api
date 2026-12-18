'use strict';
// Illustrative sample data for the prototype. Shares are made-up fractions of
// daily users, used only to turn a rule into a rough reach range.

const BASE_DAILY_USERS = 40_000_000; // illustrative network size
const MIN_REACH = 50_000;            // illustrative minimum-size floor

// A signal is one fact the platform already knows about a request, page or user.
// Signals are read-only in this API: data teams onboard them with legal review.
const SIGNALS = [
  { id: 'page_category', label: 'Page category', kind: 'contextual', source: 'Contextual engine',
    taxonomy: 'IAB Content Taxonomy 3.0', consent: 'none', allowed_use: 'ads', sensitive: false,
    values: { autos: .07, personal_finance: .06, real_estate: .04, travel: .08, technology: .10,
      sports: .12, food_drink: .06, entertainment: .15, business: .08, medical_health: .05 },
    sensitive_values: ['medical_health'] },
  { id: 'brand_safety', label: 'Brand-safety tier', kind: 'contextual', source: 'Contextual engine',
    taxonomy: null, consent: 'none', allowed_use: 'ads', sensitive: false,
    values: { safe: .80, moderate: .16, high_risk: .04 } },
  { id: 'geo_country', label: 'Country', kind: 'environment', source: 'Bid request (IP geo)',
    taxonomy: 'ISO 3166-1', consent: 'none', allowed_use: 'ads', sensitive: false,
    values: { IN: .20, US: .40, UK: .08, DE: .05, CA: .04, AE: .03 } },
  { id: 'device_type', label: 'Device', kind: 'environment', source: 'Bid request (user agent)',
    taxonomy: 'OpenRTB device type', consent: 'none', allowed_use: 'ads', sensitive: false,
    values: { mobile: .62, desktop: .32, tablet: .06 } },
  { id: 'daypart', label: 'Daypart (local time)', kind: 'environment', source: 'Bid request (timestamp)',
    taxonomy: null, consent: 'none', allowed_use: 'ads', sensitive: false,
    values: { morning: .22, afternoon: .28, evening: .34, night: .16 } },
  { id: 'in_market_auto', label: 'In-market: auto', kind: 'audience', source: 'Data science model',
    taxonomy: 'IAB Audience Taxonomy 1.1', consent: 'personalised_ads', allowed_use: 'ads', sensitive: false,
    modelled: true, values: { true: .03 } },
  { id: 'in_market_travel', label: 'In-market: travel', kind: 'audience', source: 'Data science model',
    taxonomy: 'IAB Audience Taxonomy 1.1', consent: 'personalised_ads', allowed_use: 'ads', sensitive: false,
    modelled: true, values: { true: .05 } },
  { id: 'interest_personal_finance', label: 'Interest: personal finance', kind: 'audience', source: 'First-party behaviour',
    taxonomy: 'IAB Audience Taxonomy 1.1', consent: 'personalised_ads', allowed_use: 'ads', sensitive: false,
    values: { true: .06 } },
  { id: 'health_condition', label: 'Health condition (inferred)', kind: 'audience', source: 'First-party behaviour',
    taxonomy: null, consent: 'explicit', allowed_use: 'ads', sensitive: true,
    values: { diabetes: .01, cardiac: .01, pregnancy: .01 } },
  { id: 'visit_frequency', label: 'Site visit frequency', kind: 'audience', source: 'Analytics pipeline',
    taxonomy: null, consent: 'analytics', allowed_use: 'analytics_only', sensitive: false,
    values: { daily: .05, weekly: .20, monthly: .40 } }
];

const R = (signal, values) => ({ signal, in: values });

// Existing segments, as if migrated from current tools.
const SEED_SEGMENTS = [
  { id: 'seg_2041', name: 'Auto intenders, India', description: 'Users modelled as likely to buy a car, in India.',
    owner: 'arjun.ds', team: 'data-science', live_campaigns: 6,
    rules: { all: [R('in_market_auto', ['true']), R('geo_country', ['IN'])] } },
  { id: 'seg_2042', name: 'Auto readers, brand-safe', description: 'Automotive pages on brand-safe inventory.',
    owner: 'priya.ops', team: 'ops-india', live_campaigns: 4,
    rules: { all: [R('page_category', ['autos']), R('brand_safety', ['safe'])] } },
  { id: 'seg_2050', name: 'Mortgage and money readers', description: 'Personal finance and real estate pages in US, UK and Canada.',
    owner: 'dana.ops', team: 'ops-na', live_campaigns: 2,
    rules: { all: [R('page_category', ['personal_finance', 'real_estate']), R('geo_country', ['US', 'UK', 'CA'])] } },
  { id: 'seg_2063', name: 'Travel planners, India mobile', description: 'Travel pages read on mobile in India.',
    owner: 'priya.ops', team: 'ops-india', live_campaigns: 1,
    rules: { all: [R('page_category', ['travel']), R('geo_country', ['IN']), R('device_type', ['mobile'])] } },
  { id: 'seg_2077', name: 'Premium brand-safe inventory', description: 'Safe tier only. Used by most premium deals.',
    owner: 'meera.admin', team: 'platform', live_campaigns: 23,
    rules: { all: [R('brand_safety', ['safe'])] } },
  { id: 'seg_2081', name: 'Tech readers, evening', description: 'Technology pages, evening daypart.',
    owner: 'dana.ops', team: 'ops-na', live_campaigns: 0,
    rules: { all: [R('page_category', ['technology']), R('daypart', ['evening'])] } },
  { id: 'seg_2090', name: 'Finance-minded users, UK', description: 'Users interested in personal finance, in the UK.',
    owner: 'arjun.ds', team: 'data-science', live_campaigns: 0,
    rules: { all: [R('interest_personal_finance', ['true']), R('geo_country', ['UK'])] } }
];

module.exports = { SIGNALS, SEED_SEGMENTS, BASE_DAILY_USERS, MIN_REACH };
