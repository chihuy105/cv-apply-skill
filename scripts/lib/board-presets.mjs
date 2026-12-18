import { descriptionConfirmsCountry, matchBoardLocation, unconfirmedCountryReason } from './location.mjs';
import { UserError } from './store.mjs';

export const BOARD_LOCATION_FILTERS = Object.freeze(['vietnam', 'apac-remote']);

function freezeBoard(board) {
  return Object.freeze({ ...board });
}

function freezePreset(preset) {
  return Object.freeze({
    ...preset,
    boards: Object.freeze(preset.boards.map(freezeBoard)),
  });
}

export const BOARD_PRESETS = Object.freeze([
  freezePreset({
    id: 'vietnam-it',
    label: 'Vietnam IT companies',
    description: '15 tech companies hiring IT roles in Vietnam (Ho Chi Minh City, Hanoi, Da Nang, or Vietnam remote).',
    locationFilter: 'vietnam',
    boards: [
      { source: 'ashby', board: 'doit', company: 'BJAK / Doit', locationFilter: 'vietnam', directApply: true },
      { source: 'greenhouse', board: 'opswat', company: 'OPSWAT', locationFilter: 'vietnam', directApply: false },
      { source: 'greenhouse', board: 'axon', company: 'Axon', locationFilter: 'vietnam', directApply: true },
      { source: 'greenhouse', board: 'worldquant', company: 'WorldQuant', locationFilter: 'vietnam', directApply: true },
      { source: 'greenhouse', board: 'avepoint', company: 'AvePoint', locationFilter: 'vietnam', directApply: false },
      { source: 'greenhouse', board: 'temus', company: 'Temus', locationFilter: 'vietnam', directApply: true },
      { source: 'greenhouse', board: 'flodesk', company: 'Flodesk', locationFilter: 'vietnam', directApply: true },
      { source: 'ashby', board: 'beyondsoft', company: 'Beyondsoft', locationFilter: 'vietnam', directApply: true },
      { source: 'ashby', board: 'skymavis', company: 'Sky Mavis', locationFilter: 'vietnam', directApply: true },
      { source: 'ashby', board: 'what3words', company: 'what3words', locationFilter: 'vietnam', directApply: true },
      { source: 'lever', board: 'Clearer', company: 'Clearer', locationFilter: 'vietnam', directApply: true },
      { source: 'greenhouse', board: 'navervietnam', company: 'NAVER Vietnam', locationFilter: 'vietnam', directApply: true },
      { source: 'ashby', board: 'airtasker', company: 'Airtasker', locationFilter: 'vietnam', directApply: true },
      { source: 'ashby', board: 'thoughtworks', company: 'Thoughtworks', locationFilter: 'vietnam', directApply: true },
      { source: 'ashby', board: 'dedale-intelligence', company: 'Dedale Intelligence', locationFilter: 'vietnam', directApply: true },
    ],
  }),
  freezePreset({
    id: 'apac-remote-it',
    label: 'APAC & global remote IT companies',
    description: '8 tech companies hiring APAC or worldwide remote IT roles (remote jobs without an explicit Vietnam mention are kept for review).',
    locationFilter: 'apac-remote',
    boards: [
      { source: 'greenhouse', board: 'canonical', company: 'Canonical', locationFilter: 'apac-remote', directApply: true },
      { source: 'ashby', board: 'supabase', company: 'Supabase', locationFilter: 'apac-remote', directApply: true },
      { source: 'greenhouse', board: 'cloudflare', company: 'Cloudflare', locationFilter: 'apac-remote', directApply: true },
      { source: 'ashby', board: 'revenuecat', company: 'RevenueCat', locationFilter: 'apac-remote', directApply: true },
      { source: 'ashby', board: 'factory', company: 'Factory', locationFilter: 'apac-remote', directApply: true },
      { source: 'greenhouse', board: 'bitwarden', company: 'Bitwarden', locationFilter: 'apac-remote', directApply: false },
      { source: 'greenhouse', board: 'gitlab', company: 'GitLab', locationFilter: 'apac-remote', directApply: true },
      { source: 'greenhouse', board: 'okx', company: 'OKX', locationFilter: 'apac-remote', directApply: true },
    ],
  }),
]);

export const BOARD_PRESET_IDS = Object.freeze(BOARD_PRESETS.map((preset) => preset.id));

export function getBoardPreset(raw) {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const preset = BOARD_PRESETS.find((item) => item.id === key);
  if (!preset) {
    throw new UserError(`Unknown board preset "${raw ?? ''}". Valid presets: ${BOARD_PRESET_IDS.join(', ')}.`);
  }
  return preset;
}

export function isValidBoardLocationFilter(value) {
  return typeof value === 'string' && BOARD_LOCATION_FILTERS.includes(value);
}

export { descriptionConfirmsCountry, matchBoardLocation, unconfirmedCountryReason };
