import { cleanText } from './jobs.mjs';
import { foldForMatch } from './text-fold.mjs';

export const ALPHA3 = Object.freeze({
  ABW: 'AW', AFG: 'AF', AGO: 'AO', AIA: 'AI', ALA: 'AX', ALB: 'AL', AND: 'AD', ARE: 'AE', ARG: 'AR', ARM: 'AM',
  ASM: 'AS', ATA: 'AQ', ATF: 'TF', ATG: 'AG', AUS: 'AU', AUT: 'AT', AZE: 'AZ', BDI: 'BI', BEL: 'BE', BEN: 'BJ',
  BES: 'BQ', BFA: 'BF', BGD: 'BD', BGR: 'BG', BHR: 'BH', BHS: 'BS', BIH: 'BA', BLM: 'BL', BLR: 'BY', BLZ: 'BZ',
  BMU: 'BM', BOL: 'BO', BRA: 'BR', BRB: 'BB', BRN: 'BN', BTN: 'BT', BVT: 'BV', BWA: 'BW', CAF: 'CF', CAN: 'CA',
  CCK: 'CC', CHE: 'CH', CHL: 'CL', CHN: 'CN', CIV: 'CI', CMR: 'CM', COD: 'CD', COG: 'CG', COK: 'CK', COL: 'CO',
  COM: 'KM', CPV: 'CV', CRI: 'CR', CUB: 'CU', CUW: 'CW', CXR: 'CX', CYM: 'KY', CYP: 'CY', CZE: 'CZ', DEU: 'DE',
  DJI: 'DJ', DMA: 'DM', DNK: 'DK', DOM: 'DO', DZA: 'DZ', ECU: 'EC', EGY: 'EG', ERI: 'ER', ESH: 'EH', ESP: 'ES',
  EST: 'EE', ETH: 'ET', FIN: 'FI', FJI: 'FJ', FLK: 'FK', FRA: 'FR', FRO: 'FO', FSM: 'FM', GAB: 'GA', GBR: 'GB',
  GEO: 'GE', GGY: 'GG', GHA: 'GH', GIB: 'GI', GIN: 'GN', GLP: 'GP', GMB: 'GM', GNB: 'GW', GNQ: 'GQ', GRC: 'GR',
  GRD: 'GD', GRL: 'GL', GTM: 'GT', GUF: 'GF', GUM: 'GU', GUY: 'GY', HKG: 'HK', HMD: 'HM', HND: 'HN', HRV: 'HR',
  HTI: 'HT', HUN: 'HU', IDN: 'ID', IMN: 'IM', IND: 'IN', IOT: 'IO', IRL: 'IE', IRN: 'IR', IRQ: 'IQ', ISL: 'IS',
  ISR: 'IL', ITA: 'IT', JAM: 'JM', JEY: 'JE', JOR: 'JO', JPN: 'JP', KAZ: 'KZ', KEN: 'KE', KGZ: 'KG', KHM: 'KH',
  KIR: 'KI', KNA: 'KN', KOR: 'KR', KWT: 'KW', LAO: 'LA', LBN: 'LB', LBR: 'LR', LBY: 'LY', LCA: 'LC', LIE: 'LI',
  LKA: 'LK', LSO: 'LS', LTU: 'LT', LUX: 'LU', LVA: 'LV', MAC: 'MO', MAF: 'MF', MAR: 'MA', MCO: 'MC', MDA: 'MD',
  MDG: 'MG', MDV: 'MV', MEX: 'MX', MHL: 'MH', MKD: 'MK', MLI: 'ML', MLT: 'MT', MMR: 'MM', MNE: 'ME', MNG: 'MN',
  MNP: 'MP', MOZ: 'MZ', MRT: 'MR', MSR: 'MS', MTQ: 'MQ', MUS: 'MU', MWI: 'MW', MYS: 'MY', MYT: 'YT', NAM: 'NA',
  NCL: 'NC', NER: 'NE', NFK: 'NF', NGA: 'NG', NIC: 'NI', NIU: 'NU', NLD: 'NL', NOR: 'NO', NPL: 'NP', NRU: 'NR',
  NZL: 'NZ', OMN: 'OM', PAK: 'PK', PAN: 'PA', PCN: 'PN', PER: 'PE', PHL: 'PH', PLW: 'PW', PNG: 'PG', POL: 'PL',
  PRI: 'PR', PRK: 'KP', PRT: 'PT', PRY: 'PY', PSE: 'PS', PYF: 'PF', QAT: 'QA', REU: 'RE', ROU: 'RO', RUS: 'RU',
  RWA: 'RW', SAU: 'SA', SDN: 'SD', SEN: 'SN', SGP: 'SG', SGS: 'GS', SHN: 'SH', SJM: 'SJ', SLB: 'SB', SLE: 'SL',
  SLV: 'SV', SMR: 'SM', SOM: 'SO', SPM: 'PM', SRB: 'RS', SSD: 'SS', STP: 'ST', SUR: 'SR', SVK: 'SK', SVN: 'SI',
  SWE: 'SE', SWZ: 'SZ', SXM: 'SX', SYC: 'SC', SYR: 'SY', TCA: 'TC', TCD: 'TD', TGO: 'TG', THA: 'TH', TJK: 'TJ',
  TKL: 'TK', TKM: 'TM', TLS: 'TL', TON: 'TO', TTO: 'TT', TUN: 'TN', TUR: 'TR', TUV: 'TV', TWN: 'TW', TZA: 'TZ',
  UGA: 'UG', UKR: 'UA', UMI: 'UM', URY: 'UY', USA: 'US', UZB: 'UZ', VAT: 'VA', VCT: 'VC', VEN: 'VE', VGB: 'VG',
  VIR: 'VI', VNM: 'VN', VUT: 'VU', WLF: 'WF', WSM: 'WS', YEM: 'YE', ZAF: 'ZA', ZMB: 'ZM', ZWE: 'ZW',
});

export const REGION_CODES = Object.freeze({
  US: Object.freeze({
    AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia',
    HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
    MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey',
    NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina',
    SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
    DC: 'District of Columbia', PR: 'Puerto Rico',
  }),
  CA: Object.freeze({
    AB: 'Alberta', BC: 'British Columbia', MB: 'Manitoba', NB: 'New Brunswick', NL: 'Newfoundland and Labrador', NS: 'Nova Scotia', NT: 'Northwest Territories',
    NU: 'Nunavut', ON: 'Ontario', PE: 'Prince Edward Island', QC: 'Quebec', SK: 'Saskatchewan', YT: 'Yukon',
  }),
  AU: Object.freeze({
    ACT: 'Australian Capital Territory', NSW: 'New South Wales', NT: 'Northern Territory', QLD: 'Queensland', SA: 'South Australia', TAS: 'Tasmania', VIC: 'Victoria', WA: 'Western Australia',
  }),
});

const ALIASES = {
  uk: 'GB', greatbritain: 'GB', britain: 'GB', england: 'GB', scotland: 'GB', wales: 'GB', northernireland: 'GB',
  us: 'US', usa: 'US', unitedstatesofamerica: 'US', america: 'US',
  uae: 'AE', turkey: 'TR', czechrepublic: 'CZ', holland: 'NL', thenetherlands: 'NL', korea: 'KR', republicofkorea: 'KR',
  ivorycoast: 'CI', macedonia: 'MK', swaziland: 'SZ', caboverde: 'CV', hongkong: 'HK', macau: 'MO', macao: 'MO',
  palestine: 'PS', burma: 'MM', myanmar: 'MM', russianfederation: 'RU', vatican: 'VA', vaticancity: 'VA',
};

const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });

function nameVariants(name) {
  const base = String(name);
  const plain = base.replace(/\s*\([^)]*\)/g, '').replace(/\s+SAR China$/, '');
  const saint = plain.replace(/\bSt\.\s*/g, 'Saint ');
  return [base, plain, plain.replace(/&/g, 'and'), saint, saint.replace(/&/g, 'and')];
}

const NAMES = new Map();
for (const alpha2 of Object.values(ALPHA3)) {
  for (const variant of nameVariants(REGION_NAMES.of(alpha2))) {
    const key = foldForMatch(variant);
    if (key && !NAMES.has(key)) NAMES.set(key, alpha2);
  }
}
for (const [alias, alpha2] of Object.entries(ALIASES)) NAMES.set(alias, alpha2);

export function countryCode(text) {
  const raw = String(text ?? '').trim();
  if (/^[A-Z]{3}$/.test(raw) && ALPHA3[raw]) return ALPHA3[raw];
  return NAMES.get(foldForMatch(raw)) ?? null;
}

export function countryName(code) {
  return code ? REGION_NAMES.of(code) : '';
}

function regionKey(country, text) {
  const codes = REGION_CODES[country];
  const name = codes ? codes[String(text ?? '').trim().toUpperCase()] : undefined;
  return foldForMatch(name ?? text);
}

export function sameRegion(country, left, right) {
  const a = regionKey(country, left);
  return a !== '' && a === regionKey(country, right);
}

const ALPHA2 = new Set(Object.values(ALPHA3));
const REGION_NAME_KEYS = new Set(Object.values(REGION_CODES).flatMap((regions) => Object.values(regions).map((name) => foldForMatch(name))));
const WORK_MODES = new Set(['remote', 'anywhere', 'worldwide', 'global', 'hybrid', 'onsite', 'wfh', 'workfromhome', 'fullyremote', 'remoteonly']);

export function parseCountryInput(text) {
  const raw = String(text ?? '').trim();
  const upper = raw.toUpperCase();
  if (/^[A-Za-z]{2}$/.test(raw) && ALPHA2.has(upper)) return upper;
  if (/^[A-Za-z]{3}$/.test(raw) && ALPHA3[upper]) return ALPHA3[upper];
  return countryCode(raw);
}

export function isRegionName(text) {
  const key = foldForMatch(text);
  return key !== '' && REGION_NAME_KEYS.has(key);
}

export function placeParts(text) {
  const parts = cleanText(String(text ?? ''))
    .replace(/\(([^)]*)\)/g, ',$1,')
    .split(/,|\s[-–|/]\s/)
    .map((part) => part.trim())
    .filter((part) => part !== '' && !WORK_MODES.has(foldForMatch(part)));
  const country = parts.length > 0 ? countryCode(parts.at(-1)) : null;
  const rest = country ? parts.slice(0, -1) : parts;
  return {
    country,
    city: country && rest.length > 0 ? rest[0] : null,
    regions: country ? rest.slice(1) : [],
    query: parts.join(', '),
  };
}
