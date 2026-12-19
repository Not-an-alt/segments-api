'use strict';
// Illustrative sample data for the prototype. All names are made up. The value
// shares drive the synthetic traffic sample in reach.js.

const BASE_DAILY_USERS = 40_000_000; // illustrative network size
const MIN_REACH = 50_000;            // illustrative minimum-size floor

// A signal is one fact the platform already knows about a request, page or user.
// Signals are read-only in this API: data teams onboard them with legal review.
const SIGNALS = [
  { id: 'page_category', label: 'Page topic', kind: 'contextual', source: 'Contextual engine',
    taxonomy: 'IAB Content Taxonomy 3.0', consent: 'none', allowed_use: 'ads', sensitive: false,
    values: { autos: .07, personal_finance: .06, real_estate: .04, travel: .08, technology: .10,
      sports: .12, food_drink: .06, entertainment: .15, business: .08, medical_health: .05 },
    sensitive_values: ['medical_health'] },
  { id: 'brand_safety', label: 'Brand safety', kind: 'contextual', source: 'Contextual engine',
    taxonomy: null, consent: 'none', allowed_use: 'ads', sensitive: false,
    values: { safe: .80, moderate: .16, high_risk: .04 } },
  { id: 'geo_country', label: 'Country', kind: 'environment', source: 'Bid request (IP geo)',
    taxonomy: 'ISO 3166-1', consent: 'none', allowed_use: 'ads', sensitive: false,
    values: { IN: .20, US: .40, UK: .08, DE: .05, CA: .04, AE: .03 } },
  { id: 'device_type', label: 'Device', kind: 'environment', source: 'Bid request (user agent)',
    taxonomy: 'OpenRTB device type', consent: 'none', allowed_use: 'ads', sensitive: false,
    values: { mobile: .62, desktop: .32, tablet: .06 } },
  { id: 'daypart', label: 'Time of day (local)', kind: 'environment', source: 'Bid request (timestamp)',
    taxonomy: null, consent: 'none', allowed_use: 'ads', sensitive: false,
    values: { morning: .22, afternoon: .28, evening: .34, night: .16 } },
  { id: 'in_market_auto', label: 'Car shoppers (model)', kind: 'audience', source: 'Data science model',
    taxonomy: 'IAB Audience Taxonomy 1.1', consent: 'personalised_ads', allowed_use: 'ads', sensitive: false,
    modelled: true, values: { true: .03 } },
  { id: 'in_market_travel', label: 'Travel shoppers (model)', kind: 'audience', source: 'Data science model',
    taxonomy: 'IAB Audience Taxonomy 1.1', consent: 'personalised_ads', allowed_use: 'ads', sensitive: false,
    modelled: true, values: { true: .05 } },
  { id: 'interest_personal_finance', label: 'Interested in personal finance', kind: 'audience', source: 'First-party behaviour',
    taxonomy: 'IAB Audience Taxonomy 1.1', consent: 'personalised_ads', allowed_use: 'ads', sensitive: false,
    values: { true: .06 } },
  { id: 'health_condition', label: 'Health condition (inferred)', kind: 'audience', source: 'First-party behaviour',
    taxonomy: null, consent: 'explicit', allowed_use: 'ads', sensitive: true,
    values: { diabetes: .01, cardiac: .01, pregnancy: .01 } },
  { id: 'visit_frequency', label: 'How often they visit', kind: 'audience', source: 'Analytics pipeline',
    taxonomy: null, consent: 'analytics', allowed_use: 'analytics_only', sensitive: false,
    values: { daily: .05, weekly: .20, monthly: .40 } }
];

// What people see in the console. The API and the ad server use the keys.
const VALUE_LABELS = {
  page_category: { autos: 'Autos', personal_finance: 'Personal finance', real_estate: 'Real estate', travel: 'Travel',
    technology: 'Technology', sports: 'Sports', food_drink: 'Food and drink', entertainment: 'Entertainment',
    business: 'Business', medical_health: 'Medical health' },
  brand_safety: { safe: 'Safe', moderate: 'Moderate', high_risk: 'High risk' },
  geo_country: { IN: 'India', US: 'United States', UK: 'United Kingdom', DE: 'Germany', CA: 'Canada', AE: 'UAE' },
  device_type: { mobile: 'Mobile', desktop: 'Desktop', tablet: 'Tablet' },
  daypart: { morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening', night: 'Night' },
  in_market_auto: { true: 'Likely buyer' },
  in_market_travel: { true: 'Likely traveller' },
  interest_personal_finance: { true: 'Yes' },
  health_condition: { diabetes: 'Diabetes', cardiac: 'Heart condition', pregnancy: 'Pregnancy' },
  visit_frequency: { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' }
};
for (const s of SIGNALS) s.value_labels = VALUE_LABELS[s.id];


// Request-level signals describe one page view; user-level ones describe the person.
const SCOPE = { page_category: 'request', brand_safety: 'request', device_type: 'request', daypart: 'request',
  geo_country: 'user', in_market_auto: 'user', in_market_travel: 'user', interest_personal_finance: 'user',
  health_condition: 'user', visit_frequency: 'user' };
for (const s of SIGNALS) s.scope = SCOPE[s.id];

// People sign in with these demo accounts. Services use API keys.
const DEMO_PASSWORD = 'segments-demo';
const USERS = [
  { id: 'priya', name: 'Priya', team: 'ops-india', role: 'creator' },
  { id: 'rahul', name: 'Rahul', team: 'ops-india', role: 'creator' },
  { id: 'dana', name: 'Dana', team: 'ops-na', role: 'creator' },
  { id: 'arjun', name: 'Arjun', team: 'data-science', role: 'publisher' },
  { id: 'meera', name: 'Meera', team: 'platform', role: 'admin' }
];
const SERVICE_KEYS = [
  { key: process.env.ADSERVER_KEY || 'demo-adserver', name: 'svc-ad-server', role: 'ad_server', team: 'ad-serving' },
  { key: process.env.REPORTING_KEY || 'demo-viewer', name: 'svc-reporting', role: 'viewer', team: 'reporting' }
];
const TEAM = Object.fromEntries(USERS.map(u => [u.id, u.team]));

const R = (signal, values) => ({ signal, in: values });
const X = (signal, values) => ({ signal, not_in: values });
const S = (id, name, description, owner, rules, extra = {}) => ({ id, name, description, owner, team: TEAM[owner], rules, status: 'live', ...extra });

// Existing segments, as if migrated from current tools.
const SEED_SEGMENTS = [
  S('seg_2041', 'Car shoppers in India', 'People modelled as likely to buy a car, in India.', 'arjun', { all: [R('in_market_auto', ['true']), R('geo_country', ['IN'])] }),
  S('seg_2042', 'Auto readers, brand-safe', 'Automotive pages on brand-safe inventory.', 'priya', { all: [R('page_category', ['autos']), R('brand_safety', ['safe'])] }),
  S('seg_2043', 'Sports fans, US', 'Sports pages read in the US.', 'dana', { all: [R('page_category', ['sports']), R('geo_country', ['US'])] }),
  S('seg_2044', 'Evening entertainment, mobile', 'Entertainment pages on mobile in the evening.', 'rahul', { all: [R('page_category', ['entertainment']), R('device_type', ['mobile']), R('daypart', ['evening'])] }),
  S('seg_2050', 'Mortgage and money readers', 'Personal finance and real estate pages in the US, UK and Canada.', 'dana', { all: [R('page_category', ['personal_finance', 'real_estate']), R('geo_country', ['US', 'UK', 'CA'])] }),
  S('seg_2051', 'Business readers, desktop', 'Business pages read on desktop.', 'dana', { all: [R('page_category', ['business']), R('device_type', ['desktop'])] }),
  S('seg_2052', 'Real estate readers, Canada', 'Real estate pages read in Canada.', 'dana', { all: [R('page_category', ['real_estate']), R('geo_country', ['CA'])] }),
  S('seg_2055', 'Food and drink, morning', 'Food and drink pages in the morning.', 'priya', { all: [R('page_category', ['food_drink']), R('daypart', ['morning'])] }),
  S('seg_2058', 'Tech readers, Germany', 'Technology pages read in Germany.', 'arjun', { all: [R('page_category', ['technology']), R('geo_country', ['DE'])] }),
  S('seg_2060', 'Travel shoppers, UK', 'People modelled as planning travel, in the UK.', 'arjun', { all: [R('in_market_travel', ['true']), R('geo_country', ['UK'])] }),
  S('seg_2063', 'Travel planners, India mobile', 'Travel pages read on mobile in India.', 'priya', { all: [R('page_category', ['travel']), R('geo_country', ['IN']), R('device_type', ['mobile'])] }),
  S('seg_2066', 'Brand-safe sports', 'Sports pages on brand-safe inventory.', 'rahul', { all: [R('page_category', ['sports']), R('brand_safety', ['safe'])] }),
  S('seg_2070', 'Auto readers, India mobile', 'Automotive pages read on mobile in India.', 'rahul', { all: [R('page_category', ['autos']), R('geo_country', ['IN']), R('device_type', ['mobile'])] }),
  S('seg_2072', 'Personal finance readers, UAE', 'Personal finance pages read in the UAE.', 'priya', { all: [R('page_category', ['personal_finance']), R('geo_country', ['AE'])] }),
  S('seg_2077', 'Premium brand-safe inventory', 'Safe tier only. Used by most premium deals.', 'meera', { all: [R('brand_safety', ['safe'])] }),
  S('seg_2081', 'Tech readers, evening', 'Technology pages, evening.', 'dana', { all: [R('page_category', ['technology']), R('daypart', ['evening'])] }),
  S('seg_2084', 'Entertainment, US desktop', 'Entertainment pages on desktop in the US.', 'dana', { all: [R('page_category', ['entertainment']), R('geo_country', ['US']), R('device_type', ['desktop'])] }),
  S('seg_2086', 'Exclude high-risk inventory', 'Everything except the high-risk tier.', 'meera', { all: [X('brand_safety', ['high_risk'])] }),
  S('seg_2088', 'Business and tech, morning', 'Business or technology pages in the morning.', 'arjun', { all: [R('page_category', ['business', 'technology']), R('daypart', ['morning'])] }),
  S('seg_2090', 'Finance-minded users, UK', 'People interested in personal finance, in the UK.', 'arjun', { all: [R('interest_personal_finance', ['true']), R('geo_country', ['UK'])] }),
  S('seg_2092', 'Finance-minded users, India', 'People interested in personal finance, in India.', 'arjun', { all: [R('interest_personal_finance', ['true']), R('geo_country', ['IN'])] }),
  S('seg_2095', 'Night readers, mobile', 'Any page read on mobile at night.', 'rahul', { all: [R('daypart', ['night']), R('device_type', ['mobile'])] }),
  S('seg_2097', 'Cricket season, India', 'Sports pages in India. Draft for the next campaign cycle.', 'priya', { all: [R('page_category', ['sports']), R('geo_country', ['IN'])] }, { status: 'draft' })
];

// Campaigns that already use the segments above: [segment, count].
const ADVERTISERS = ['Brightline Motors', 'Kestrel Bank', 'Northwind Travel', 'Lumen Phones', 'Orchard Foods', 'Vantage Homes', 'Pulse Sports', 'Harbor Insurance'];
const CAMPAIGN_USE = [['seg_2041', 6], ['seg_2042', 4], ['seg_2043', 2], ['seg_2044', 1], ['seg_2050', 2], ['seg_2063', 1], ['seg_2066', 1], ['seg_2070', 2], ['seg_2077', 23]];
const SEED_CAMPAIGNS = [];
const THEMES = ['Spring launch', 'Always-on', 'Retargeting', 'Brand awareness', 'Festive promo', 'Q1 push', 'New store', 'App installs'];
const OPS = ['priya', 'rahul', 'dana'];
for (const [seg, n] of CAMPAIGN_USE) {
  const owner = SEED_SEGMENTS.find(s => s.id === seg).owner;
  for (let i = 0; i < n; i++) {
    const k = SEED_CAMPAIGNS.length, adv = ADVERTISERS[(k * 5) % ADVERTISERS.length];
    SEED_CAMPAIGNS.push({ name: `${adv} ${THEMES[(k * 3) % THEMES.length]}`, advertiser: adv, segment_id: seg,
      owner: OPS.includes(owner) ? owner : OPS[k % 3], status: k % 9 === 8 ? 'paused' : 'active' });
  }
}
for (const c of SEED_CAMPAIGNS) c.team = TEAM[c.owner];

module.exports = { SIGNALS, SEED_SEGMENTS, SEED_CAMPAIGNS, USERS, SERVICE_KEYS, DEMO_PASSWORD, BASE_DAILY_USERS, MIN_REACH };
