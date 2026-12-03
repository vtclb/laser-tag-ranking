// Changelog (Codex): safe rounds parsing, home snapshot top5/stats normalization, and battles/rounds consistency for Home/GameDay summaries.
import seasonsConfig from './seasons.config.js?v=20261202-winter1';
import { jsonp } from './utils.js';
import { leagueLabelUA, normalizeLeague as normalizeLeagueName, normalizeLeagueKey } from './naming.js';
import { rankFromPoints as rankFromPointsByRules } from './rankRules.js';
import { makeDataStatus } from './dataStatus.js';
import { debugLog, debugWarn } from './debug.js';
import { buildAchievementProfile, buildAchievementStandings } from './achievementEngine.js?v=20260908-log-dates1';

const cache = new Map();
const inFlight = new Map();
const STORAGE_PREFIX = 'lt_cache_v2::';
const SHEET_CACHE_VERSION = 'sheets-20260905-avatars1';
const STATIC_SEASON_CACHE_VERSION = 'static-seasons-20261202-autumn2026';
const STATIC_SEASON_CACHE = new Map();
let homeGamesParseCache = { ts: 0, key: '', rows: [] };
const parsedMatchesCache = new WeakMap();
const parsedLogsCache = new WeakMap();

const GAME_WIN_POINTS = 20;
const MVP_BONUS_POINTS = { mvp1: 12, mvp2: 7, mvp3: 3 };
const RANK_POINT_PENALTIES = { F: 0, E: -4, D: -6, C: -8, B: -10, A: -12, S: -14 };
const MAX_SAFE_LOG_ROWS = 5000;
const SHEET_READ_TIMEOUT_MS = 25_000;

const TTL = {
  home: 60_000,
  ratings: 60_000,
  leagueSnapshot: 60_000,
  seasonDashboard: 60_000,
  gameday: 15_000,
  profile: 120_000,
  seasonMaster: 300_000,
  sheet: 60_000,
  avatars: 120_000,
  config: 300_000
};

const SHEET_RANGES = {
  kids: 'A1:Z10000',
  sundaygames: 'A1:Z10000',
  games: 'A1:Z10000',
  logs: 'A1:Z5000',
  avatars: 'A1:Z2000',
  autumn2025: 'A1:Z5000',
  ocinb2025: 'A1:Z5000',
  summer2025: 'A1:Z5000',
  winter2025: 'A1:Z5000',
  winter202526: 'A1:Z5000',
  archive: 'A1:Z5000'
};
const SHEET_ALIASES = {
  ocinb2025: ['autumn2025', 'OcInB2025', 'ОСІНЬ2025', 'ocinb2025 '],
  autumn2025: ['ocinb2025', 'OcInB2025', 'ОСІНЬ2025', 'ocinb2025 '],
  archive: ['Архів'],
  архів: ['archive']
};
const RANK_META = {
  S: { label: 'S', cssClass: 'rank-S', themeVars: { '--rank-color': '#9c27b0', '--rank-glow': 'rgba(156,39,176,.45)' } },
  A: { label: 'A', cssClass: 'rank-A', themeVars: { '--rank-color': '#e91e63', '--rank-glow': 'rgba(233,30,99,.4)' } },
  B: { label: 'B', cssClass: 'rank-B', themeVars: { '--rank-color': '#ffb300', '--rank-glow': 'rgba(255,179,0,.38)' } },
  C: { label: 'C', cssClass: 'rank-C', themeVars: { '--rank-color': '#4fc3f7', '--rank-glow': 'rgba(79,195,247,.35)' } },
  D: { label: 'D', cssClass: 'rank-D', themeVars: { '--rank-color': '#777', '--rank-glow': 'rgba(119,119,119,.3)' } },
  E: { label: 'E', cssClass: 'rank-E', themeVars: { '--rank-color': '#666', '--rank-glow': 'rgba(102,102,102,.28)' } },
  F: { label: 'F', cssClass: 'rank-F', themeVars: { '--rank-color': '#444', '--rank-glow': 'rgba(68,68,68,.22)' } }
};
const RANK_PRIORITY = { S: 0, A: 1, B: 2, C: 3, D: 4, E: 5, F: 6 };
const MAX_BATTLES_PER_GAME = 7;
const ARCHIVE_LIMIT_ROWS = 1000;
const SEASON_MASTER_API_URL = 'https://script.google.com/macros/s/AKfycbzIuGIL5xC2gIhHKypLzTcz6ORApWZ-Q3uOqSlEZvZ6DriCmOSC24NgjXSYmZVP_QLgeA/exec';
const seasonCache = {};


function normalizePlayerKey(value = '') {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}
function normalizeHeader(value = '') { return normalizePlayerKey(value); }
function normalizeLeague(league = '') {
  return normalizeLeagueName(league);
}

function selectPlayerRowByLeague(players = [], targetNick = '', profileLeagueContext = '') {
  const normalizedNick = normalizePlayerKey(targetNick);
  const targetLeague = normalizeLeagueKey(profileLeagueContext);
  const sameNick = (Array.isArray(players) ? players : [])
    .filter((player) => normalizePlayerKey(player?.nickname || player?.Nickname || player?.nick || player?.Player) === normalizedNick);
  if (!sameNick.length) return null;

  const sameLeague = sameNick.filter((player) => normalizeLeagueKey(player?.League || player?.league || player?.league_id || player?.lg) === targetLeague);
  if (sameLeague.length) return sameLeague[0];

  const unknownLeague = sameNick.filter((player) => !normalizeLeagueKey(player?.League || player?.league || player?.league_id || player?.lg));
  if (unknownLeague.length && sameNick.length === 1) return unknownLeague[0];
  return null;
}
export function toNumber(value, fallback = null) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value === null || value === undefined) return fallback;
  const normalized = String(value).replace(',', '.').trim();
  if (!normalized) return fallback;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function parseNickList(raw = '') {
  const cleaned = String(raw || '')
    .replace(/[\[\]"]+/g, '')
    .replace(/\r?\n/g, ',')
    .replace(/\s*\/\s*/g, ',');
  return cleaned.split(/[;,|,]/).map((p) => p.trim()).filter(Boolean);
}
function safeErrorMessage(error, fallback = 'Не вдалося завантажити дані') {
  if (!error) return fallback;
  const message = error.message || String(error) || fallback;
  if (/завеликий аргумент/i.test(message)) return 'Запит завеликий для API. Спробуйте менший діапазон або інший сезон.';
  return message;
}

async function fetchSeasonMasterApi(params = {}, timeoutMs = 12_000) {
  const action = String(params.action || '').trim();
  if (!action) throw new Error('Season API action is required');
  const query = new URLSearchParams({ ...params, action });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${SEASON_MASTER_API_URL}?${query.toString()}`, {
      method: 'GET',
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (String(payload?.status || '').toUpperCase() === 'ERR') {
      throw new Error(payload.message || 'Season API error');
    }
    return payload;
  } catch (error) {
    if ((error?.name || '').includes('Abort')) throw new Error('Season API недоступний / timeout');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function pickFirst(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== '') return value;
  }
  return null;
}

export function normalizeSeasonPlayerRow(row = {}) {
  const source = (row && typeof row === 'object') ? row : {};
  const normalizedMap = Object.entries(source).reduce((acc, [key, value]) => {
    acc[normalizeHeader(key)] = value;
    return acc;
  }, {});
  const getField = (...aliases) => pickFirst(...aliases.map((alias) => normalizedMap[normalizeHeader(alias)]));

  const league = normalizeLeague(pickFirst(getField('league', 'league_id', 'lg'), source.league, source.League, source.league_id, source.lg));
  const nickname = String(pickFirst(getField('nickname', 'nick', 'player'), source.nickname, source.Nickname, source.nick, source.Player, source.player) || '').trim();
  const wins = toNumber(pickFirst(getField('wins'), source.wins, source.Wins), null);
  const losses = toNumber(pickFirst(getField('losses'), source.losses, source.Losses), null);
  const draws = toNumber(pickFirst(getField('draws'), source.draws, source.Draws), null);
  const mvp1 = toNumber(pickFirst(getField('mvp1'), source.mvp1, source.MVP1), null);
  const mvp2 = toNumber(pickFirst(getField('mvp2'), source.mvp2, source.MVP2), null);
  const mvp3 = toNumber(pickFirst(getField('mvp3'), source.mvp3, source.MVP3), null);
  const mvpTotal = toNumber(pickFirst(getField('mvp_total', 'mvp'), source.mvp_total, source.MVP_total, source.MVP, source.mvp), null);
  const hasMvpBreakdown = [mvp1, mvp2, mvp3].some(Number.isFinite);
  const ratingEndValue = toNumber(pickFirst(getField('rating_end', 'rating', 'points'), source.rating_end, source.Rating_end, source.rating, source.Rating, source.points, source.Points), null);
  const rawRank = pickFirst(getField('rank_final', 'rank', 'rank_letter'), source.rank_final, source.Rank_final, source.rankLetter, source.rank, source.Rank);
  const rankValue = rawRank && typeof rawRank === 'object'
    ? pickFirst(rawRank.label, rawRank.rank, rawRank.value)
    : rawRank;
  const explicitPlace = toNumber(pickFirst(getField('place', 'place_final', 'final_place'), source.place, source.Place, source.finalPlace), null);
  // Legacy season masters store the final position as a number in Rank_final.
  const legacyRankPlace = toNumber(rankValue, null);
  const rawPlace = Number.isFinite(explicitPlace) ? explicitPlace : legacyRankPlace;
  const rankFinal = parseRankLetter(rankValue) || (Number.isFinite(ratingEndValue) ? rankFromPoints(ratingEndValue) : null);

  return {
    ...source,
    league,
    nickname,
    matches: toNumber(pickFirst(getField('matches', 'games', 'played'), source.matches, source.Matches, source.games, source.Games), null),
    wins,
    draws,
    losses,
    win_rate: toNumber(pickFirst(getField('winrate_%', 'winrate', 'win_rate'), source.winrate, source.win_rate, source.Winrate), null),
    mvp1,
    mvp2,
    mvp3,
    mvp_total: Number.isFinite(mvpTotal)
      ? mvpTotal
      : (hasMvpBreakdown
        ? [mvp1, mvp2, mvp3].reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0)
        : null),
    rounds: toNumber(pickFirst(getField('rounds'), source.rounds, source.Rounds), null),
    rating_start: toNumber(pickFirst(getField('rating_start'), source.rating_start, source.Rating_start), null),
    rating_end: ratingEndValue,
    rating_delta: toNumber(pickFirst(getField('rating_delta', 'delta', 'points_delta'), source.rating_delta, source.Rating_delta, source.delta, source.Delta), null),
    place: Number.isFinite(rawPlace) && rawPlace > 0 ? rawPlace : null,
    rank_final: rankFinal
  };
}

function dedupeSeasonPlayers(players = []) {
  const rows = Array.isArray(players) ? players : [];
  const map = new Map();
  const pickBetter = (a, b) => {
    const aRank = Boolean(parseRankLetter(a.rank_final));
    const bRank = Boolean(parseRankLetter(b.rank_final));
    if (aRank !== bRank) return aRank ? a : b;
    const ratingDiff = (a.rating_end ?? -1e9) - (b.rating_end ?? -1e9);
    if (ratingDiff !== 0) return ratingDiff > 0 ? a : b;
    const matchesDiff = (a.matches || 0) - (b.matches || 0);
    if (matchesDiff !== 0) return matchesDiff > 0 ? a : b;
    return a;
  };

  rows.forEach((player) => {
    if (!player?.league || !player?.nickname) return;
    const key = `${player.league}::${normalizeHeader(player.nickname)}`;
    map.set(key, map.has(key) ? pickBetter(map.get(key), player) : player);
  });
  return [...map.values()];
}

function mapRowsByLeague(rows = [], mapper = (value) => value) {
  const grouped = { kids: [], sundaygames: [] };
  rows.forEach((row) => {
    const league = normalizeLeague(pickFirst(row?.league, row?.League, row?.league_id, row?.lg)) || 'kids';
    grouped[league].push(mapper(row));
  });
  return grouped;
}


function parseNullableNumber(value) {
  return toNumber(value, null);
}

function buildNormalizedRowMap(row = {}) {
  const source = (row && typeof row === 'object') ? row : {};
  return Object.entries(source).reduce((acc, [key, value]) => {
    acc[normalizeHeader(key)] = value;
    return acc;
  }, {});
}

function firstRawFromAliases(row = {}, aliases = []) {
  const normalizedMap = buildNormalizedRowMap(row);
  for (const alias of aliases) {
    const value = normalizedMap[normalizeHeader(alias)];
    if (value !== undefined && value !== null && String(value).trim() !== '') return value;
  }
  return null;
}

function firstNumberFromAliases(row = {}, aliases = []) {
  const normalizedMap = buildNormalizedRowMap(row);

  for (const alias of aliases) {
    const parsed = parseNullableNumber(normalizedMap[normalizeHeader(alias)]);
    if (parsed !== null) return parsed;
  }
  return null;
}

function parseRankLetter(value) {
  const raw = String(value ?? '').trim().toUpperCase();
  if (!raw) return null;
  const letterMatch = raw.match(/[SABCDEF]/);
  return letterMatch ? letterMatch[0] : null;
}

function resolveSeasonRank(row = {}, ratingEnd = null) {
  const explicitRaw = firstRawFromAliases(row, [
    'Rank',
    'rank',
    'Rank_letter',
    'rank_letter',
    'rank_tier',
    'Rank_tier',
    'Rank_final',
    'rank_final',
    'Final_rank',
    'final_rank',
    'Tier',
    'tier'
  ]);
  const explicitLetter = parseRankLetter(explicitRaw);
  if (explicitLetter) return explicitLetter;

  const explicitNumeric = parseNullableNumber(explicitRaw);
  if (Number.isFinite(explicitNumeric) && explicitNumeric >= 150) return rankFromPoints(explicitNumeric);
  if (Number.isFinite(ratingEnd)) return rankFromPoints(ratingEnd);
  return null;
}

function resolveSeasonTitle(seasonMaster = {}, seasonId = '') {
  const meta = seasonMaster?.sections?.season_meta || {};
  return String(
    pickFirst(
      meta.title,
      meta.Title,
      meta.season_title,
      meta.Season_title,
      meta.season_name,
      meta.Season,
      meta.season,
      seasonMaster?.seasonTitle,
      seasonMaster?.seasonId,
      seasonId
    ) || seasonId
  ).trim();
}

function hasMeaningfulSeasonStats(entry = {}) {
  if (entry.inactive === true) return false;
  const finite = (value) => Number.isFinite(value);
  const signals = [
    entry.ratingStart,
    entry.ratingEnd,
    entry.delta,
    entry.matches,
    entry.wins,
    entry.losses,
    entry.draws,
    entry.winRate,
    entry.mvpTotal,
    entry.place,
    entry.rounds
  ].filter(finite).length;
  const hasWld = [entry.wins, entry.losses, entry.draws].some(finite);
  const hasRatingPair = finite(entry.ratingStart) && finite(entry.ratingEnd);
  const hasPlayableVolume = finite(entry.matches) || finite(entry.rounds);
  return signals >= 2 || (hasWld && hasPlayableVolume) || hasRatingPair;
}

function buildSeasonEntry(row = {}, { seasonId = '', seasonTitle = '', nickname = '', profileLeagueContext = '' } = {}) {
  const league = normalizeLeague(pickFirst(row.league, row.League, row.league_id, row.lg, profileLeagueContext));
  const ratingStart = firstNumberFromAliases(row, ['Rating_start', 'rating_start', 'Start_rating', 'start_rating', 'Start points', 'start points']);
  const ratingEnd = firstNumberFromAliases(row, ['Rating_end', 'rating_end', 'Final_rating', 'final_rating', 'Rating', 'rating', 'Points', 'points']);
  const deltaRaw = firstNumberFromAliases(row, ['Rating_delta', 'rating_delta', 'Delta', 'delta', 'Points_delta', 'points_delta']);
  const matches = firstNumberFromAliases(row, ['Matches', 'matches', 'Games', 'games', 'Played', 'played']);
  const wins = firstNumberFromAliases(row, ['Wins', 'wins', 'Win', 'win']);
  const losses = firstNumberFromAliases(row, ['Losses', 'losses', 'Lose', 'lose']);
  const draws = firstNumberFromAliases(row, ['Draws', 'draws', 'Draw', 'draw', 'Ties', 'ties', 'Tie', 'tie', 'Нічиї', 'Нічия', 'ничьи', 'ничья']);
  const winRateRaw = firstNumberFromAliases(row, ['Winrate_%', 'winrate_%', 'WR%', 'wr%', 'Winrate', 'winrate', 'Win_rate', 'win_rate', 'WR', 'wr']);
  const mvp1 = firstNumberFromAliases(row, ['MVP1', 'mvp1', 'Top1', 'top1']);
  const mvp2 = firstNumberFromAliases(row, ['MVP2', 'mvp2', 'Top2', 'top2']);
  const mvp3 = firstNumberFromAliases(row, ['MVP3', 'mvp3', 'Top3', 'top3']);
  const mvpTotalRaw = firstNumberFromAliases(row, ['MVP_total', 'mvp_total', 'MVP total', 'mvp total', 'MVP', 'mvp']);
  const hasMvpBreakdown = [mvp1, mvp2, mvp3].some((value) => Number.isFinite(value));
  const mvpTotal = Number.isFinite(mvpTotalRaw)
    ? mvpTotalRaw
    : (hasMvpBreakdown ? [mvp1, mvp2, mvp3].reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0) : null);
  const rounds = firstNumberFromAliases(row, ['Rounds', 'rounds', 'Battles', 'battles']);
  const placeRaw = firstNumberFromAliases(row, ['Place', 'place', 'Place_final', 'place_final', 'Final_place', 'final_place', 'Position', 'position']);
  const place = Number.isFinite(placeRaw) && placeRaw > 0 ? placeRaw : null;
  const delta = Number.isFinite(deltaRaw)
    ? deltaRaw
    : (Number.isFinite(ratingStart) && Number.isFinite(ratingEnd) ? ratingEnd - ratingStart : null);
  const rank = resolveSeasonRank(row, ratingEnd);
  const normalizedNick = String(pickFirst(row.nickname, row.Nickname, row.nick, row.Player, row.player, nickname) || '').trim();
  const computedWinRate = Number.isFinite(matches) && matches > 0 && Number.isFinite(wins) ? Number(((wins / matches) * 100).toFixed(1)) : null;
  const winRate = Number.isFinite(winRateRaw)
    ? (winRateRaw <= 1 ? Number((winRateRaw * 100).toFixed(1)) : winRateRaw)
    : computedWinRate;

  return {
    seasonId,
    seasonTitle: seasonTitle || seasonId,
    league: league || profileLeagueContext || 'kids',
    leagueLabel: leagueLabelUA(league || profileLeagueContext || 'kids'),
    nickname: normalizedNick,
    inactive: row.inactive === true,
    ratingStart,
    ratingEnd,
    delta,
    matches,
    wins,
    losses,
    draws,
    winRate,
    mvp1,
    mvp2,
    mvp3,
    mvpTotal,
    rounds,
    place,
    rank,
    games: matches,
    top1: mvp1,
    top2: mvp2,
    top3: mvp3,
    ratingDelta: delta,
    winrate: winRate,
    finalPlace: place,
    points: ratingEnd
  };
}

function isValidSeasonEntry(entry = {}, { targetNick = '', profileLeagueContext = '' } = {}) {
  const nickMatches = normalizePlayerKey(entry.nickname) === normalizePlayerKey(targetNick);
  const leagueMatches = !profileLeagueContext || normalizeLeagueKey(entry.league) === normalizeLeagueKey(profileLeagueContext);
  const hasSeasonIdentity = Boolean(String(entry.seasonId || '').trim() && String(entry.seasonTitle || '').trim());
  return nickMatches && leagueMatches && hasSeasonIdentity && hasMeaningfulSeasonStats(entry);
}

function collapseMeta(metaSection) {
  if (Array.isArray(metaSection)) {
    if (metaSection[0] && typeof metaSection[0] === 'object' && !Array.isArray(metaSection[0])) return metaSection[0];
    return metaSection.reduce((acc, row) => {
      if (!row || typeof row !== 'object') return acc;
      const key = pickFirst(row.key, row.Key, row.name, row.Name, row.field, row.Field);
      const value = pickFirst(row.value, row.Value, row.val, row.Val, row.data, row.Data);
      if (key) acc[String(key).trim()] = value;
      return acc;
    }, {});
  }
  return (metaSection && typeof metaSection === 'object') ? metaSection : {};
}

function normalizeSeasonMasterPayload(payload, seasonId = '') {
  if (payload && typeof payload === 'object') {
    if (payload.data) return normalizeSeasonMasterPayload(payload.data, seasonId);
    if (payload.result) return normalizeSeasonMasterPayload(payload.result, seasonId);
  }

  if (!payload || typeof payload !== 'object') {
    return {
      seasonId,
      sections: { season_meta: {}, league_summary: { kids: {}, sundaygames: {} }, awards: { kids: [], sundaygames: [] }, series_summary: { kids: [], sundaygames: [] }, players: [] }
    };
  }

  const sourceSections = payload.sections && typeof payload.sections === 'object' ? payload.sections : {};
  const season_meta = collapseMeta(sourceSections.season_meta);

  const league_summary = { kids: {}, sundaygames: {} };
  const summaryRows = Array.isArray(sourceSections.league_summary) ? sourceSections.league_summary : [];
  summaryRows.forEach((row) => {
    const league = normalizeLeague(pickFirst(row?.league, row?.League, row?.league_id, row?.lg));
    if (!league) return;
    league_summary[league] = { ...(row || {}), league };
  });

  const awards = mapRowsByLeague(Array.isArray(sourceSections.awards) ? sourceSections.awards : [], (row) => ({ ...(row || {}) }));
  const series_summary = mapRowsByLeague(Array.isArray(sourceSections.series_summary) ? sourceSections.series_summary : (Array.isArray(sourceSections.series) ? sourceSections.series : []), (row) => ({ ...(row || {}) }));
  const players = dedupeSeasonPlayers((Array.isArray(sourceSections.players) ? sourceSections.players : []).map(normalizeSeasonPlayerRow));

  return {
    seasonId: payload.season || payload.seasonId || seasonId,
    sections: { season_meta, league_summary, awards, series_summary, players }
  };
}

export function normalizeStaticSeasonMaster(staticData = {}, seasonId = '') {
  if (!staticData || typeof staticData !== 'object') return null;

  const league_summary = [];
  const awards = [];
  const players = [];
  Object.entries(staticData.leagues || {}).forEach(([leagueId, leagueData]) => {
    const league = normalizeLeague(leagueId);
    if (!league || !leagueData || typeof leagueData !== 'object') return;
    league_summary.push({ ...(leagueData.summary || {}), league });
    if (Array.isArray(leagueData.awards)) {
      leagueData.awards.forEach((row) => awards.push({ ...(row || {}), league: normalizeLeague(row?.league || league) || league }));
    }
    (Array.isArray(leagueData.table) ? leagueData.table : []).forEach((row) => {
      players.push({
        inactive: row.inactive === true,
        Season: staticData.seasonId || seasonId,
        League: league,
        Nickname: row.nick || row.nickname || row.Nickname,
        Place: row.place || row.finalPlace,
        Points: row.points,
        Rating_start: row.ratingStart,
        Rating_end: row.ratingEnd || row.points,
        Rating_delta: row.ratingDelta ?? row.delta,
        Games: row.games || row.matches,
        Rounds: row.battles ?? row.rounds,
        Wins: row.wins,
        Losses: row.losses,
        Draws: row.draws,
        Winrate: row.winRate ?? row.winrate,
        MVP1: row.mvp1 ?? row.mvp,
        MVP2: row.mvp2,
        MVP3: row.mvp3,
        MVP_total: row.mvpTotal,
        Rank: row.rankLetter || row.rank?.label
      });
    });
  });

  const sourceSections = staticData.sections && typeof staticData.sections === 'object'
    ? staticData.sections
    : {};
  const sourceSummary = Array.isArray(sourceSections.league_summary)
    ? sourceSections.league_summary
    : Object.values(sourceSections.league_summary || {});
  const sourceAwards = Array.isArray(sourceSections.awards)
    ? sourceSections.awards
    : Object.values(sourceSections.awards || {}).flatMap((rows) => Array.isArray(rows) ? rows : []);
  const sourcePlayers = Array.isArray(sourceSections.players) ? sourceSections.players : [];

  return normalizeSeasonMasterPayload({
    seasonId: staticData.seasonId || seasonId,
    sections: {
      season_meta: sourceSections.season_meta || {
        season: staticData.seasonId || seasonId,
        title: staticData.seasonTitle || seasonId,
        ...(staticData.period || {})
      },
      league_summary: [...league_summary, ...sourceSummary],
      awards: [...awards, ...sourceAwards],
      series_summary: Array.isArray(sourceSections.series_summary) ? sourceSections.series_summary : [],
      players: [...players, ...sourcePlayers]
    }
  }, seasonId);
}


export function rankFromPoints(points = 0) {
  return rankFromPointsByRules(points);
}

export function rankMeta(rank = 'F') { return RANK_META[rank] || RANK_META.F; }

function rankPenaltyForPoints(points = 0) {
  const rank = rankFromPoints(points);
  return RANK_POINT_PENALTIES[rank] ?? 0;
}

function isRankBetter(nextRank = null, currentRank = null) {
  const next = String(nextRank || '').trim().toUpperCase();
  if (!next || !Object.hasOwn(RANK_PRIORITY, next)) return false;
  const current = String(currentRank || '').trim().toUpperCase();
  if (!current || !Object.hasOwn(RANK_PRIORITY, current)) return true;
  return RANK_PRIORITY[next] < RANK_PRIORITY[current];
}

function readCache(key, ttlMs) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > ttlMs) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function readCacheEntry(key, ttlMs) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > ttlMs) {
    cache.delete(key);
    return null;
  }
  return { value: hit.value, ts: hit.ts };
}
function readStorageCache(key, ttlMs) {
  const isSeasonMaster = key.startsWith('season-master:');
  const isDerivedSession = isSeasonMaster
    || key.startsWith('league-live-current:')
    || key.startsWith('gameday-full:');
  if ((!key.startsWith('sheet:') && !key.startsWith('home:') && !isDerivedSession) || typeof window === 'undefined') return null;
  const storageKey = `${STORAGE_PREFIX}${key}`;
  const sources = isDerivedSession ? [window.sessionStorage] : [window.sessionStorage, window.localStorage];
  for (const storage of sources) {
    try {
      const raw = storage.getItem(storageKey);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (!parsed?.ts || Date.now() - parsed.ts > ttlMs) {
        storage.removeItem(storageKey);
        continue;
      }
      return parsed.data ?? null;
    } catch {
      storage.removeItem(storageKey);
    }
  }
  return null;
}

function writeStorageCache(key, value) {
  const isSeasonMaster = key.startsWith('season-master:');
  const isDerivedSession = isSeasonMaster
    || key.startsWith('league-live-current:')
    || key.startsWith('gameday-full:');
  if ((!key.startsWith('sheet:') && !key.startsWith('home:') && !isDerivedSession) || typeof window === 'undefined') return;
  const payload = JSON.stringify({ ts: Date.now(), data: value });
  const storageKey = `${STORAGE_PREFIX}${key}`;
  try { window.sessionStorage.setItem(storageKey, payload); } catch {}
  if (!isDerivedSession) {
    try { window.localStorage.setItem(storageKey, payload); } catch {}
  }
}

function writeCache(key, value) {
  cache.set(key, { ts: Date.now(), value });
  writeStorageCache(key, value);
  return value;
}

async function withInFlight(key, loader) {
  if (inFlight.has(key)) return inFlight.get(key);
  const promise = Promise.resolve().then(loader);
  inFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  }
}

async function gasPost(payload = {}, timeoutMs = 12_000) {
  const config = await loadSeasonsConfig();
  const gasUrl = config?.gasEndpoint || config?.endpoints?.gasUrl;
  if (!gasUrl) throw new Error('GAS endpoint не налаштований');
  const action = String(payload?.action || '').trim();
  if (!action) throw new Error('GAS action is required');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...payload, action }),
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = await response.json();
    if (json?.status && json.status !== 'OK') throw new Error(json?.message || 'GAS error');
    return json;
  } catch (error) {
    if ((error?.name || '').includes('Abort')) throw new Error('GAS недоступний / timeout');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeGasPayload(payload = {}) {
  if (Array.isArray(payload)) return { values: payload };
  if (payload && typeof payload === 'object') return payload;
  return { payload };
}

async function gasGetJsonp(params = {}, timeoutMs = 12_000) {
  const config = await loadSeasonsConfig();
  const gasUrl = config?.gasEndpoint || config?.endpoints?.gasUrl;
  if (!gasUrl) throw new Error('GAS endpoint не налаштований');
  const action = String(params?.action || '').trim();
  if (!action) throw new Error('GAS action is required');
  const requestParams = { ...params, action };
  debugLog('[dataHub] GAS JSONP request', { gasUrl, action, params: requestParams });

  try {
    const raw = await jsonp(gasUrl, requestParams, timeoutMs);
    const response = normalizeGasPayload(raw);
    debugLog('[dataHub] GAS JSONP response', { action, status: response?.status, message: response?.message });
    return response;
  } catch (error) {
    if (String(error?.message || '').includes('JSONP timeout')) {
      debugLog('[dataHub] GAS JSONP timeout', { action, gasUrl, params: requestParams, error: String(error?.message || error) });
      throw new Error('GAS недоступний / timeout');
    }
    throw error;
  }
}

async function readSheetAll(sheetName) {
  return gasGetJsonp({ action: 'getSheetRaw', sheet: sheetName, limitRows: 5000 });
}

async function readSheetRange(sheetName, rangeA1) {
  const match = String(rangeA1 || '').match(/:([A-Z]+)(\d+)$/i);
  const limitRows = match ? Number(match[2]) : undefined;
  return gasGetJsonp({ action: 'getSheetRaw', sheet: sheetName, limitRows });
}

function normalizeSheetPayload(payload) {
  if (Array.isArray(payload)) {
    const header = Array.isArray(payload[0]) ? payload[0].map((value) => String(value)) : [];
    const rows = header.length ? payload.slice(1) : [];
    return { header, rows };
  }

  if (!payload || typeof payload !== 'object') return { header: [], rows: [] };

  if (Array.isArray(payload.header) || Array.isArray(payload.rows)) {
    const header = Array.isArray(payload.header) ? payload.header.map((value) => String(value)) : [];
    const rows = Array.isArray(payload.rows) ? payload.rows : [];
    return { header, rows };
  }

  if (Array.isArray(payload.values)) {
    const header = Array.isArray(payload.values[0]) ? payload.values[0].map((value) => String(value)) : [];
    const rows = header.length ? payload.values.slice(1) : [];
    return { header, rows };
  }

  if (payload.data) {
    const normalized = normalizeSheetPayload(payload.data);
    if (normalized.header.length || normalized.rows.length) return normalized;
  }

  if (payload.result) {
    const normalized = normalizeSheetPayload(payload.result);
    if (normalized.header.length || normalized.rows.length) return normalized;
  }

  return { header: [], rows: [] };
}

function normalizeGetSheetRawResponse(payload = {}, sheetName = '') {
  if (payload?.data || payload?.result) {
    return normalizeGetSheetRawResponse(payload.data || payload.result, sheetName);
  }

  if (payload && typeof payload === 'object' && Array.isArray(payload.header) && Array.isArray(payload.rows)) {
    return {
      status: payload?.status || 'OK',
      sheet: sheetName,
      header: payload.header.map((value) => String(value)),
      rows: payload.rows
    };
  }

  if (payload && typeof payload === 'object' && Array.isArray(payload.values)) {
    const header = Array.isArray(payload.values[0]) ? payload.values[0].map((value) => String(value)) : [];
    const rows = header.length ? payload.values.slice(1) : [];
    return { status: payload?.status || 'OK', sheet: sheetName, header, rows };
  }

  if (Array.isArray(payload)) {
    const header = Array.isArray(payload[0]) ? payload[0].map((value) => String(value)) : [];
    const rows = header.length ? payload.slice(1) : [];
    return { status: 'OK', sheet: sheetName, header, rows };
  }

  throw new Error(`Некоректний формат таблиці: ${sheetName} (missing header/rows)`);
}

async function readStaticSeason(seasonId) {
  if (!seasonId || typeof fetch !== 'function') return null;
  if (STATIC_SEASON_CACHE.has(seasonId)) return STATIC_SEASON_CACHE.get(seasonId);
  const candidates = [...new Set([
    String(seasonId),
    String(seasonId).replaceAll('_', '-'),
    String(seasonId).replaceAll('-', '_')
  ])];
  for (const candidate of candidates) {
    try {
      const archiveUrl = new URL(`../data/seasons/${encodeURIComponent(candidate)}.json?v=${STATIC_SEASON_CACHE_VERSION}`, import.meta.url);
      const response = await fetch(archiveUrl.href, { cache: 'force-cache' });
      if (!response.ok) continue;
      const data = await response.json();
      STATIC_SEASON_CACHE.set(seasonId, data);
      return data;
    } catch {
      // Try the next known archive filename convention.
    }
  }
  return null;
}

export async function loadSeasonsConfig() {
  const cached = readCache('config', TTL.config);
  if (cached) return cached;
  const mappedSeasons = (seasonsConfig.seasons || []).map((season) => ({
    ...season,
    sources: season.sources || {}
  }));
  return writeCache('config', { ...seasonsConfig, seasons: mappedSeasons });
}

function getSeasonById(config, seasonId) {
  const list = config.seasons.filter((s) => s.enabled !== false);
  return list.find((s) => s.id === seasonId) || list.find((s) => s.id === config.currentSeasonId) || list[0];
}

function getSeasonByDate(config, isoDate = new Date().toISOString().slice(0, 10)) {
  const found = config.seasons.find((s) => s.enabled !== false && s.dateStart && s.dateEnd && isoDate >= s.dateStart && isoDate <= s.dateEnd);
  return found || getSeasonById(config, config.currentSeasonId);
}

async function gasCall(action, params = {}, timeoutMs = 12_000, ttlMs = TTL.sheet) {
  const key = `gas:${action}:${JSON.stringify(params)}`;
  const cached = readCache(key, ttlMs);
  if (cached) return cached;
  if (inFlight.has(key)) return inFlight.get(key);

  const promise = (async () => {
    let lastError = null;
    for (let i = 0; i < 2; i += 1) {
      try {
        const payload = await gasGetJsonp({ action, ...params }, timeoutMs);
        return writeCache(key, payload);
      } catch (error) {
        lastError = error;
      }
    }
    if ((lastError?.name || '').includes('Abort')) throw new Error('GAS недоступний / timeout');
    throw new Error(safeErrorMessage(lastError));
  })();

  inFlight.set(key, promise);
  try { return await promise; } finally { inFlight.delete(key); }
}

function resolveSheetReadLimits(sheetName, options = {}) {
  const canonical = normalizeHeader(sheetName).replace(/\s+/g, '');
  const range = SHEET_RANGES[canonical] || SHEET_RANGES[normalizeHeader(sheetName)] || '';
  const requestedLimitRows = Number(options.limitRows);
  const isArchiveSheet = ['archive', 'архів'].includes(normalizeHeader(sheetName));
  const outputLimitRows = isArchiveSheet
    ? Math.min(ARCHIVE_LIMIT_ROWS, Number.isFinite(requestedLimitRows) && requestedLimitRows > 0 ? requestedLimitRows : ARCHIVE_LIMIT_ROWS)
    : null;
  const rangeMatch = String(range).match(/:([A-Z]+)(\d+)$/i);
  const rangeLimitRows = rangeMatch ? Number(rangeMatch[2]) : undefined;
  // An explicit page limit must not be inflated by the legacy range ceiling.
  // Inflating small live reads to 10k rows made cold GAS requests exceed JSONP timeout.
  const requestedEffectiveLimitRows = Number.isFinite(requestedLimitRows) && requestedLimitRows > 0
    ? requestedLimitRows
    : (Number.isFinite(rangeLimitRows) && rangeLimitRows > 0 ? rangeLimitRows : 0);
  const effectiveLimitRows = canonical === 'logs'
    ? Math.min(requestedEffectiveLimitRows || MAX_SAFE_LOG_ROWS, MAX_SAFE_LOG_ROWS)
    : requestedEffectiveLimitRows;
  return { canonical, range, effectiveLimitRows, outputLimitRows, requestedLimitRows };
}

async function tryReadSheetVariant(sheetName, options = {}) {
  const { range, effectiveLimitRows, outputLimitRows } = resolveSheetReadLimits(sheetName, options);
  let payload = null;
  try {
    if (range) {
      payload = await gasGetJsonp(
        { action: 'getSheetRaw', sheet: sheetName, limitRows: effectiveLimitRows || undefined },
        SHEET_READ_TIMEOUT_MS
      );
    } else {
      payload = await readSheetAll(sheetName);
    }

    if (Number.isFinite(outputLimitRows) && outputLimitRows > 0 && payload && typeof payload === 'object') {
      if (Array.isArray(payload.values)) payload.values = payload.values.slice(0, outputLimitRows + 1);
      if (Array.isArray(payload.rows)) payload.rows = payload.rows.slice(0, outputLimitRows);
    }

    if (normalizeHeader(payload?.status) === 'err') {
      return { status: 'ERR', sheet: sheetName, header: [], rows: [] };
    }

    return normalizeGetSheetRawResponse(payload, sheetName);
  } catch (error) {
    debugLog('[dataHub] readSheet error', {
      sheetName,
      status: payload?.status,
      keys: payload ? Object.keys(payload) : [],
      error: String(error?.message || error)
    });
    if (normalizeHeader(error?.message).includes('sheet not found')) {
      throw new Error(`Не вдалося завантажити sheet: ${sheetName}. ${error.message}`);
    }
    throw error;
  }
}

async function readSheet(sheetName, options = {}) {
  const normalized = normalizeHeader(sheetName).replace(/\s+/g, '');
  const aliases = SHEET_ALIASES[normalized] || SHEET_ALIASES[normalizeHeader(sheetName)] || [];
  const variants = [sheetName, ...aliases].slice(0, 3);
  const { range, effectiveLimitRows, outputLimitRows, requestedLimitRows } = resolveSheetReadLimits(sheetName, options);
  const cacheLimitRows = range
    ? effectiveLimitRows
    : (Number.isFinite(requestedLimitRows) && requestedLimitRows > 0 ? requestedLimitRows : 0);
  const optionKey = [
    `r${cacheLimitRows || 0}`,
    `o${outputLimitRows || 0}`
  ].join(':');
  const key = `sheet:${SHEET_CACHE_VERSION}:${variants.join('|')}:${optionKey}`;
  const cached = readCache(key, TTL.sheet) || readStorageCache(key, 10 * 60_000);
  if (cached) return cached;
  if (inFlight.has(key)) return inFlight.get(key);

  const promise = (async () => {
    let lastError = null;
    const tried = [];
    for (const variant of variants) {
      tried.push(variant);
      try {
        const payload = await tryReadSheetVariant(variant, options);
        return writeCache(key, payload);
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError) {
      throw new Error(`${safeErrorMessage(lastError)}. Спробували sheet: ${tried.join(', ')}`);
    }
    throw new Error(`Немає вкладки сезону в таблиці. Спробували: ${tried.join(', ')}`);
  })();

  inFlight.set(key, promise);
  try { return await promise; } finally { inFlight.delete(key); }
}

async function loadCritical(sourceLabel, loader) {
  try {
    return await loader();
  } catch (error) {
    console.error(`[dataHub] critical source failed: ${sourceLabel}`, error);
    throw error;
  }
}

async function loadOptional(sourceLabel, loader, fallbackValue) {
  try {
    const value = await loader();
    return value ?? fallbackValue;
  } catch (error) {
    debugWarn(`[dataHub] optional source failed: ${sourceLabel}`, String(error?.message || error));
    return fallbackValue;
  }
}

async function loadSoftCritical(sourceLabel, loader, fallbackValue) {
  try {
    const value = await loader();
    return value ?? fallbackValue;
  } catch (error) {
    debugWarn(`[dataHub] soft-critical source failed: ${sourceLabel}`, String(error?.message || error));
    return fallbackValue;
  }
}

const fetchCritical = loadCritical;
const fetchOptional = loadOptional;

function detectCols(header = []) {
  const normalized = header.map(normalizeHeader);
  const idx = (names) => normalized.findIndex((col) => names.includes(col));
  return {
    nick: idx(['nick', 'nickname', 'player']), league: idx(['league', 'division']), points: idx(['points', 'pts', 'score', 'mmr']),
    games: idx(['games', 'matches']), wins: idx(['wins', 'win']), losses: idx(['losses', 'lose', 'lost']),
    draws: idx(['draws', 'draw', 'ties', 'tie', 'нічия', 'нічиї', 'ничья', 'ничьи']),
    winRate: idx(['winrate', 'win rate', 'wr']), mvp: idx(['mvp', 'top1']), top2: idx(['top2', 'mvp2']), top3: idx(['top3', 'mvp3']), inactive: idx(['inactive', 'isinactive'])
  };
}

function parseScoreboardRows(sheet, league) {
  const cols = detectCols(sheet.header || []);
  const target = normalizeLeague(league);
  return (sheet.rows || []).map((row) => ({
    nick: String(row[cols.nick] ?? '').trim(),
    rowLeague: normalizeLeague(row[cols.league] ?? ''),
    points: toNumber(row[cols.points], null), games: toNumber(row[cols.games], 0) || 0, wins: toNumber(row[cols.wins], 0) || 0,
    losses: toNumber(row[cols.losses], 0) || 0, draws: toNumber(row[cols.draws], 0) || 0, winRate: toNumber(row[cols.winRate], null),
    mvp: toNumber(row[cols.mvp], 0) || 0, mvp2: toNumber(row[cols.top2], 0) || 0, mvp3: toNumber(row[cols.top3], 0) || 0,
    inactive: normalizeHeader(row[cols.inactive]) === 'true'
  })).filter((row) => row.nick && (!row.rowLeague || row.rowLeague === target)).map(({ rowLeague, ...rest }) => rest);
}

export function parseLogTimestamp(value = '') {
  const text = String(value || '').trim();
  const local = text.match(/^(\d{2})\.(\d{2})\.(\d{4})(?:[ ,T]+(\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!local) return /^\d{2}\.\d{2}\./.test(text) ? NaN : Date.parse(text);
  const [, dd, mm, yyyy, hh = '00', min = '00', ss = '00'] = local;
  const wallTime = Date.UTC(+yyyy, +mm - 1, +dd, +hh, +min, +ss);
  const date = new Date(wallTime);
  if (date.getUTCFullYear() !== +yyyy || date.getUTCMonth() !== +mm - 1 || date.getUTCDate() !== +dd || +hh > 23 || +min > 59 || +ss > 59) return NaN;
  // Sheet timestamps without an offset are Kyiv wall time, not the viewer's timezone.
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  });
  let instant = wallTime;
  for (let i = 0; i < 3; i += 1) {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
    const displayed = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    const correction = wallTime - displayed;
    if (!correction) return instant;
    instant += correction;
  }
  return NaN;
}

function parseDateOnly(value = '') {
  const src = String(value || '').trim();
  if (!src) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(src)) return src.slice(0, 10);
  if (/^\d{2}\.\d{2}\.\d{4}/.test(src)) {
    const [dd, mm, yyyy] = src.slice(0, 10).split('.');
    return `${yyyy}-${mm}-${dd}`;
  }
  const dt = new Date(src);
  if (!Number.isNaN(dt.getTime())) {
    const yyyy = dt.getFullYear();
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const dd = String(dt.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }
  return src.slice(0, 10);
}

function getKyivTodayYMD() {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Kyiv',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date());
    const read = (type) => parts.find((item) => item.type === type)?.value;
    const yyyy = read('year');
    const mm = read('month');
    const dd = read('day');
    if (yyyy && mm && dd) return `${yyyy}-${mm}-${dd}`;
  } catch {}
  return new Date().toISOString().slice(0, 10);
}

function getSeasonBoundsByDate(todayYMD = getKyivTodayYMD()) {
  const [yearRaw, monthRaw] = String(todayYMD).split('-');
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return { seasonStart: '', seasonEnd: '' };
  }
  const seasonStartMonth = month <= 2 ? 12 : month <= 5 ? 3 : month <= 8 ? 6 : 9;
  const seasonStartYear = month <= 2 ? year - 1 : year;
  const seasonEndMonth = seasonStartMonth === 12 ? 2 : seasonStartMonth + 2;
  const seasonEndYear = seasonStartMonth === 12 ? seasonStartYear + 1 : seasonStartYear;
  const lastDay = new Date(seasonEndYear, seasonEndMonth, 0).getDate();
  return {
    seasonStart: `${seasonStartYear}-${String(seasonStartMonth).padStart(2, '0')}-01`,
    seasonEnd: `${seasonEndYear}-${String(seasonEndMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
  };
}

function safeRoundCount(rawSeries, maxRounds = 12) {
  const normalized = String(rawSeries ?? '').trim();
  if (!normalized) return 0;
  const tokens = normalized.match(/[0-4]/g);
  if (tokens?.length) return Math.min(tokens.length, maxRounds);
  if (!/^\d+$/.test(normalized)) return 0;
  const parsed = Number(normalized);
  if (!Number.isInteger(parsed)) return 0;
  if (parsed < 0 || parsed > maxRounds) return 0;
  return parsed;
}

function parseSeriesWins(rawSeries = '') {
  const wins = { team1: 0, team2: 0, team3: 0, team4: 0, draws: 0 };
  const tokens = String(rawSeries || '').match(/[0-4]/g) || [];
  tokens.forEach((token) => {
    if (token === '0') wins.draws += 1;
    else if (token === '1') wins.team1 += 1;
    else if (token === '2') wins.team2 += 1;
    else if (token === '3') wins.team3 += 1;
    else if (token === '4') wins.team4 += 1;
  });
  return wins;
}

function formatSeriesSummaryCompact(wins = {}, teams = {}) {
  const parts = [];
  ['team1', 'team2', 'team3', 'team4'].forEach((key, idx) => {
    if (Array.isArray(teams[key]) && teams[key].length) parts.push(`К${idx + 1}:${Number(wins[key] || 0)}`);
  });
  parts.push(`Н:${Number(wins.draws || 0)}`);
  return parts.join(' | ');
}

function normalizeTeamKey(team = []) {
  return [...new Set((team || []).map((nick) => normalizeHeader(nick)).filter(Boolean))].sort().join(',');
}

function buildGameGroupingKey(entry = {}) {
  const dateKey = String(entry.day || entry.date || '').trim();
  const leagueKey = normalizeLeague(entry.league) || 'kids';
  const teamA = normalizeTeamKey(entry.team1 || entry.teams?.team1 || []);
  const teamB = normalizeTeamKey(entry.team2 || entry.teams?.team2 || []);
  if (!dateKey || !teamA || !teamB) return '';
  const orderedTeams = [teamA, teamB].sort();
  return `${dateKey}::${leagueKey}::${orderedTeams[0]}::${orderedTeams[1]}`;
}

function deriveGameAndBattleCounts(entries = []) {
  if (!Array.isArray(entries) || !entries.length) {
    return { gamesCount: 0, battlesCount: 0, exact: true };
  }

  const keyedGroups = new Map();
  for (const entry of entries) {
    const explicitGameRef = String(entry.gameRef || '').trim();
    if (explicitGameRef) {
      const explicitKey = `ref::${explicitGameRef}`;
      keyedGroups.set(explicitKey, (keyedGroups.get(explicitKey) || 0) + 1);
      continue;
    }
    const inferredKey = buildGameGroupingKey(entry);
    if (!inferredKey) {
      return { gamesCount: null, battlesCount: null, exact: false };
    }
    keyedGroups.set(inferredKey, (keyedGroups.get(inferredKey) || 0) + 1);
  }

  if ([...keyedGroups.values()].some((count) => count > MAX_BATTLES_PER_GAME)) {
    return { gamesCount: null, battlesCount: null, exact: false };
  }

  return {
    gamesCount: keyedGroups.size,
    battlesCount: entries.length,
    exact: true
  };
}

function parseMatches(sheet) {
  const header = (sheet.header || []).map(normalizeHeader);
  const find = (names) => header.findIndex((h) => names.includes(h));
  const i = {
    timestamp: find(['timestamp', 'date', 'datetime', 'createdat']),
    league: find(['league', 'division']),
    team1: find(['team1', 'team a', 'teama']),
    team2: find(['team2', 'team b', 'teamb']),
    team3: find(['team3', 'team c', 'teamc']),
    team4: find(['team4', 'team d', 'teamd']),
    winner: find(['winner', 'winnerteam']),
    mvp1: find(['mvp', 'mvp1', 'top1']),
    mvp2: find(['mvp2', 'top2']),
    mvp3: find(['mvp3', 'top3']),
    rounds: find(['rounds', 'series']),
    revision: find(['revision']),
    gameRef: find(['gameid', 'game', 'matchid', 'match', 'sessionid', 'session']),
    link: find(['pdf', 'log', 'link', 'url'])
  };
  return (sheet.rows || []).map((row) => {
    const ts = row[i.timestamp] || '';
    const rawSeries = String(row[i.rounds] ?? '').trim();
    const roundsCount = safeRoundCount(rawSeries);
    return {
      timestamp: ts,
      date: parseDateOnly(ts),
      league: normalizeLeague(row[i.league] || 'kids') || 'kids',
      team1: parseNickList(row[i.team1]),
      team2: parseNickList(row[i.team2]),
      team3: parseNickList(row[i.team3]),
      team4: parseNickList(row[i.team4]),
      winner: normalizeWinnerToken(row[i.winner]),
      mvp1: String(row[i.mvp1] || '').trim(),
      mvp2: String(row[i.mvp2] || '').trim(),
      mvp3: String(row[i.mvp3] || '').trim(),
      gameRef: String(row[i.gameRef] || '').trim(),
      link: String(row[i.link] || '').trim(),
      rawSeries,
      revision: Math.max(1, Number(row[i.revision]) || 1),
      roundsCount,
      rounds: roundsCount
    };
  }).filter((m) => m.team1.length || m.team2.length || m.team3.length || m.team4.length);
}

function parseMatchesCached(sheet = {}) {
  if (!sheet || typeof sheet !== 'object') return parseMatches(sheet);
  const cached = parsedMatchesCache.get(sheet);
  if (cached) return cached;
  const parsed = parseMatches(sheet);
  parsedMatchesCache.set(sheet, parsed);
  return parsed;
}

function normalizeWinnerToken(value = '') {
  const normalized = normalizeHeader(value);
  if (!normalized) return 'tie';
  if (['team1', '1', 'a', 'teama', 'team a', 'команда1', 'команда 1'].includes(normalized)) return 'team1';
  if (['team2', '2', 'b', 'teamb', 'team b', 'команда2', 'команда 2'].includes(normalized)) return 'team2';
  if (['team3', '3', 'c', 'teamc', 'team c', 'команда3', 'команда 3'].includes(normalized)) return 'team3';
  if (['team4', '4', 'd', 'teamd', 'team d', 'команда4', 'команда 4'].includes(normalized)) return 'team4';
  if (['tie', 'draw', 'нічия', 'x', '0', '-', 'none', 'нічия/тай'].includes(normalized)) return 'tie';
  return normalized;
}

function matchTeams(match = {}) {
  const nested = match.teams || {};
  return {
    team1: Array.isArray(match.team1) ? match.team1 : (nested.sideA || nested.team1 || []),
    team2: Array.isArray(match.team2) ? match.team2 : (nested.sideB || nested.team2 || []),
    team3: Array.isArray(match.team3) ? match.team3 : (nested.sideC || nested.team3 || []),
    team4: Array.isArray(match.team4) ? match.team4 : (nested.sideD || nested.team4 || [])
  };
}

export function calculatePlayerWinStreak(matches = [], nick = '') {
  const target = normalizePlayerKey(nick);
  if (!target) return { longest: 0, current: 0, gamesCount: 0, startDate: '', endDate: '' };

  const ordered = (Array.isArray(matches) ? matches : [])
    .map((match, index) => ({
      match: match || {},
      index,
      time: Date.parse(match?.timestamp || match?.date || ''),
      explicitOrder: String(match?.streakOrder || '')
    }))
    .sort((a, b) => {
      if (a.explicitOrder && b.explicitOrder && a.explicitOrder !== b.explicitOrder) return a.explicitOrder.localeCompare(b.explicitOrder);
      if (Number.isFinite(a.time) && Number.isFinite(b.time) && a.time !== b.time) return a.time - b.time;
      if (Number.isFinite(a.time) !== Number.isFinite(b.time)) return Number.isFinite(a.time) ? -1 : 1;
      return a.index - b.index;
    });

  let longest = 0;
  let current = 0;
  let gamesCount = 0;
  let runStart = '';
  let bestStart = '';
  let bestEnd = '';

  ordered.forEach(({ match }) => {
    const teams = matchTeams(match);
    const playerTeam = Object.entries(teams).find(([, members]) => (Array.isArray(members) ? members : []).some((member) => normalizePlayerKey(member) === target))?.[0];
    if (!playerTeam) return;

    gamesCount += 1;
    const date = parseDateOnly(match.timestamp || match.date || '');
    if (normalizeWinnerToken(match.winner) === playerTeam) {
      if (current === 0) runStart = date;
      current += 1;
      if (current > longest) {
        longest = current;
        bestStart = runStart;
        bestEnd = date;
      }
    } else {
      current = 0;
      runStart = '';
    }
  });

  return { longest, current, gamesCount, startDate: bestStart, endDate: bestEnd };
}

function parseHomeGamesRows(sheet = {}) {
  const header = (sheet.header || []).map(normalizeHeader);
  const rows = sheet.rows || [];
  const find = (names) => header.findIndex((h) => names.includes(h));
  const indices = {
    timestamp: find(['timestamp', 'datetime', 'date', 'createdat']),
    league: find(['league', 'division']),
    winner: find(['winner', 'winnerteam', 'result']),
    rounds: find(['series', 'rounds']),
    gameRef: find(['gameid', 'game', 'matchid', 'match', 'sessionid', 'session']),
    team1: find(['team1', 'team a', 'teama']),
    team2: find(['team2', 'team b', 'teamb']),
    team3: find(['team3', 'player3', 'p3']),
    team4: find(['team4', 'player4', 'p4'])
  };

  return rows.map((row) => {
    const timestamp = String(row[indices.timestamp] || '').trim();
    const league = normalizeLeague(row[indices.league] || 'kids') || 'kids';
    const day = parseDateOnly(timestamp);
    const winner = normalizeWinnerToken(row[indices.winner]);
    const rawSeries = String(row[indices.rounds] ?? '').trim();
    const roundsCount = safeRoundCount(rawSeries);
    const teams = {
      team1: indices.team1 >= 0 ? parseNickList(row[indices.team1]) : [],
      team2: indices.team2 >= 0 ? parseNickList(row[indices.team2]) : [],
      team3: indices.team3 >= 0 ? parseNickList(row[indices.team3]) : [],
      team4: indices.team4 >= 0 ? parseNickList(row[indices.team4]) : []
    };
    const teamSlots = Object.values(teams).flat();

    return {
      league,
      timestamp,
      day,
      winner,
      rawSeries,
      roundsCount,
      gameRef: String(row[indices.gameRef] || '').trim(),
      teams,
      players: [...new Set(teamSlots.map((nick) => String(nick || '').trim()).filter(Boolean))]
    };
  }).filter((entry) => entry.day);
}

function parseHomeGamesRowsCached(sheet = {}) {
  const header = Array.isArray(sheet.header) ? sheet.header.join('|') : '';
  const rowCount = Array.isArray(sheet.rows) ? sheet.rows.length : 0;
  const key = `${header}::${rowCount}`;
  if (homeGamesParseCache.rows.length && homeGamesParseCache.key === key && Date.now() - homeGamesParseCache.ts <= TTL.home) {
    return homeGamesParseCache.rows;
  }
  const parsed = parseHomeGamesRows(sheet);
  homeGamesParseCache = { ts: Date.now(), key, rows: parsed };
  return parsed;
}

function buildLeaguePlayerStats(games = []) {
  const leagueStats = new Map();
  const touch = (league, nick) => {
    if (!leagueStats.has(league)) leagueStats.set(league, new Map());
    const byPlayer = leagueStats.get(league);
    const key = normalizeHeader(nick);
    if (!byPlayer.has(key)) byPlayer.set(key, { playedGames: 0, wins: 0, draws: 0, losses: 0, winRate: null });
    return byPlayer.get(key);
  };

  games.forEach((entry) => {
    const league = normalizeLeague(entry.league) || 'kids';
    const winner = normalizeWinnerToken(entry.winner);
    const teams = entry.teams || {};
    const participants = new Set((entry.players || []).map(normalizeHeader).filter(Boolean));
    participants.forEach((nick) => {
      const row = touch(league, nick);
      row.playedGames += 1;
      if (winner === 'tie') row.draws += 1;
      else if (Array.isArray(teams[winner]) && teams[winner].map(normalizeHeader).includes(nick)) row.wins += 1;
      else row.losses += 1;
    });
  });

  leagueStats.forEach((byPlayer) => {
    byPlayer.forEach((row) => {
      row.winRate = row.playedGames ? Math.round(((row.wins + 0.5 * row.draws) / row.playedGames) * 100) : null;
    });
  });

  return leagueStats;
}

function computeLeagueHomeStats(games = [], dateStart = '', dateEnd = '') {
  const filtered = games
    .filter((entry) => (!dateStart || entry.day >= dateStart) && (!dateEnd || entry.day <= dateEnd))
    .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));

  const days = new Map();
  const activePlayers = new Set();
  filtered.forEach((entry) => {
    if (!days.has(entry.day)) days.set(entry.day, []);
    days.get(entry.day).push(entry);
    entry.players.forEach((nick) => activePlayers.add(normalizeHeader(nick)));
  });

  const roundsCount = filtered.reduce((sum, entry) => sum + safeRoundCount(entry.roundsCount ?? entry.rawSeries), 0);
  const volume = deriveGameAndBattleCounts(filtered);

  return {
    battlesCount: volume.battlesCount,
    gamesCount: volume.gamesCount,
    roundsCount,
    gameDaysCount: days.size,
    activePlayersCount: activePlayers.size
  };
}

function countScheduledDays(dateStart = '', dateEnd = '', todayYMD = getKyivTodayYMD()) {
  if (!dateStart || !dateEnd) return { total: 0, completed: 0, upcoming: 0 };
  const gameWeekdays = new Set([0, 3, 5]);
  const toUtcDate = (ymd) => {
    const [y, m, d] = String(ymd || '').split('-').map(Number);
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
    return new Date(Date.UTC(y, m - 1, d));
  };
  const startDate = toUtcDate(dateStart);
  const endDate = toUtcDate(dateEnd);
  if (!startDate || !endDate || Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || startDate > endDate) {
    return { total: 0, completed: 0, upcoming: 0 };
  }
  let total = 0;
  let completed = 0;
  const todayDate = toUtcDate(todayYMD);
  for (const cursor = new Date(startDate); cursor <= endDate; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    if (!gameWeekdays.has(cursor.getUTCDay())) continue;
    total += 1;
    if (todayDate && cursor <= todayDate) completed += 1;
  }
  return { total, completed, upcoming: Math.max(0, total - completed) };
}

export function parseLogs(sheet) {
  const header = (sheet.header || []).map(normalizeHeader);
  const find = (names) => header.findIndex((h) => names.includes(h));
  const i = {
    timestamp: find(['timestamp', 'time', 'datetime', 'date']),
    league: find(['league', 'division']),
    nick: find(['nickname', 'nick', 'player']),
    delta: find([
      'delta',
      'δ',
      'δ rating',
      'δ рейтинг',
      'приріст',
      'приріст рейтингу',
      'ratingdelta',
      'rating_delta',
      'rating change',
      'ratingchange',
      'rating_change',
      'rankdelta',
      'rank_delta',
      'mmrdelta',
      'mmr_delta',
      'mmrchange',
      'mmr_change',
      'pointsdelta',
      'points_delta',
      'points change',
      'pointschange',
      'points_change',
      'pointdelta',
      'seasondelta',
      'season_delta',
      'seasonchange',
      'season_change',
      'change',
      'gain',
      'diff',
      'ratingdiff',
      'rating_diff',
      'deltarating',
      'delta_rating'
    ]),
    newPoints: find([
      'newpoints',
      'new_points',
      'pointsafter',
      'points_after',
      'ratingafter',
      'rating_after',
      'currentpoints',
      'current_points',
      'points',
      'pts',
      'rating',
      'score',
      'mmr'
    ])
  };

  return (sheet.rows || []).map((row) => {
    const timestamp = String(row[i.timestamp] || '').trim();
    const league = normalizeLeague(row[i.league] || 'kids') || 'kids';
    const nick = String(row[i.nick] || '').trim();
    const delta = toNumber(row[i.delta], null);
    const newPoints = toNumber(row[i.newPoints], null);
    const date = parseDateOnly(timestamp);
    const tsMs = parseLogTimestamp(timestamp);
    return { timestamp, tsMs: Number.isFinite(tsMs) ? tsMs : null, date, league, nick, delta, newPoints };
  }).filter((entry) => entry.nick && (entry.delta !== null || entry.newPoints !== null));
}

function parseLogsCached(sheet = {}) {
  if (!sheet || typeof sheet !== 'object') return parseLogs(sheet);
  const cached = parsedLogsCache.get(sheet);
  if (cached) return cached;
  const parsed = parseLogs(sheet);
  parsedLogsCache.set(sheet, parsed);
  return parsed;
}

function deriveLogDeltas(entries = []) {
  const sorted = [...(Array.isArray(entries) ? entries : [])]
    .sort((a, b) => (a.tsMs || 0) - (b.tsMs || 0) || String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
  const lastPointsByPlayer = new Map();

  return sorted.map((entry) => {
    const key = `${entry.league || ''}:${normalizeHeader(entry.nick)}`;
    const explicitDelta = entry.delta === null || entry.delta === undefined ? NaN : Number(entry.delta);
    const newPoints = entry.newPoints === null || entry.newPoints === undefined ? NaN : Number(entry.newPoints);
    const previousPoints = lastPointsByPlayer.get(key);
    const delta = Number.isFinite(explicitDelta)
      ? explicitDelta
      : (Number.isFinite(newPoints) && Number.isFinite(previousPoints) ? newPoints - previousPoints : null);

    if (Number.isFinite(newPoints)) {
      lastPointsByPlayer.set(key, newPoints);
    }

    return { ...entry, delta };
  });
}

export function buildSeasonBaselineByNick(entries = [], league = '', seasonStart = '', seasonEnd = '') {
  const baseline = new Map();
  deriveLogDeltas(entries)
    .filter((entry) => entry.league === league && inDateRange(entry.date, seasonStart, seasonEnd))
    .sort((a, b) => (a.tsMs || 0) - (b.tsMs || 0) || String(a.timestamp || '').localeCompare(String(b.timestamp || '')))
    .forEach((entry) => {
      const key = normalizeHeader(entry.nick);
      if (!key || baseline.has(key)) return;
      const newPoints = toNumber(entry.newPoints, null);
      const delta = toNumber(entry.delta, null);
      if (Number.isFinite(newPoints) && Number.isFinite(delta)) {
        baseline.set(key, newPoints - delta);
      }
    });
  return baseline;
}



function findHeaderIndex(header = [], variants = []) {
  const normalized = (Array.isArray(header) ? header : []).map(normalizeHeader);
  return normalized.findIndex((name) => variants.includes(name));
}

function normalizeLeagueTable(rows = [], header = [], leagueId = 'kids', avatarsMap = new Map()) {
  const idxNick = findHeaderIndex(header, ['nickname', 'nick', 'player']);
  const idxPoints = findHeaderIndex(header, ['points', 'pts', 'score', 'mmr']);
  const idxRank = findHeaderIndex(header, ['rank', 'rang', 'ранг']);
  const dedupe = new Map();

  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const nickname = String(row?.[idxNick] || '').trim();
    if (!nickname) return;
    const points = Number(row?.[idxPoints]);
    const normalizedPoints = Number.isFinite(points) ? points : 0;
    const rankRaw = String(row?.[idxRank] || '').trim();
    const rankText = rankRaw || rankFromPoints(normalizedPoints);
    const key = nickname.toLowerCase().trim();
    const current = dedupe.get(key);
    const candidate = {
      nickname,
      points: normalizedPoints,
      rankText,
      avatarUrl: avatarsMap.get(key) || ''
    };
    if (!current || candidate.points > current.points) dedupe.set(key, candidate);
  });

  const players = [...dedupe.values()]
    .sort((a, b) => b.points - a.points)
    .map((player, index) => ({ ...player, place: index + 1 }));

  return { league: normalizeLeague(leagueId) || 'kids', players };
}

function normalizeLogs(rows = [], header = []) {
  const idxTimestamp = findHeaderIndex(header, ['timestamp', 'time', 'datetime', 'date']);
  const idxLeague = findHeaderIndex(header, ['league', 'division']);
  const idxNick = findHeaderIndex(header, ['nickname', 'nick', 'player']);
  const idxDelta = findHeaderIndex(header, [
    'delta',
    'δ',
    'δ rating',
    'δ рейтинг',
    'приріст',
    'приріст рейтингу',
    'ratingdelta',
    'rating_delta',
    'rating change',
    'ratingchange',
    'rating_change',
    'rankdelta',
    'rank_delta',
    'mmrdelta',
    'mmr_delta',
    'mmrchange',
    'mmr_change',
    'pointsdelta',
    'points_delta',
    'points change',
    'pointschange',
    'points_change',
    'pointdelta',
    'seasondelta',
    'season_delta',
    'seasonchange',
    'season_change',
    'change',
    'gain',
    'diff',
    'ratingdiff',
    'rating_diff',
    'deltarating',
    'delta_rating'
  ]);
  const idxNewPoints = findHeaderIndex(header, [
    'newpoints',
    'new_points',
    'pointsafter',
    'points_after',
    'ratingafter',
    'rating_after',
    'currentpoints',
    'current_points',
    'points',
    'pts',
    'rating',
    'score',
    'mmr'
  ]);

  return (Array.isArray(rows) ? rows : []).map((row) => {
    const timestamp = String(row?.[idxTimestamp] || '').trim();
    const league = normalizeLeague(row?.[idxLeague] || '');
    const nickname = String(row?.[idxNick] || '').trim();
    const delta = toNumber(row?.[idxDelta], null);
    const newPoints = toNumber(row?.[idxNewPoints], null);
    const tsMs = parseLogTimestamp(timestamp);
    return {
      timestamp,
      tsMs: Number.isFinite(tsMs) ? tsMs : null,
      league: league || '',
      nickname,
      delta: Number.isFinite(delta) ? delta : null,
      newPoints: Number.isFinite(newPoints) ? newPoints : null
    };
  }).filter((entry) => entry.timestamp && entry.league && entry.nickname);
}

function normalizeGames(rows = [], header = []) {
  const idxTimestamp = findHeaderIndex(header, ['timestamp', 'datetime', 'date', 'createdat']);
  const idxLeague = findHeaderIndex(header, ['league', 'division']);
  const idxWinner = findHeaderIndex(header, ['winner', 'winnerteam', 'result']);
  const idxSeries = findHeaderIndex(header, ['series', 'rounds']);
  const idxMvp = findHeaderIndex(header, ['mvp', 'mvp1', 'top1']);
  const idxTeam1 = findHeaderIndex(header, ['team1', 'team a', 'teama']);
  const idxTeam2 = findHeaderIndex(header, ['team2', 'team b', 'teamb']);
  const idxTeam3 = findHeaderIndex(header, ['team3', 'team c', 'teamc']);
  const idxTeam4 = findHeaderIndex(header, ['team4', 'team d', 'teamd']);

  return (Array.isArray(rows) ? rows : []).map((row) => {
    const timestamp = String(row?.[idxTimestamp] || '').trim();
    const league = normalizeLeague(row?.[idxLeague] || '');
    const teams = [
      ...parseNickList(row?.[idxTeam1]),
      ...parseNickList(row?.[idxTeam2]),
      ...parseNickList(row?.[idxTeam3]),
      ...parseNickList(row?.[idxTeam4])
    ];
    return {
      timestamp,
      tsMs: Date.parse(timestamp),
      league: league || '',
      teams: [...new Set(teams.map((nick) => String(nick || '').trim()).filter(Boolean))],
      winner: String(row?.[idxWinner] || '').trim(),
      series: String(row?.[idxSeries] || '').trim(),
      mvp: String(row?.[idxMvp] || '').trim()
    };
  }).filter((entry) => entry.timestamp && Number.isFinite(entry.tsMs) && entry.league && entry.teams.length);
}


function parseLeagueLiveRoster(rows = [], header = [], avatarsMap = new Map()) {
  const idxNick = findHeaderIndex(header, ['nickname', 'nick', 'player']);
  const idxPoints = findHeaderIndex(header, ['points', 'pts', 'score', 'mmr']);
  const idxRank = findHeaderIndex(header, ['rank', 'rang', 'ранг']);
  const idxInactive = findHeaderIndex(header, ['inactive', 'isinactive', 'active']);
  const dedupe = new Map();

  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const nickname = String(row?.[idxNick] || '').trim();
    if (!nickname) return;
    const key = normalizeHeader(nickname);
    const points = toNumber(row?.[idxPoints], 0) || 0;
    const explicitRank = String(row?.[idxRank] || '').trim().toUpperCase();
    const rankLetter = explicitRank || rankFromPoints(points);
    const inactiveRaw = String(row?.[idxInactive] || '').trim().toLowerCase();
    const isInactive = inactiveRaw === 'true' || inactiveRaw === '1' || inactiveRaw === 'yes';
    const candidate = {
      nickname,
      avatarUrl: avatarsMap.get(key) || '',
      points,
      rankLetter,
      inactive: isInactive
    };
    const prev = dedupe.get(key);
    if (!prev || candidate.points >= prev.points) dedupe.set(key, candidate);
  });

  return [...dedupe.values()]
    .filter((player) => !player.inactive)
    .sort((a, b) => b.points - a.points || a.nickname.localeCompare(b.nickname, 'uk'))
    .map((player, index) => ({ ...player, place: index + 1 }));
}

function inDateRange(ymd = '', from = '', to = '') {
  if (!ymd) return false;
  if (from && ymd < from) return false;
  if (to && ymd > to) return false;
  return true;
}

function buildCurrentLeagueAwards(players = [], progress = {}, seasonLabel = '') {
  const leader = players[0] || null;
  return [
    leader ? { title: 'Лідер сезону', nickname: leader.nickname, note: `Топ-1 за очками (${leader.points}) · ${seasonLabel}` } : null,
    progress?.mostMvp ? { title: 'MVP машина', nickname: progress.mostMvp.nickname, note: `${progress.mostMvp.mvpTotal} нагород MVP` } : null,
    progress?.bestGrowth ? { title: 'Найкращий приріст', nickname: progress.bestGrowth.nickname, note: `Сумарний Δ ${progress.bestGrowth.delta > 0 ? '+' : ''}${progress.bestGrowth.delta}` } : null
  ].filter(Boolean);
}

function parseLeagueTableForLive(rows = [], header = [], avatarsMap = new Map()) {
  const idxNick = findHeaderIndex(header, ['nickname', 'nick', 'player']);
  const idxPoints = findHeaderIndex(header, ['points', 'pts', 'score', 'mmr']);
  const idxRank = findHeaderIndex(header, ['rank', 'rang', 'ранг']);
  const idxGames = findHeaderIndex(header, ['games', 'matches', 'played', 'зіграно']);
  const idxMvp = findHeaderIndex(header, ['mvp', 'mvps', 'mvp_total']);
  const idxDelta = findHeaderIndex(header, ['delta', 'change', 'progress']);
  const dedupe = new Map();

  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const nickname = String(row?.[idxNick] || '').trim();
    if (!nickname) return;
    const key = nickname.toLowerCase().trim();
    const points = toNumber(row?.[idxPoints], 0) || 0;
    const rankRaw = String(row?.[idxRank] || '').trim().toUpperCase();
    const rankText = rankRaw || rankFromPoints(points);
    const candidate = {
      nickname,
      points,
      rankText,
      games: toNumber(row?.[idxGames], 0) || 0,
      mvp: toNumber(row?.[idxMvp], 0) || 0,
      delta: toNumber(row?.[idxDelta], 0) || 0,
      avatarUrl: avatarsMap.get(key) || ''
    };
    const prev = dedupe.get(key);
    if (!prev || candidate.points >= prev.points) dedupe.set(key, candidate);
  });

  return [...dedupe.values()].sort((a, b) => b.points - a.points).map((player, idx) => ({ ...player, place: idx + 1 }));
}

function buildAwards(players = [], recentGames = [], progress = {}) {
  const top1 = players[0] || null;
  const mostMvp = [...players].sort((a, b) => (b.mvp || 0) - (a.mvp || 0))[0] || null;
  const active = [...players].sort((a, b) => (b.games || 0) - (a.games || 0))[0] || null;
  const stable = [...players].filter((p) => (p.games || 0) >= 4).sort((a, b) => Math.abs(a.delta || 0) - Math.abs(b.delta || 0))[0] || null;
  const recentMvp = recentGames[0]?.mvp || null;
  return [
    top1 && { key: 'top1', title: 'Топ-1 ліги', nickname: top1.nickname, note: `Лідер рейтингу: ${top1.points}` },
    mostMvp && { key: 'mvp-machine', title: 'MVP машина', nickname: mostMvp.nickname, note: `${mostMvp.mvp || 0} MVP` },
    progress?.bestGrowth && { key: 'best-growth', title: 'Найкращий приріст', nickname: progress.bestGrowth.nickname, note: `+${progress.bestGrowth.delta}` },
    active && { key: 'most-active', title: 'Найактивніший', nickname: active.nickname, note: `${active.games} ігор` },
    recentMvp && { key: 'comeback-day', title: 'Камбек дня', nickname: recentMvp, note: 'MVP останнього матчу' },
    stable && { key: 'iron-player', title: 'Стабільний гравець', nickname: stable.nickname, note: `Δ ${stable.delta >= 0 ? '+' : ''}${stable.delta}` }
  ].filter(Boolean);
}


export async function getCurrentLeagueLiveStats(leagueId = 'kids') {
  const league = normalizeLeague(leagueId) || 'kids';
  const cacheKey = `league-live-current:v3:${seasonsConfig.currentSeasonId}:${league}`;
  let cachedEntry = readCacheEntry(cacheKey, TTL.leagueSnapshot);
  if (!cachedEntry) {
    const stored = readStorageCache(cacheKey, TTL.leagueSnapshot);
    if (stored) {
      cache.set(cacheKey, { ts: Date.now(), value: stored });
      cachedEntry = readCacheEntry(cacheKey, TTL.leagueSnapshot);
    }
  }
  if (cachedEntry?.value) {
    const cachedUpdatedAt = cachedEntry.value?.dataStatus?.updatedAt || new Date(cachedEntry.ts).toISOString();
    return {
      ...cachedEntry.value,
      dataStatus: makeDataStatus({
        source: 'cache',
        ok: false,
        updatedAt: cachedUpdatedAt,
        message: 'Live data unavailable'
      })
    };
  }

  const [season, leagueSheet, gamesSheet, logsSheet, avatarsMap] = await Promise.all([
    fetchCritical('current-season', () => getCurrentSeason()),
    fetchCritical(`${league}-sheet`, () => readSheet(league, { limitRows: 4000, limitCols: 40 })),
    fetchOptional('games-sheet', () => readSheet('games', { limitRows: 8000, limitCols: 40 }), { header: [], rows: [] }),
    fetchOptional('logs-sheet', () => readSheet('logs', { limitRows: MAX_SAFE_LOG_ROWS, limitCols: 30 }), { header: [], rows: [] }),
    fetchOptional('avatars-map', () => getAvatarsMap(), new Map())
  ]);

  const seasonStart = String(season?.dateStart || '').slice(0, 10);
  const seasonEnd = String(season?.dateEnd || '').slice(0, 10);
  const seasonLabel = season?.uiLabel || season?.label || 'Поточний сезон';

  const roster = parseLeagueLiveRoster(leagueSheet?.rows || [], leagueSheet?.header || [], avatarsMap);
  const statsByNick = new Map(roster.map((player) => [normalizeHeader(player.nickname), {
    ...player,
    matches: 0,
    battles: 0,
    wins: 0,
    draws: 0,
    losses: 0,
    winRate: null,
    mvp1: 0,
    mvp2: 0,
    mvp3: 0,
    mvpTotal: 0,
    delta: 0
  }]));

  const parsedGames = parseMatchesCached(gamesSheet || { header: [], rows: [] });
  const parsedLogs = parseLogsCached(logsSheet || { header: [], rows: [] });
  const liveGames = parsedGames
    .filter((match) => match.league === league && inDateRange(match.date, seasonStart, seasonEnd));
  const liveLogs = deriveLogDeltas(parsedLogs)
    .filter((entry) => entry.league === league && inDateRange(entry.date, seasonStart, seasonEnd));
  const seasonBaselineByNick = buildSeasonBaselineByNick(parsedLogs, league, seasonStart, seasonEnd);

  liveGames.forEach((game) => {
    const teams = { team1: game.team1 || [], team2: game.team2 || [], team3: game.team3 || [], team4: game.team4 || [] };
    const battlesPerMatch = safeRoundCount(game.rawSeries) || 1;
    const participants = [];

    Object.entries(teams).forEach(([teamKey, members]) => {
      members.forEach((nick) => {
        const key = normalizeHeader(nick);
        const row = statsByNick.get(key);
        if (!row) return;
        participants.push({ key, teamKey });
        row.matches += 1;
        row.battles += battlesPerMatch;
        if (game.winner === 'tie') row.draws += 1;
        else if (game.winner === teamKey) row.wins += 1;
        else row.losses += 1;
      });
    });

    const mvp1 = normalizeHeader(game.mvp1);
    const mvp2 = normalizeHeader(game.mvp2);
    const mvp3 = normalizeHeader(game.mvp3);
    participants.forEach(({ key }) => {
      const row = statsByNick.get(key);
      if (!row) return;
      if (mvp1 && key === mvp1) row.mvp1 += 1;
      if (mvp2 && key === mvp2) row.mvp2 += 1;
      if (mvp3 && key === mvp3) row.mvp3 += 1;
    });
  });

  liveLogs.forEach((entry) => {
    const key = normalizeHeader(entry.nick);
    const row = statsByNick.get(key);
    if (!row) return;
    const delta = Number(entry.delta);
    if (Number.isFinite(delta)) row.delta += delta;
  });

  statsByNick.forEach((row, key) => {
    const baseline = seasonBaselineByNick.get(key);
    const points = Number(row.points);
    if (Number.isFinite(points) && Number.isFinite(baseline)) {
      row.delta = points - baseline;
    }
  });

  const playersWithSeasonState = [...statsByNick.values()]
    .map((player) => {
      const totalMatches = player.wins + player.draws + player.losses;
      const mvpTotal = player.mvp1 + player.mvp2 + player.mvp3;
      const hasSeasonParticipation = totalMatches > 0 || Number(player.battles || 0) > 0;
      return {
        ...player,
        mvpTotal,
        winRate: totalMatches > 0 ? Number(((player.wins / totalMatches) * 100).toFixed(1)) : null,
        isSeasonActive: hasSeasonParticipation
      };
    });

  const activePlayers = playersWithSeasonState
    .filter((player) => player.isSeasonActive)
    .sort((a, b) => b.points - a.points || b.wins - a.wins || a.nickname.localeCompare(b.nickname, 'uk'))
    .map((player, index) => ({ ...player, place: index + 1 }));

  const inactivePlayers = playersWithSeasonState
    .filter((player) => !player.isSeasonActive)
    .sort((a, b) => b.points - a.points || b.wins - a.wins || a.nickname.localeCompare(b.nickname, 'uk'));

  const players = [...activePlayers, ...inactivePlayers.map((player) => ({ ...player, place: null }))];

  const top10 = activePlayers.slice(0, 10);
  const rankDistribution = getRankDistribution(activePlayers.map((p) => ({ ...p, rankLetter: p.rankLetter || rankFromPoints(p.points || 0) })));
  const summary = {
    activePlayersCount: activePlayers.length,
    playersCount: players.length,
    matchesCount: liveGames.length,
    battlesCount: liveGames.reduce((sum, game) => sum + (safeRoundCount(game.rawSeries) || 1), 0),
    avgRating: activePlayers.length ? Math.round(activePlayers.reduce((sum, p) => sum + (p.points || 0), 0) / activePlayers.length) : 0,
    totalMvp: activePlayers.reduce((sum, p) => sum + (p.mvpTotal || 0), 0),
    rankDistribution
  };

  const progress = {
    bestGrowth: [...activePlayers].sort((a, b) => (b.delta || 0) - (a.delta || 0))[0] || null,
    mostMvp: [...activePlayers].sort((a, b) => (b.mvpTotal || 0) - (a.mvpTotal || 0))[0] || null,
    biggestMinus: [...activePlayers].sort((a, b) => (a.delta || 0) - (b.delta || 0))[0] || null
  };

  const gamesByDay = new Map();
  liveGames.forEach((game) => {
    if (!game.date) return;
    const day = gamesByDay.get(game.date) || { date: game.date, matchesCount: 0, battlesCount: 0, matches: [] };
    day.matchesCount += 1;
    day.battlesCount += safeRoundCount(game.rawSeries) || 1;
    day.matches.push(game);
    gamesByDay.set(game.date, day);
  });

  const latestDay = [...gamesByDay.values()].sort((a, b) => b.date.localeCompare(a.date))[0] || null;
  const nicknameByKey = new Map(players.map((player) => [normalizeHeader(player.nickname), player.nickname]));
  const latestDaySummary = latestDay ? getGameDaySummaryFromMatches(latestDay.matches, nicknameByKey) : null;
  const lastGameDay = latestDay ? {
    date: latestDay.date,
    matchesCount: latestDay.matchesCount,
    battlesCount: latestDay.battlesCount,
    mvp: latestDaySummary?.mvp || null
  } : { date: '', matchesCount: 0, battlesCount: 0, mvp: null };

  const result = {
    league,
    seasonLabel,
    players,
    activePlayers,
    top10,
    summary,
    progress,
    awards: buildCurrentLeagueAwards(activePlayers, progress, seasonLabel),
    lastGameDay,
    dataStatus: makeDataStatus({
      source: 'live',
      ok: true,
      updatedAt: new Date().toISOString()
    })
  };

  debugLog('[dataHub] dataStatus', {
    source: result.dataStatus.source,
    ok: result.dataStatus.ok,
    updatedAt: result.dataStatus.updatedAt
  });
  return writeCache(cacheKey, result);
}

export async function getLiveLeaguePlayerByNick({ league = 'kids', nick } = {}) {
  const normalized = normalizeHeader(nick);
  if (!normalized) return null;
  const data = await getCurrentLeagueLiveStats(league);
  return data.players.find((player) => normalizeHeader(player.nickname) === normalized) || null;
}

export async function getLeagueLiveData(leagueId = 'kids') {
  const league = normalizeLeague(leagueId) || 'kids';
  const cacheKey = `league-live:${league}`;
  const cachedEntry = readCacheEntry(cacheKey, TTL.leagueSnapshot);
  if (cachedEntry?.value) {
    const cachedUpdatedAt = cachedEntry.value?.dataStatus?.updatedAt || new Date(cachedEntry.ts).toISOString();
    return {
      ...cachedEntry.value,
      dataStatus: makeDataStatus({
        source: 'cache',
        ok: false,
        updatedAt: cachedUpdatedAt,
        message: 'Live data unavailable'
      })
    };
  }

  const leagueSheet = await fetchCritical(`${league}-sheet`, () => readSheet(league, { limitRows: 3000, limitCols: 40 }));
  const [logsSheet, gamesSheet, avatarsMap] = await Promise.all([
    fetchOptional('logs-sheet', () => readSheet('logs', { limitRows: MAX_SAFE_LOG_ROWS, limitCols: 30 }), { header: [], rows: [] }),
    fetchOptional('games-sheet', () => readSheet('games', { limitRows: 6000, limitCols: 40 }), { header: [], rows: [] }),
    fetchOptional('avatars-map', () => getAvatarsMap(), new Map())
  ]);

  const players = parseLeagueTableForLive(leagueSheet?.rows || [], leagueSheet?.header || [], avatarsMap);
  const recentLogs = deriveLogDeltas(normalizeLogs(logsSheet?.rows || [], logsSheet?.header || []).map((entry) => ({
    timestamp: entry.timestamp,
    tsMs: entry.tsMs,
    date: parseDateOnly(entry.timestamp),
    league: entry.league,
    nick: entry.nickname,
    delta: entry.delta,
    newPoints: entry.newPoints
  })))
    .filter((entry) => entry.league === league)
    .sort((a, b) => (b.tsMs || 0) - (a.tsMs || 0));
  const recentGames = normalizeGames(gamesSheet?.rows || [], gamesSheet?.header || [])
    .filter((entry) => entry.league === league)
    .sort((a, b) => (b.tsMs || 0) - (a.tsMs || 0));

  const logsDeltaByNick = new Map();
  const baselineByNick = buildSeasonBaselineByNick(recentLogs, league, '', '');
  recentLogs.forEach((entry) => {
    const key = String(entry.nick || '').trim().toLowerCase();
    if (!key) return;
    const delta = Number(entry.delta);
    if (Number.isFinite(delta)) logsDeltaByNick.set(key, (logsDeltaByNick.get(key) || 0) + delta);
  });
  const mvpByNick = new Map();
  recentGames.forEach((game) => {
    const key = String(game.mvp || '').trim().toLowerCase();
    if (!key) return;
    mvpByNick.set(key, (mvpByNick.get(key) || 0) + 1);
  });

  const enrichedPlayers = players.map((player) => {
    const key = player.nickname.toLowerCase().trim();
    return {
      ...player,
      delta: Number.isFinite(Number(baselineByNick.get(key)))
        ? (Number(player.points) || 0) - Number(baselineByNick.get(key))
        : (player.delta || logsDeltaByNick.get(key) || 0),
      mvp: player.mvp || mvpByNick.get(key) || 0
    };
  });

  const matchesCount = recentGames.length;
  const avgRating = enrichedPlayers.length ? Math.round(enrichedPlayers.reduce((sum, p) => sum + (p.points || 0), 0) / enrichedPlayers.length) : 0;
  const totalMvp = enrichedPlayers.reduce((sum, p) => sum + (p.mvp || 0), 0);
  const avgActivity = enrichedPlayers.length ? (enrichedPlayers.reduce((sum, p) => sum + (p.games || 0), 0) / enrichedPlayers.length) : 0;
  const rankDistribution = getRankDistribution(enrichedPlayers);
  const bestGrowth = [...enrichedPlayers].sort((a, b) => (b.delta || 0) - (a.delta || 0))[0] || null;
  const biggestMinus = [...enrichedPlayers].sort((a, b) => (a.delta || 0) - (b.delta || 0))[0] || null;
  const mostMvp = [...enrichedPlayers].sort((a, b) => (b.mvp || 0) - (a.mvp || 0))[0] || null;
  const progress = { bestGrowth, biggestMinus, mostMvp };

  const result = {
    league,
    players: enrichedPlayers,
    top10: enrichedPlayers.slice(0, 10),
    summary: {
      playersCount: enrichedPlayers.length,
      matchesCount,
      avgRating,
      totalMvp,
      avgActivity: Number(avgActivity.toFixed(1)),
      rankDistribution
    },
    progress,
    awards: buildAwards(enrichedPlayers, recentGames, progress),
    recentGames,
    recentLogs,
    dataStatus: makeDataStatus({
      source: 'live',
      ok: true,
      updatedAt: new Date().toISOString()
    })
  };
  debugLog('[dataHub] dataStatus', {
    source: result.dataStatus.source,
    ok: result.dataStatus.ok,
    updatedAt: result.dataStatus.updatedAt
  });
  return writeCache(cacheKey, result);
}

export async function getHomeLiveData() {
  const [adultsSheet, kidsSheet] = await Promise.all([
    fetchCritical('sundaygames-sheet', () => readSheet('sundaygames', { limitRows: 2000, limitCols: 30 })),
    fetchCritical('kids-sheet', () => readSheet('kids', { limitRows: 2000, limitCols: 30 }))
  ]);
  const [logsSheet, gamesSheet, avatarsMap] = await Promise.all([
    fetchOptional('logs-sheet', () => readSheet('logs', { limitRows: MAX_SAFE_LOG_ROWS, limitCols: 30 }), { header: [], rows: [] }),
    fetchOptional('games-sheet', () => readSheet('games', { limitRows: 5000, limitCols: 30 }), { header: [], rows: [] }),
    fetchOptional('avatars-map', () => getAvatarsMap(), new Map())
  ]);

  return {
    adults: normalizeLeagueTable(adultsSheet.rows, adultsSheet.header, 'sundaygames', avatarsMap),
    kids: normalizeLeagueTable(kidsSheet.rows, kidsSheet.header, 'kids', avatarsMap),
    logs: normalizeLogs(logsSheet.rows, logsSheet.header),
    games: normalizeGames(gamesSheet.rows, gamesSheet.header)
  };
}
function buildStatsFromMatches(matches, league, pointsByNick = new Map()) {
  const map = new Map();
  const touch = (nick) => {
    const key = normalizeHeader(nick);
    if (!map.has(key)) map.set(key, { nick, points: pointsByNick.get(key) ?? null, games: 0, wins: 0, draws: 0, losses: 0, winRate: null, mvp: 0, mvp2: 0, mvp3: 0, inactive: false });
    return map.get(key);
  };

  for (const match of matches) {
    if (normalizeLeague(match.league) !== normalizeLeague(league)) continue;
    const teams = {
      team1: Array.isArray(match.team1) ? match.team1 : [],
      team2: Array.isArray(match.team2) ? match.team2 : [],
      team3: Array.isArray(match.team3) ? match.team3 : [],
      team4: Array.isArray(match.team4) ? match.team4 : []
    };
    const winner = normalizeWinnerToken(match.winner);
    Object.values(teams).forEach((list) => {
      for (const nick of list) {
        const row = touch(nick); row.games += 1;
        if (winner === 'tie') row.draws += 1;
        else if (Array.isArray(teams[winner]) && teams[winner].map(normalizeHeader).includes(normalizeHeader(nick))) row.wins += 1;
        else row.losses += 1;
        if (normalizeHeader(match.mvp1) === normalizeHeader(nick)) row.mvp += 1;
        if (normalizeHeader(match.mvp2) === normalizeHeader(nick)) row.mvp2 += 1;
        if (normalizeHeader(match.mvp3) === normalizeHeader(nick)) row.mvp3 += 1;
      }
    });
  }

  map.forEach((row) => { row.winRate = row.games ? Math.round((row.wins / row.games) * 100) : null; });

  const leagueMatches = matches.filter((match) => normalizeLeague(match.league) === normalizeLeague(league));
  map.battles = leagueMatches.length;
  map.rounds = leagueMatches.reduce((sum, match) => sum + safeRoundCount(match.roundsCount ?? match.rounds ?? match.rawSeries), 0);
  return map;
}

function mapToRows(statsMap, avatarsMap = new Map()) {
  return [...statsMap.values()].sort((a, b) => (b.points ?? -999999) - (a.points ?? -999999) || b.wins - a.wins || a.nick.localeCompare(b.nick, 'uk')).map((row, index) => {
    const rankLetter = rankFromPoints(row.points || 0);
    return { place: index + 1, ...row, avatarUrl: avatarsMap.get(normalizeHeader(row.nick)) || '', rankLetter, rank: rankMeta(rankLetter) };
  });
}

function getRankDistribution(players = []) {
  const dist = { S: 0, A: 0, B: 0, C: 0, D: 0, E: 0, F: 0 };
  players.forEach((p) => { dist[p.rankLetter || rankFromPoints(p.points || 0)] += 1; });
  return dist;
}

function pointsMapFromRows(rows = []) {
  const map = new Map();
  rows.forEach((row) => { if (row.nick && row.points !== null) map.set(normalizeHeader(row.nick), row.points); });
  return map;
}

async function getSeasonBundle(season) {
  const key = `bundle:${season.id}`;
  const cached = readCache(key, TTL.ratings);
  if (cached) return cached;

  return withInFlight(`load:${key}`, async () => {
    const refreshed = readCache(key, TTL.ratings);
    if (refreshed) return refreshed;

  const emptySheet = { header: [], rows: [] };

  if (season.isStatic) {
    const archive = await readStaticSeason(season.id);
    if (archive?.leagues) {
      const leagues = Object.entries(archive.leagues);
      return writeCache(key, {
        matches: leagues.flatMap(([league, data]) => (data.matches || []).map((game) => ({ ...game, league }))),
        logEntries: leagues.flatMap(([league, data]) => (data.logs || []).map((entry) => ({
          ...entry, league, date: parseDateOnly(entry.timestamp), tsMs: parseLogTimestamp(entry.timestamp)
        }))),
        archivedPlayers: leagues.flatMap(([league, data]) => (data.table || []).map((player) => ({ ...player, league })))
      });
    }
  }

  const [seasonSheet, kidsSheet, sundaySheet, gamesSheet, logsSheet] = await Promise.all([
    season.sources.seasonSheet
      ? loadSoftCritical(`${season.id}:season-sheet`, () => readSheet(season.sources.seasonSheet), null)
      : Promise.resolve(null),
    season.sources.kidsSheet
      ? loadSoftCritical(`${season.id}:kids-sheet`, () => readSheet(season.sources.kidsSheet), null)
      : Promise.resolve(null),
    season.sources.sundaygamesSheet
      ? loadSoftCritical(`${season.id}:sundaygames-sheet`, () => readSheet(season.sources.sundaygamesSheet), null)
      : Promise.resolve(null),
    season.sources.gamesSheet
      ? loadSoftCritical(`${season.id}:games-sheet`, () => readSheet(season.sources.gamesSheet), null)
      : Promise.resolve(null),
    season.sources.logsSheet
      ? loadOptional(`${season.id}:logs-sheet`, () => readSheet(season.sources.logsSheet), emptySheet)
      : Promise.resolve(null)
  ]);

  const normalizedBundle = {
    season: seasonSheet || emptySheet,
    kids: kidsSheet || emptySheet,
    sunday: sundaySheet || emptySheet,
    games: gamesSheet || emptySheet,
    logs: logsSheet || emptySheet,
    seasonSheet: seasonSheet || emptySheet,
    kidsSheet: kidsSheet || emptySheet,
    sundaySheet: sundaySheet || emptySheet,
    gamesSheet: gamesSheet || emptySheet,
    logsSheet: logsSheet || emptySheet,
    matches: parseMatches(gamesSheet || seasonSheet || kidsSheet || sundaySheet || emptySheet) || [],
    logEntries: parseLogs(logsSheet || emptySheet) || []
  };

    return writeCache(key, normalizedBundle);
  });
}

export async function getAvatarsMap() {
  const key = 'avatars';
  const cached = readCache(key, TTL.avatars);
  if (cached) return cached;
  const map = new Map();
  try {
    const payload = await gasCall('listAvatars', {}, 12_000, TTL.avatars);
    const items = Array.isArray(payload?.items) ? payload.items : Array.isArray(payload?.rows) ? payload.rows : [];
    items.forEach((item) => {
      const nick = String(item.nick || item.Nick || '').trim();
      const url = String(item.url || item.URL || '').trim();
      if (nick && url) map.set(normalizeHeader(nick), url);
    });
  } catch {}
  if (!map.size) {
    try {
      const sheet = await readSheet('avatars', { limitRows: 2000, limitCols: 10 });
      const header = (sheet.header || []).map(normalizeHeader);
      const nickIndex = header.findIndex((value) => ['nickname', 'nick'].includes(value));
      const urlIndex = header.findIndex((value) => ['avatarurl', 'avatar', 'url'].includes(value));
      (sheet.rows || []).forEach((row) => {
        const nick = String(row?.[nickIndex] || '').trim();
        const url = String(row?.[urlIndex] || '').trim();
        if (nick && url) map.set(normalizeHeader(nick), url);
      });
    } catch {}
  }
  return writeCache(key, map);
}

export async function getCurrentSeason() {
  const config = await loadSeasonsConfig();
  return getSeasonByDate(config);
}


function extractSnapshotPayload(payload = {}) {
  return payload?.snapshot || payload?.data || payload?.result || payload;
}

function normalizeHomeStats(raw = {}) {
  const playerGames = toNumber(raw.playerGames, null) ?? toNumber(raw.games, 0) ?? 0;
  return {
    playerGames,
    battles: toNumber(raw.battles, null) ?? toNumber(raw.battlesCount, null) ?? 0,
    rounds: toNumber(raw.rounds, null) ?? toNumber(raw.roundsCount, 0) ?? 0,
    players: toNumber(raw.players, null) ?? toNumber(raw.playersCount, 0) ?? 0
  };
}

function normalizeHomeTop5(rawTop5, fallbackTop1) {
  if (Array.isArray(rawTop5) && rawTop5.length) return rawTop5;
  if (Array.isArray(fallbackTop1) && fallbackTop1.length) return fallbackTop1.slice(0, 5);
  if (fallbackTop1 && typeof fallbackTop1 === 'object') return [fallbackTop1];
  return [];
}

function normalizeLeagueSnapshotResponse(payload, season, league) {
  const snap = extractSnapshotPayload(payload);
  if (!snap || typeof snap !== 'object') return null;
  const table = Array.isArray(snap.table) ? snap.table : Array.isArray(snap.leaderboard) ? snap.leaderboard : [];
  const seasonStats = snap.seasonStats || snap.stats || {};
  return {
    seasonId: snap.seasonId || season.id,
    seasonTitle: snap.seasonTitle || season.uiLabel,
    league: normalizeLeague(snap.league) || league,
    top3: Array.isArray(snap.top3) && snap.top3.length ? snap.top3 : table.slice(0, 3),
    table,
    leaderboard: table,
    seasonStats: {
      games: toNumber(seasonStats.games, 0) || 0,
      wins: toNumber(seasonStats.wins, 0) || 0,
      losses: toNumber(seasonStats.losses, 0) || 0,
      draws: toNumber(seasonStats.draws, 0) || 0,
      pointsDelta: toNumber(seasonStats.pointsDelta, 0) || 0,
      players: toNumber(seasonStats.players, table.length) || table.length,
      rounds: toNumber(seasonStats.rounds, 0) || 0,
      mvp: seasonStats.mvp || null
    },
    rankDistribution: snap.rankDistribution || getRankDistribution(table),
    matches: Array.isArray(snap.matches) ? snap.matches : []
  };
}

export async function getLeagueSnapshot(leagueOrOptions = 'kids', seasonIdArg) {
  const config = await loadSeasonsConfig();
  const league = typeof leagueOrOptions === 'object' ? (leagueOrOptions.league || leagueOrOptions.leagueId) : leagueOrOptions;
  const seasonId = typeof leagueOrOptions === 'object' ? leagueOrOptions.seasonId : seasonIdArg;
  const season = getSeasonById(config, seasonId);
  const selectedLeague = normalizeLeague(league) || 'kids';
  const cacheKey = `league:${season.id}:${selectedLeague}`;
  const cached = readCache(cacheKey, TTL.leagueSnapshot);
  if (cached) return cached;

  if (season.isStatic) {
    const staticData = await readStaticSeason(season.id);
    const leagueData = staticData?.leagues?.[selectedLeague];
    if (leagueData?.table?.length) {
      return writeCache(cacheKey, {
        seasonId: season.id,
        seasonTitle: staticData.seasonTitle || season.uiLabel,
        league: selectedLeague,
        top3: leagueData.table.slice(0, 3),
        table: leagueData.table,
        leaderboard: leagueData.table,
        seasonStats: leagueData.summary || { games: 0, wins: 0, losses: 0, draws: 0, pointsDelta: 0, players: leagueData.table.length, rounds: 0, mvp: null },
        rankDistribution: leagueData.rankDistribution || getRankDistribution(leagueData.table),
        matches: Array.isArray(leagueData.matches) ? leagueData.matches : []
      });
    }
  }

  if (!season.isStatic && season.id === config.currentSeasonId) {
    const [live, sheet] = await Promise.all([
      getCurrentLeagueLiveStats(selectedLeague),
      readSheet('games', { limitRows: 8000, limitCols: 40 })
    ]);
    const matches = parseMatchesCached(sheet).filter((game) => game.league === selectedLeague && inDateRange(game.date, season.dateStart, season.dateEnd));
    const table = live.players.map((player) => ({ ...player, nick: player.nickname, games: player.matches, mvp: player.mvp1 }));
    return writeCache(cacheKey, { seasonId: season.id, seasonTitle: season.uiLabel, league: selectedLeague,
      table, leaderboard: table, top3: table.filter(p => p.isSeasonActive).slice(0, 3), matches,
      seasonStats: { games: matches.length, rounds: live.summary.battlesCount, players: live.activePlayers.length },
      rankDistribution: live.summary.rankDistribution });
  }

  try {
    const snapshotPayload = await gasCall('getSnapshot', { scope: 'league', league: selectedLeague, seasonId: season.id }, 12_000, TTL.leagueSnapshot);
    const normalizedSnapshot = normalizeLeagueSnapshotResponse(snapshotPayload, season, selectedLeague);
    if (normalizedSnapshot) return writeCache(cacheKey, normalizedSnapshot);
  } catch (error) {
    debugLog('[dataHub] getSnapshot league fallback', { seasonId: season.id, league: selectedLeague, error: String(error?.message || error) });
  }

  const [bundle, avatars] = await Promise.all([
    getSeasonBundle(season),
    loadOptional('avatars-map', () => getAvatarsMap(), new Map())
  ]);
  let rows = parseScoreboardRows(bundle.season || bundle.seasonSheet || { header: [], rows: [] }, selectedLeague);
  const fallbackSheet = selectedLeague === 'kids'
    ? (bundle.kids || bundle.kidsSheet || { header: [], rows: [] })
    : (bundle.sunday || bundle.sundaySheet || { header: [], rows: [] });
  const fallbackRows = parseScoreboardRows(fallbackSheet || { header: [], rows: [] }, selectedLeague);
  if (!rows.length) rows = fallbackRows;
  const pointsByNick = rows.length ? pointsMapFromRows(rows) : pointsMapFromRows(fallbackRows);
  const bundleGames = Array.isArray(bundle.matches) ? bundle.matches : parseMatches(bundle.games || bundle.gamesSheet || { header: [], rows: [] });
  let statsMap = buildStatsFromMatches(bundleGames, selectedLeague, pointsByNick);

  if (!statsMap.size && rows.length) statsMap = new Map(rows.map((row) => [normalizeHeader(row.nick), row]));
  else if (rows.length) {
    rows.forEach((row) => {
      const key = normalizeHeader(row.nick);
      if (!statsMap.has(key)) statsMap.set(key, row);
      else Object.assign(statsMap.get(key), { ...statsMap.get(key), ...row, points: row.points ?? statsMap.get(key).points });
    });
  }

  if (!rows.length && !bundleGames.length) {
    debugWarn('[snapshot] no data, returning empty');
    return {
      players: [],
      matches: [],
      logs: [],
      rankDistribution: {}
    };
  }

  const leaderboard = mapToRows(statsMap, avatars);
  const seasonStats = leaderboard.reduce((acc, item) => {
    acc.games += item.games || 0; acc.wins += item.wins || 0; acc.draws += item.draws || 0; acc.losses += item.losses || 0; acc.pointsDelta += item.points || 0;
    return acc;
  }, { games: 0, wins: 0, draws: 0, losses: 0, pointsDelta: 0, players: leaderboard.length, rounds: 0, mvp: 0 });
  const leagueMatches = bundleGames.filter((m) => normalizeLeague(m.league) === selectedLeague);
  const volume = deriveGameAndBattleCounts(leagueMatches);
  seasonStats.playerGames = seasonStats.games;
  seasonStats.rounds = leagueMatches.reduce((sum, m) => sum + safeRoundCount(m.roundsCount ?? m.rounds ?? m.rawSeries), 0);
  seasonStats.battles = volume.battlesCount;
  seasonStats.games = volume.gamesCount;
  seasonStats.metricsExact = volume.exact;
  seasonStats.mvp = leaderboard.reduce((best, p) => (p.mvp > (best.mvp || -1) ? p : best), {}).nick || null;

  const normalized = writeCache(cacheKey, { seasonId: season.id, seasonTitle: season.uiLabel, league: selectedLeague, top3: leaderboard.slice(0, 3), table: leaderboard, leaderboard, seasonStats, rankDistribution: getRankDistribution(leaderboard), matches: leagueMatches });
  return normalized || {
    players: [],
    matches: [],
    logs: [],
    rankDistribution: {}
  };
}


export async function getLiveLeagueSnapshot(league = 'kids') {
  const config = await loadSeasonsConfig();
  const currentSeason = getSeasonById(config, config.currentSeasonId);
  const selectedLeague = normalizeLeague(league) || 'kids';
  const cacheKey = `liveleague:${selectedLeague}`;
  const cached = readCache(cacheKey, TTL.leagueSnapshot);
  if (cached) return cached;

  const payload = await gasCall('getSnapshot', { scope: 'league', league: selectedLeague }, 12_000, TTL.leagueSnapshot);
  const normalized = normalizeLeagueSnapshotResponse(payload, currentSeason, selectedLeague);
  if (!normalized) {
    debugWarn('[snapshot] normalized missing');
    return {
      players: [],
      matches: [],
      logs: [],
      rankDistribution: {}
    };
  }
  return writeCache(cacheKey, { ...normalized, updatedAt: pickFirst(normalized?.seasonStats?.updated_at, payload?.updated_at, payload?.timestamp, '') || '' }) || {
    players: [],
    matches: [],
    logs: [],
    rankDistribution: {}
  };
}

export async function getHomeOverview() {
  return getHomeFast();
}

export async function getHomeFast() {
  const season = await getCurrentSeason();
  const todayYMD = getKyivTodayYMD();
  const dynamicSeason = getSeasonBoundsByDate(todayYMD);
  const seasonStart = dynamicSeason.seasonStart || season.dateStart;
  const seasonEnd = dynamicSeason.seasonEnd || season.dateEnd;
  const cacheKey = `home:${season.id}:${seasonStart}:${seasonEnd}`;
  const cached = readCache(cacheKey, TTL.home);
  if (cached) return cached;
  const [kidsSheet, adultsSheet, gamesSheet, avatars] = await Promise.all([
    readSheet('kids', { limitRows: 2000, limitCols: 30 }),
    readSheet('sundaygames', { limitRows: 2000, limitCols: 30 }),
    readSheet('games', { limitRows: 5000, limitCols: 30 }),
    getAvatarsMap()
  ]);

  const kidsTable = mapToRows(new Map(parseScoreboardRows(kidsSheet, 'kids').map((p) => [normalizeHeader(p.nick), p])), avatars);
  const adultsTable = mapToRows(new Map(parseScoreboardRows(adultsSheet, 'sundaygames').map((p) => [normalizeHeader(p.nick), p])), avatars);
  const allGames = parseHomeGamesRowsCached(gamesSheet || {});
  const seasonGames = allGames.filter((entry) => entry.day >= seasonStart && entry.day <= seasonEnd);
  const winRateByLeague = buildLeaguePlayerStats(seasonGames);
  const kidsGames = allGames.filter((entry) => entry.league === 'kids');
  const adultsGames = allGames.filter((entry) => entry.league === 'sundaygames');
  const statsKids = computeLeagueHomeStats(kidsGames, seasonStart, seasonEnd);
  const statsAdults = computeLeagueHomeStats(adultsGames, seasonStart, seasonEnd);
  const seasonSchedule = countScheduledDays(seasonStart, seasonEnd, todayYMD);
  const enrichTop = (table, league) => table.map((row) => {
    const stats = winRateByLeague.get(league)?.get(normalizeHeader(row.nick));
    return { ...row, winRate: stats?.winRate ?? null, playedGames: stats?.playedGames ?? 0 };
  });

  return writeCache(cacheKey, {
    seasonId: season.id,
    seasonTitle: season.uiLabel,
    seasonDateStart: seasonStart,
    seasonDateEnd: seasonEnd,
    seasonSchedule,
    top5Kids: enrichTop(kidsTable, 'kids').slice(0, 5),
    top5Adults: enrichTop(adultsTable, 'sundaygames').slice(0, 5),
    kidsMetrics: statsKids,
    adultsMetrics: statsAdults,
    rankDistKids: getRankDistribution(kidsTable),
    rankDistAdults: getRankDistribution(adultsTable)
  });
}

export function getGameDaySummaryFromMatches(matches = [], nicknameByKey = new Map()) {
  const mvpRows = new Map();
  const registerMvp = (nick, scoreValue = 0, mvp1Value = 0) => {
    const key = normalizeHeader(nick);
    if (!key) return;
    const row = mvpRows.get(key) || { key, score: 0, mvp1: 0 };
    row.score += scoreValue;
    row.mvp1 += mvp1Value;
    mvpRows.set(key, row);
  };

  (Array.isArray(matches) ? matches : []).forEach((match) => {
    registerMvp(match?.mvp1, 12, 1);
    registerMvp(match?.mvp2, 7, 0);
    registerMvp(match?.mvp3, 3, 0);
  });

  const leader = [...mvpRows.values()].sort((a, b) => b.score - a.score || b.mvp1 - a.mvp1 || a.key.localeCompare(b.key, 'uk'))[0] || null;
  if (!leader) return { mvp: null, mvpKey: null, mvpScore: 0 };
  return {
    mvp: nicknameByKey.get(leader.key) || leader.key,
    mvpKey: leader.key,
    mvpScore: leader.score
  };
}

export async function getGameDayView({ dateYMD, league } = {}) {
  const day = dateYMD || new Date().toISOString().slice(0, 10);
  const selectedLeague = normalizeLeague(league) || 'sundaygames';
  const key = `gameday:${day}:${selectedLeague}`;
  const cached = readCache(key, TTL.gameday);
  if (cached) return cached;

  const season = await getSeasonByDate((await loadSeasonsConfig()), day);
  const bundle = await getSeasonBundle(season);
  const matches = bundle.matches.filter((m) => normalizeLeague(m.league) === selectedLeague && m.date === day);
  const logsByMatch = (matches || []).map((match) => {
    const centerTs = Date.parse(match.timestamp);
    const participants = new Set([...match.team1, ...match.team2].map(normalizeHeader));
    const entries = (bundle.logEntries || []).filter((entry) => {
      if (normalizeLeague(entry.league) !== selectedLeague) return false;
      if (entry.date !== day) return false;
      if (!participants.has(normalizeHeader(entry.nick))) return false;
      if (!Number.isFinite(centerTs) || !Number.isFinite(entry.tsMs)) return true;
      return Math.abs(entry.tsMs - centerTs) <= 60_000;
    });
    return entries;
  });
  const mvpCounts = {};
  const playersMap = new Map();
  matches.forEach((m) => {
    [m.mvp1, m.mvp2, m.mvp3].filter(Boolean).forEach((nick) => {
      const k = normalizeHeader(nick);
      mvpCounts[k] = (mvpCounts[k] || 0) + 1;
    });
    [...m.team1, ...m.team2].forEach((nick) => {
      const k = normalizeHeader(nick);
      playersMap.set(k, { nick, games: (playersMap.get(k)?.games || 0) + 1, mvp: mvpCounts[k] || 0 });
    });
  });

  const view = {
    dateYMD: day,
    league: selectedLeague,
    matches,
    roundsCount: matches.reduce((sum, m) => sum + safeRoundCount(m.roundsCount ?? m.rounds ?? m.rawSeries), 0),
    ...deriveGameAndBattleCounts(matches),
    playersToday: [...playersMap.values()].sort((a, b) => b.games - a.games || a.nick.localeCompare(b.nick, 'uk')),
    mvpCounts,
    logsByMatch
  };
  return writeCache(key, view);
}

export async function listSeasonMasters(options = {}) {
  const includeCurrent = options?.includeCurrent === true;
  const key = `season-masters:list:${includeCurrent ? 'all' : 'archive'}`;
  const cached = readCache(key, TTL.seasonDashboard);
  if (cached) return cached;
  const cfg = await loadSeasonsConfig();
  const configured = cfg.seasons
    .filter((season) => season.enabled !== false)
    .filter((season) => includeCurrent || season.id !== cfg.currentSeasonId)
    .map((season) => season.id);
  return writeCache(key, configured);
}

export async function getSeasonMaster(seasonId) {
  const season = String(seasonId || '').trim();
  if (!season) throw new Error('seasonId is required');
  if (seasonCache[season]) return seasonCache[season];

  const storageKey = `season-master:v3:${STATIC_SEASON_CACHE_VERSION}:${season}`;
  const stored = readStorageCache(storageKey, TTL.seasonMaster);
  if (stored) {
    seasonCache[season] = stored;
    return stored;
  }

  return withInFlight(`load:${storageKey}`, async () => {
    if (seasonCache[season]) return seasonCache[season];
    const refreshed = readStorageCache(storageKey, TTL.seasonMaster);
    if (refreshed) {
      seasonCache[season] = refreshed;
      return refreshed;
    }

    const store = (value) => {
      seasonCache[season] = value;
      writeStorageCache(storageKey, value);
      return value;
    };

    const config = await loadSeasonsConfig();
    const configuredSeason = config.seasons.find((item) => item.id === season);
    if (configuredSeason && !configuredSeason.isStatic && season === config.currentSeasonId) {
      const leagues = {};
      for (const league of ['sundaygames', 'kids']) {
        const live = await getCurrentLeagueLiveStats(league);
        leagues[league] = { summary: live.summary, table: live.players.map(player => ({
          ...player, nick: player.nickname, games: player.matches, inactive: !player.isSeasonActive,
          ratingStart: player.points - player.delta, ratingEnd: player.points, ratingDelta: player.delta
        })) };
      }
      return store(normalizeStaticSeasonMaster({ seasonId: season, seasonTitle: configuredSeason.uiLabel, leagues }, season));
    }
    if (configuredSeason?.isStatic) {
      const staticData = await readStaticSeason(season);
      const staticMaster = normalizeStaticSeasonMaster(staticData, season);
      if (staticMaster) return store(staticMaster);
    }
    try {
      const payload = await fetchSeasonMasterApi({ action: 'getSeasonMaster', season });
      return store(normalizeSeasonMasterPayload(payload, season));
    } catch (error) {
      const staticData = await readStaticSeason(season);
      const staticMaster = normalizeStaticSeasonMaster(staticData, season);
      if (staticMaster) return store(staticMaster);
      throw error;
    }
  });
}

export async function getSeasonSection(seasonId, sectionName) {
  const season = String(seasonId || '').trim();
  const section = String(sectionName || '').trim();
  if (!season) throw new Error('seasonId is required');
  if (!section) throw new Error('sectionName is required');

  const cachedMaster = seasonCache[season];
  if (cachedMaster?.sections && Object.prototype.hasOwnProperty.call(cachedMaster.sections, section)) {
    return cachedMaster.sections[section];
  }

  const payload = await fetchSeasonMasterApi({ action: 'getSeasonSection', season, section });
  const sectionData = payload?.sectionData || payload?.section || payload?.data || payload?.result || {};

  if (!seasonCache[season]) seasonCache[season] = { seasonId: season, sections: {} };
  if (!seasonCache[season].sections || typeof seasonCache[season].sections !== 'object') seasonCache[season].sections = {};
  seasonCache[season].sections[section] = sectionData;
  return sectionData;
}

export async function getSeasonsList() {
  const cfg = await loadSeasonsConfig();
  return cfg.seasons.filter((s) => s.enabled !== false).map((s) => ({ id: s.id, title: s.uiLabel, dateFrom: s.dateStart, dateTo: s.dateEnd, source: s.sources }));
}

export async function getSeasonDashboard(seasonId, league = 'kids') {
  const selectedLeague = normalizeLeague(league) || 'kids';
  const key = `dashboard:${seasonId}:${selectedLeague}`;
  const cached = readCache(key, TTL.seasonDashboard);
  if (cached) return cached;
  const snapshot = await getLeagueSnapshot(selectedLeague, seasonId);
  const totalPlayers = snapshot.table.length;
  const leaders = {
    mostGames: snapshot.table.reduce((best, p) => (p.games > (best.count || -1) ? { nick: p.nick, count: p.games } : best), {}),
    bestWinrate: snapshot.table.filter((p) => p.games >= 5).reduce((best, p) => (p.winRate > (best.winRate || -1) ? { nick: p.nick, winRate: p.winRate, games: p.games } : best), {}),
    mostTop1: snapshot.table.reduce((best, p) => (p.mvp > (best.count || -1) ? { nick: p.nick, count: p.mvp } : best), {}),
    mostTop2: snapshot.table.reduce((best, p) => (p.mvp2 > (best.count || -1) ? { nick: p.nick, count: p.mvp2 } : best), {}),
    mostTop3: snapshot.table.reduce((best, p) => (p.mvp3 > (best.count || -1) ? { nick: p.nick, count: p.mvp3 } : best), {})
  };
  const result = {
    seasonId: snapshot.seasonId,
    seasonTitle: snapshot.seasonTitle,
    league: selectedLeague,
    totals: {
      games: snapshot.seasonStats.games,
      battles: snapshot.seasonStats.battles,
      rounds: snapshot.seasonStats.rounds,
      players: totalPlayers,
      avgGamesPerPlayer: (totalPlayers && Number.isFinite(snapshot.seasonStats.games)) ? (snapshot.seasonStats.games / totalPlayers).toFixed(1) : 'N/A',
      avgPointsDeltaPerGame: Number.isFinite(snapshot.seasonStats.games) && snapshot.seasonStats.games
        ? Number((snapshot.seasonStats.pointsDelta / snapshot.seasonStats.games).toFixed(2))
        : 'N/A',
      wldLabel: `${snapshot.seasonStats.wins}/${snapshot.seasonStats.losses}/${snapshot.seasonStats.draws}`
    },
    rankDistribution: snapshot.rankDistribution,
    top3: snapshot.top3,
    leaders,
    tablePlayers: snapshot.table
  };
  return writeCache(key, result);
}

export async function getLeagueRankDistribution({ seasonId, league = 'kids' } = {}) {
  const snapshot = await getLeagueSnapshot(league, seasonId);
  return { seasonId: snapshot.seasonId, league: snapshot.league, distribution: snapshot.rankDistribution };
}

export async function getSeasonPlayerQuickCard({ seasonId, league, nick } = {}) {
  if (!nick) return null;
  const snapshot = await getLeagueSnapshot(league || 'kids', seasonId);
  const player = snapshot.table.find((p) => normalizeHeader(p.nick) === normalizeHeader(nick));
  if (!player) return null;
  return {
    nick: player.nick,
    avatarUrl: player.avatarUrl,
    rank: player.rank,
    points: player.points,
    games: player.games,
    wins: player.wins,
    losses: player.losses,
    draws: player.draws,
    winrate: player.winRate,
    mvp1: player.mvp,
    mvp2: player.mvp2,
    mvp3: player.mvp3,
    pointsDelta: player.points,
    bestStreak: null
  };
}

export async function buildPlayerCareer(nick, options = {}) {
  if (!nick) return null;
  const normalizedTargetNick = normalizePlayerKey(nick);
  const normalizedContext = normalizeLeague(typeof options === 'string' ? options : (options?.league || options?.profileLeagueContext || ''));
  const profileLeagueContext = normalizeLeagueKey(normalizedContext || '');
  const key = `profile-all:${normalizedTargetNick}:${profileLeagueContext || 'all'}`;
  const cached = readCache(key, TTL.profile);
  if (cached) return cached;

  const [avatars, seasonIds, config] = await Promise.all([
    getAvatarsMap(),
    listSeasonMasters({ includeCurrent: true }),
    loadSeasonsConfig()
  ]);
  const seasonMetaById = new Map((config?.seasons || []).map((season) => [season.id, season]));
  const seasonMasterResults = await Promise.allSettled(seasonIds.map((seasonId) => getSeasonMaster(seasonId)));

  const total = {
    games: 0,
    matches: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    winrate: null,
    top1: 0,
    top2: 0,
    top3: 0,
    mvpTotal: 0,
    peakPoints: null,
    cumulativeDelta: 0,
    bestRank: null,
    seasonsPlayed: 0
  };

  const playedSeasons = [];
  const seasonSet = new Set();
  const leagueGames = { kids: 0, sundaygames: 0 };
  const addWins = { kids: 0, sundaygames: 0 };

  for (let index = 0; index < seasonIds.length; index += 1) {
    const seasonId = seasonIds[index];
    const seasonResult = seasonMasterResults[index];
    if (seasonResult.status !== 'fulfilled') {
      debugLog('[dataHub] buildPlayerCareer skip season (master unavailable)', seasonId, String(seasonResult.reason?.message || seasonResult.reason));
      continue;
    }
    const seasonMaster = seasonResult.value;

    const players = Array.isArray(seasonMaster?.sections?.players) ? seasonMaster.sections.players : [];
    if (!players.length) continue;

    const playerRow = selectPlayerRowByLeague(players, nick, profileLeagueContext);
    if (!playerRow) continue;

    const seasonEntry = buildSeasonEntry(playerRow, {
      seasonId,
      seasonTitle: seasonMetaById.get(seasonId)?.uiLabel || resolveSeasonTitle(seasonMaster, seasonId),
      nickname: nick,
      profileLeagueContext
    });

    if (!isValidSeasonEntry(seasonEntry, { targetNick: nick, profileLeagueContext })) {
      debugLog('[dataHub] buildPlayerCareer skip invalid season entry', seasonId, { nick, league: profileLeagueContext });
      continue;
    }

    seasonSet.add(seasonId);
    playedSeasons.push(seasonEntry);

    if (seasonEntry.league === 'kids' || seasonEntry.league === 'sundaygames') {
      leagueGames[seasonEntry.league] += seasonEntry.matches || 0;
      addWins[seasonEntry.league] += seasonEntry.wins || 0;
    }

    total.games += seasonEntry.matches || 0;
    total.matches += seasonEntry.matches || 0;
    total.wins += seasonEntry.wins || 0;
    total.losses += seasonEntry.losses || 0;
    total.draws += seasonEntry.draws || 0;
    total.top1 += seasonEntry.mvp1 || 0;
    total.top2 += seasonEntry.mvp2 || 0;
    total.top3 += seasonEntry.mvp3 || 0;
    total.mvpTotal += seasonEntry.mvpTotal || 0;
    total.cumulativeDelta += seasonEntry.delta || 0;

    if (Number.isFinite(seasonEntry.ratingEnd) && (total.peakPoints === null || seasonEntry.ratingEnd > total.peakPoints)) total.peakPoints = seasonEntry.ratingEnd;
    if (isRankBetter(seasonEntry.rank, total.bestRank)) total.bestRank = seasonEntry.rank;
  }

  if (!playedSeasons.length) return null;

  playedSeasons.sort((a, b) => {
    const aDate = Date.parse(seasonMetaById.get(a.seasonId)?.dateStart || '');
    const bDate = Date.parse(seasonMetaById.get(b.seasonId)?.dateStart || '');
    if (Number.isFinite(aDate) && Number.isFinite(bDate) && aDate !== bDate) return bDate - aDate;
    return String(b.seasonId).localeCompare(String(a.seasonId));
  });
  total.seasonsPlayed = seasonSet.size;
  total.winrate = total.matches ? Number(((total.wins / total.matches) * 100).toFixed(1)) : null;
  total.totalMatches = total.matches;
  total.totalWins = total.wins;
  total.totalLosses = total.losses;
  total.totalDraws = total.draws;
  total.totalMvp = total.mvpTotal;
  total.careerWR = total.winrate;
  total.peakRating = total.peakPoints;

  const bestSeasonByPoints = [...playedSeasons].filter((row) => Number.isFinite(row.ratingEnd)).sort((a, b) => (b.ratingEnd || 0) - (a.ratingEnd || 0))[0] || null;
  const bestSeasonByDelta = [...playedSeasons].filter((row) => Number.isFinite(row.delta)).sort((a, b) => (b.delta || 0) - (a.delta || 0))[0] || null;
  const bestWinrateSeason = [...playedSeasons].filter((row) => Number.isFinite(row.winRate)).sort((a, b) => (b.winRate || 0) - (a.winRate || 0))[0] || null;
  const mostActiveSeason = [...playedSeasons].sort((a, b) => (b.matches || 0) - (a.matches || 0))[0] || null;
  const bestMvpSeason = [...playedSeasons].sort((a, b) => (b.mvpTotal || 0) - (a.mvpTotal || 0))[0] || null;
  const averageSeasonWinrate = playedSeasons.length
    ? Number((playedSeasons.reduce((sum, season) => sum + (Number.isFinite(season.winRate) ? season.winRate : 0), 0) / playedSeasons.length).toFixed(1))
    : null;

  const primaryLeague = (leagueGames.sundaygames > leagueGames.kids)
    ? 'sundaygames'
    : (leagueGames.sundaygames === leagueGames.kids && addWins.sundaygames > addWins.kids ? 'sundaygames' : 'kids');
  const achievements = buildAchievementProfile({ allTime: total, seasons: playedSeasons });

  return writeCache(key, {
    nick,
    avatar: avatars.get(normalizedTargetNick) || '',
    league: profileLeagueContext || primaryLeague,
    profileLeagueContext: profileLeagueContext || primaryLeague,
    allTime: total,
    seasons: playedSeasons,
    achievements,
    highlights: {
      bestSeasonByPoints,
      bestSeasonByDelta,
      bestWinrateSeason,
      mostActiveSeason,
      bestMvpSeason,
      averageSeasonWinrate,
      highestRank: total.bestRank
    }
  });
}

function buildAchievementCareerAggregate({ nick = '', league = '', avatar = '', seasons = [] } = {}) {
  const safeSeasons = Array.isArray(seasons) ? seasons.filter(Boolean) : [];
  const total = {
    games: 0,
    matches: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    winrate: null,
    top1: 0,
    top2: 0,
    top3: 0,
    mvpTotal: 0,
    bestRank: null,
    seasonsPlayed: safeSeasons.length
  };

  safeSeasons.forEach((season) => {
    total.games += Number(season.matches) || 0;
    total.matches += Number(season.matches) || 0;
    total.wins += Number(season.wins) || 0;
    total.losses += Number(season.losses) || 0;
    total.draws += Number(season.draws) || 0;
    total.top1 += Number(season.mvp1) || 0;
    total.top2 += Number(season.mvp2) || 0;
    total.top3 += Number(season.mvp3) || 0;
    total.mvpTotal += Number(season.mvpTotal) || 0;
    if (isRankBetter(season.rank, total.bestRank)) total.bestRank = season.rank;
  });
  total.winrate = total.matches ? Number(((total.wins / total.matches) * 100).toFixed(1)) : 0;

  return { nick, league, avatar, allTime: total, seasons: safeSeasons };
}

export async function getAchievementLeaderboard({ familyId = '', league = 'kids' } = {}) {
  const selectedLeague = normalizeLeagueKey(normalizeLeague(league) || 'kids') || 'kids';
  const selectedFamily = String(familyId || '').trim();
  if (!selectedFamily) return { familyId: '', league: selectedLeague, rows: [] };
  const cacheKey = `achievement-leaderboard:${selectedLeague}:${selectedFamily}`;
  const cached = readCache(cacheKey, TTL.profile);
  if (cached) return cached;

  const [avatars, seasonIds, config, currentSeason, liveStats] = await Promise.all([
    getAvatarsMap(),
    listSeasonMasters({ includeCurrent: true }),
    loadSeasonsConfig(),
    getCurrentSeason().catch(() => null),
    getCurrentLeagueLiveStats(selectedLeague).catch(() => null)
  ]);
  const seasonMetaById = new Map((config?.seasons || []).map((season) => [season.id, season]));
  const seasonMasterResults = await Promise.allSettled(seasonIds.map((seasonId) => getSeasonMaster(seasonId)));
  const players = new Map();

  const addSeasonEntry = (entry, { replace = false } = {}) => {
    if (!entry?.nickname || normalizeLeagueKey(entry.league) !== selectedLeague || !hasMeaningfulSeasonStats(entry)) return;
    const playerKey = normalizePlayerKey(entry.nickname);
    if (!playerKey) return;
    if (!players.has(playerKey)) {
      players.set(playerKey, {
        nick: entry.nickname,
        league: selectedLeague,
        avatar: avatars.get(playerKey) || '',
        seasons: new Map()
      });
    }
    const player = players.get(playerKey);
    if (replace || !player.seasons.has(entry.seasonId)) player.seasons.set(entry.seasonId, entry);
  };

  seasonMasterResults.forEach((result, index) => {
    if (result.status !== 'fulfilled') return;
    const seasonId = seasonIds[index];
    const seasonTitle = seasonMetaById.get(seasonId)?.uiLabel || resolveSeasonTitle(result.value, seasonId);
    const rows = Array.isArray(result.value?.sections?.players) ? result.value.sections.players : [];
    rows.forEach((row) => addSeasonEntry(buildSeasonEntry(row, { seasonId, seasonTitle, profileLeagueContext: selectedLeague })));
  });

  const currentSeasonId = String(currentSeason?.id || liveStats?.seasonId || '').trim();
  if (currentSeasonId) {
    const currentSeasonTitle = currentSeason?.uiLabel || liveStats?.seasonLabel || currentSeasonId;
    (liveStats?.players || []).forEach((player) => {
      const liveRow = {
        ...player,
        Matches: player.matches,
        Wins: player.wins,
        Losses: player.losses,
        Draws: player.draws,
        MVP1: player.mvp1,
        MVP2: player.mvp2,
        MVP3: player.mvp3,
        Rating_end: player.points,
        Rating_delta: player.delta,
        Place: player.place,
        Rank_final: player.rankLetter,
        league: selectedLeague
      };
      addSeasonEntry({ ...buildSeasonEntry(liveRow, {
        seasonId: currentSeasonId,
        seasonTitle: currentSeasonTitle,
        profileLeagueContext: selectedLeague
      }), isCurrent: true }, { replace: true });
    });
  }

  const profiles = [...players.values()].map((player) => buildAchievementCareerAggregate({
    ...player,
    seasons: [...player.seasons.values()]
  }));

  if (selectedFamily === 'win-streak') {
    const snapshots = await Promise.allSettled(seasonIds.map((seasonId) => getLeagueSnapshot(selectedLeague, seasonId)));
    const matches = snapshots.flatMap((result) => result.status === 'fulfilled' && Array.isArray(result.value?.matches) ? result.value.matches : []);
    profiles.forEach((profile) => {
      profile.longestStreak = calculatePlayerWinStreak(matches, profile.nick).longest;
    });
  }

  return writeCache(cacheKey, {
    familyId: selectedFamily,
    league: selectedLeague,
    rows: buildAchievementStandings(profiles, selectedFamily),
    playersChecked: profiles.length,
    generatedAt: new Date().toISOString()
  });
}

export async function getPlayerAllTimeProfile(nickOrOptions = {}) {
  const nick = typeof nickOrOptions === 'object' ? nickOrOptions.nick : nickOrOptions;
  const league = typeof nickOrOptions === 'object' ? nickOrOptions.league : undefined;
  return buildPlayerCareer(nick, { league });
}

export async function getPlayerSeasonLogs({ nick, seasonId, league } = {}) {
  if (!nick || !seasonId) return { groups: [], metrics: {} };
  const config = await loadSeasonsConfig();
  const season = getSeasonById(config, seasonId);
  const bundle = await getSeasonBundle(season);
  const nickname = normalizeHeader(nick);
  const inLeague = (entry) => !league || normalizeLeague(entry.league) === normalizeLeague(league);
  const matchLogs = bundle.matches.filter((entry) => inLeague(entry) && [...(entry.team1 || []), ...(entry.team2 || []), ...(entry.team3 || []), ...(entry.team4 || [])].some((name) => normalizeHeader(name) === nickname));
  const playerLogs = (bundle.logEntries || []).filter((entry) => inLeague(entry) && normalizeHeader(entry.nick) === nickname);
  const sortedByTime = [...playerLogs].sort((a, b) => (a.tsMs || 0) - (b.tsMs || 0));
  const firstLog = sortedByTime.find((entry) => Number.isFinite(entry.newPoints) && Number.isFinite(entry.delta));
  const firstPoints = firstLog ? firstLog.newPoints - firstLog.delta : null;
  const lastPoints = [...sortedByTime].reverse().find((entry) => Number.isFinite(entry.newPoints))?.newPoints;
  const archivedPlayer = bundle.archivedPlayers?.find((entry) => inLeague(entry) && normalizeHeader(entry.nick) === nickname);
  const seasonGain = archivedPlayer?.ratingDelta ?? (Number.isFinite(firstPoints) && Number.isFinite(lastPoints) ? lastPoints - firstPoints : 0);
  const maxPoints = sortedByTime.reduce((max, entry) => (Number.isFinite(entry.newPoints) && entry.newPoints > max ? entry.newPoints : max), Number.NEGATIVE_INFINITY);
  const playedDays = new Set(sortedByTime.map((entry) => entry.date).filter(Boolean));
  const avgPerDay = playedDays.size ? seasonGain / playedDays.size : 0;

  const logsByDate = new Map();
  sortedByTime.forEach((entry) => {
    const day = entry.date || 'unknown';
    if (!logsByDate.has(day)) logsByDate.set(day, []);
    logsByDate.get(day).push(entry);
  });

  const groupedMatches = new Map();
  matchLogs.forEach((entry) => {
    const day = entry.date || 'unknown';
    if (!groupedMatches.has(day)) groupedMatches.set(day, []);
    groupedMatches.get(day).push(entry);
  });

  const allDates = [...new Set([...logsByDate.keys(), ...groupedMatches.keys()])]
    .sort((a, b) => String(b).localeCompare(String(a)));

  const groups = allDates.map((date) => {
    const dayLogs = logsByDate.get(date) || [];
    const dayMatches = groupedMatches.get(date) || [];
    const closingPoints = [...dayLogs].reverse().find((entry) => Number.isFinite(entry.newPoints))?.newPoints ?? null;
    const dayDelta = dayLogs.reduce((sum, entry) => sum + (Number.isFinite(entry.delta) ? entry.delta : 0), 0);
    const matches = dayMatches.map((entry, index) => {
      const teams = [entry.team1, entry.team2, entry.team3, entry.team4].filter((team) => Array.isArray(team) && team.length);
      const winner = normalizeWinnerToken(entry.winner);
      const winnerIndex = winner.startsWith('team') ? Number(winner.replace('team', '')) - 1 : null;
      const winnerTeam = Number.isInteger(winnerIndex) && teams[winnerIndex] ? teams[winnerIndex].join(', ') : null;
      return {
        id: `${date}-${index}`,
        timestamp: entry.timestamp,
        rounds: safeRoundCount(entry.roundsCount ?? entry.rounds ?? entry.rawSeries),
        rawSeries: entry.rawSeries || '',
        winner,
        winnerLabel: winner === 'tie' ? 'Нічия' : (winnerTeam || `Переміг ${winner.toUpperCase()}`),
        teams,
        mvp1: entry.mvp1 || '',
        mvp2: entry.mvp2 || '',
        mvp3: entry.mvp3 || ''
      };
    });

    return {
      date,
      pointsVerified: !season.isStatic,
      delta: dayDelta,
      closingPoints,
      entries: matches,
      logEntriesCount: dayLogs.length
    };
  });

  return {
    seasonId,
    nick,
    groups,
    metrics: {
      seasonGain,
      maxPoints: Number.isFinite(maxPoints) ? maxPoints : null,
      avgPerDay: Number(avgPerDay.toFixed(2)),
      playedDaysCount: playedDays.size,
      matchesCount: matchLogs.length,
      logsCount: sortedByTime.length
    }
  };
}

export async function getPlayerCareerWinStreak({ nick, league = 'kids' } = {}) {
  if (!nick) return { longest: 0, current: 0, gamesCount: 0, startDate: '', endDate: '', seasonsWithHistory: 0, seasonsChecked: 0 };
  const selectedLeague = normalizeLeague(league) || 'kids';
  const seasons = (await getSeasonsList())
    .filter((season) => season?.id)
    .sort((a, b) => String(a.dateFrom || '').localeCompare(String(b.dateFrom || '')));
  const results = await Promise.allSettled(seasons.map((season) => getLeagueSnapshot(selectedLeague, season.id)));
  const matches = [];
  let seasonsWithHistory = 0;

  results.forEach((result, seasonIndex) => {
    if (result.status !== 'fulfilled' || !Array.isArray(result.value?.matches) || !result.value.matches.length) return;
    seasonsWithHistory += 1;
    result.value.matches.forEach((match, matchIndex) => {
      matches.push({ ...match, streakOrder: `${String(seasonIndex).padStart(3, '0')}:${String(matchIndex).padStart(6, '0')}` });
    });
  });

  const streak = calculatePlayerWinStreak(matches, nick);
  return { ...streak, seasonsWithHistory, seasonsChecked: seasons.length };
}

export async function getTopPlayers(seasonId, league = 'kids', limit = 3) { const snapshot = await getLeagueSnapshot(league, seasonId); return snapshot.table.slice(0, Math.max(1, limit)); }
export async function getHomeSnapshot() { return getHomeOverview(); }
export async function getSeasonOverview(seasonIdOrOptions = {}) {
  const seasonId = typeof seasonIdOrOptions === 'object' ? seasonIdOrOptions.seasonId : seasonIdOrOptions;
  const [kids, adults] = await Promise.all([getSeasonDashboard(seasonId, 'kids'), getSeasonDashboard(seasonId, 'sundaygames')]);
  return {
    seasonId: kids.seasonId,
    seasonTitle: kids.seasonTitle,
    top3: { kids: kids.top3, sundaygames: adults.top3 },
    top10: { kids: kids.tablePlayers.slice(0, 10), sundaygames: adults.tablePlayers.slice(0, 10) },
    stats: { games: kids.totals.games + adults.totals.games, players: kids.totals.players + adults.totals.players, mvp: kids.leaders.mostTop1?.nick || adults.leaders.mostTop1?.nick || null, pointsDelta: 0 },
    leagues: { kids: kids.totals, sundaygames: adults.totals }
  };
}

export async function getPlayerProfile(nickOrOptions = {}, leagueArg = 'kids') {
  const nick = typeof nickOrOptions === 'object' ? nickOrOptions.nick : nickOrOptions;
  const requestedLeague = normalizeLeague(typeof nickOrOptions === 'object' ? (nickOrOptions.league || leagueArg) : leagueArg) || 'kids';
  const profile = await getPlayerAllTimeProfile({ nick, league: requestedLeague });
  if (!profile) return null;
  const league = requestedLeague;
  const currentSeason = await getCurrentSeason();
  const snap = await getLeagueSnapshot(league, currentSeason.id);
  const current = snap.table.find((p) => normalizeHeader(p.nick) === normalizeHeader(nick));
  return {
    nick,
    avatarUrl: profile.avatar,
    league,
    allTime: { games: profile.allTime.games, wins: profile.allTime.wins, losses: profile.allTime.losses, draws: profile.allTime.draws, winRate: profile.allTime.winrate, mvp: profile.allTime.top1, top2: profile.allTime.top2, top3: profile.allTime.top3 },
    seasons: profile.seasons.map((s) => ({ seasonId: s.seasonId, seasonTitle: s.seasonTitle, games: s.games, wins: s.wins, losses: s.losses, draws: s.draws, mvp: s.top1, top2: s.top2, top3: s.top3, winRate: s.winrate })),
    current: current ? { rank: current.rankLetter, points: current.points, place: current.place, league } : null,
    insights: { topTeammates: [], topOpponents: [], teammateWinrate: null, versusWinrate: null },
    badges: profile.achievements?.unlocked || []
  };
}

export async function getGameDay(dateOrOptions = {}, leagueArg = 'kids') {
  const dateYMD = typeof dateOrOptions === 'object' ? (dateOrOptions.date || dateOrOptions.dateYMD) : dateOrOptions;
  const league = normalizeLeague(typeof dateOrOptions === 'object' ? (dateOrOptions.league || dateOrOptions.leagueId) : leagueArg) || 'kids';
  const cacheKey = `gameday-full:${STATIC_SEASON_CACHE_VERSION}:${dateYMD || 'latest'}:${league}`;
  const cached = readCache(cacheKey, TTL.gameday) || readStorageCache(cacheKey, TTL.gameday);
  if (cached) return cached;

  return withInFlight(`load:${cacheKey}`, async () => {
    const refreshed = readCache(cacheKey, TTL.gameday) || readStorageCache(cacheKey, TTL.gameday);
    if (refreshed) return refreshed;
  const [games, leagueSheet, logs, avatars] = await Promise.all([
    loadCritical('games', () => readSheet('games', { limitRows: 8000, limitCols: 40 })),
    loadSoftCritical(`${league}-sheet`, () => readSheet(league, { limitRows: 4000, limitCols: 40 }), null),
    loadOptional('logs', () => readSheet('logs', { limitRows: MAX_SAFE_LOG_ROWS, limitCols: 30 }), { header: [], rows: [] }),
    loadOptional('avatars', () => getAvatarsMap(), new Map())
  ]);
  const gamesSheet = games || { header: [], rows: [] };
  const logsSheet = logs || { header: [], rows: [] };
  const avatarsMap = avatars || new Map();

  const allLeagueMatches = parseMatchesCached(gamesSheet)
    .filter((m) => m.league === league)
    .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
  const availableDates = [...new Set(allLeagueMatches.map((m) => m.date).filter(Boolean))].sort().reverse();
  const selectedDate = (dateYMD && availableDates.includes(dateYMD)) ? dateYMD : (availableDates[0] || '');
  const allLogs = deriveLogDeltas(parseLogsCached(logsSheet));
  const dayMatches = allLeagueMatches.filter((m) => m.date === selectedDate);
  const dayLogs = allLogs.filter((entry) => entry.league === league && entry.date === selectedDate);

  const leagueSheetMissing = !Array.isArray(leagueSheet?.rows) || !leagueSheet.rows.length;
  if (leagueSheetMissing) {
    debugWarn(`[dataHub] gameday soft fallback: ${league}-sheet unavailable, rendering from games/logs only`);
  }
  let tableNow = parseScoreboardRows(leagueSheet || { header: [], rows: [] }, league);
  const daySeason = getSeasonByDate(await loadSeasonsConfig(), selectedDate);
  if (daySeason?.isStatic) {
    const archive = await readStaticSeason(daySeason.id);
    const archivedLeague = archive?.leagues?.[league];
    if (archivedLeague?.table) {
      const lastSeasonDay = (archivedLeague.matches || []).map(game => game.date).filter(Boolean).sort().at(-1);
      const closingByNick = new Map();
      allLogs.filter(entry => entry.league === league && inDateRange(entry.date, daySeason.dateStart, selectedDate))
        .sort((a, b) => (a.tsMs || 0) - (b.tsMs || 0))
        .forEach(entry => { if (Number.isFinite(entry.newPoints)) closingByNick.set(normalizeHeader(entry.nick), entry.newPoints); });
      tableNow = archivedLeague.table.map(player => ({ ...player,
        points: selectedDate === lastSeasonDay ? player.points : (closingByNick.get(normalizeHeader(player.nick)) ?? player.ratingStart)
      }));
    }
  }
  const nowByNick = new Map(tableNow.map((row) => [normalizeHeader(row.nick), row]));
  const dayParticipants = new Set(dayMatches.flatMap((m) => [...(m.team1 || []), ...(m.team2 || []), ...(m.team3 || []), ...(m.team4 || [])].map(normalizeHeader)));
  const deltaByNick = new Map();
  dayLogs.forEach((entry) => {
    const key = normalizeHeader(entry.nick);
    const delta = entry.delta === null || entry.delta === undefined ? NaN : Number(entry.delta);
    if (Number.isFinite(delta)) {
      deltaByNick.set(key, (deltaByNick.get(key) || 0) + delta);
    }
  });
  const latestPointsBeforeDay = new Map();
  allLogs.forEach((entry) => {
    const key = normalizeHeader(entry.nick);
    if (!key || entry.league !== league || !Number.isFinite(entry.newPoints) || !entry.date || entry.date >= selectedDate) return;
    const current = latestPointsBeforeDay.get(key);
    if (!current || String(entry.timestamp || '').localeCompare(String(current.timestamp || '')) > 0) {
      latestPointsBeforeDay.set(key, entry);
    }
  });

  const allAfter = tableNow.map((row) => ({ nick: row.nick, key: normalizeHeader(row.nick), points: Number(row.points) || 0 }));
  const resolveDayDelta = (key, pointsAfter) => {
    if (deltaByNick.has(key)) return deltaByNick.get(key) || 0;
    const previous = latestPointsBeforeDay.get(key);
    if (!previous || !Number.isFinite(pointsAfter) || !Number.isFinite(previous.newPoints)) return 0;
    return pointsAfter - previous.newPoints;
  };
  const allBefore = allAfter.map((row) => ({ ...row, points: row.points - resolveDayDelta(row.key, row.points) }));
  const sortPlayers = (list = []) => [...list].sort((a, b) => b.points - a.points || a.nick.localeCompare(b.nick, 'uk'));
  const afterPlace = new Map(sortPlayers(allAfter).map((row, index) => [row.key, index + 1]));
  const beforePlace = new Map(sortPlayers(allBefore).map((row, index) => [row.key, index + 1]));
  const runningPointsByNick = new Map(allBefore.map((row) => [row.key, row.points]));
  const buildFallbackMatchChanges = (teams = {}, winner = '', match = {}) => {
    const mvpByNick = new Map([
      [normalizeHeader(match.mvp1), MVP_BONUS_POINTS.mvp1],
      [normalizeHeader(match.mvp2), MVP_BONUS_POINTS.mvp2],
      [normalizeHeader(match.mvp3), MVP_BONUS_POINTS.mvp3]
    ].filter(([key]) => key));
    const changes = [];
    Object.entries(teams).forEach(([teamKey, members]) => {
      (Array.isArray(members) ? members : []).forEach((nick) => {
        const key = normalizeHeader(nick);
        const before = runningPointsByNick.get(key);
        const hasBefore = Number.isFinite(before);
        let delta = winner === teamKey ? GAME_WIN_POINTS : 0;
        delta += mvpByNick.get(key) || 0;
        delta += hasBefore ? rankPenaltyForPoints(before) : 0;
        const newPoints = hasBefore ? before + delta : null;
        changes.push({ nick, teamKey, delta, newPoints, source: 'computed' });
      });
    });
    return changes;
  };
  const mergeMatchChanges = (exactChanges = [], fallbackChanges = [], winner = '') => {
    const exactByNick = new Map((Array.isArray(exactChanges) ? exactChanges : [])
      .filter((entry) => normalizeHeader(entry.nick))
      .map((entry) => [normalizeHeader(entry.nick), entry]));
    const staleWinnerLogs = exactByNick.size === fallbackChanges.length && fallbackChanges.length > 0
      && fallbackChanges.every((entry) => {
        const exactDelta = Number(exactByNick.get(normalizeHeader(entry.nick))?.delta);
        if (!Number.isFinite(exactDelta)) return false;
        const expectedDifference = entry.teamKey === winner ? GAME_WIN_POINTS : -GAME_WIN_POINTS;
        return Number(entry.delta) - exactDelta === expectedDifference;
      });
    if (staleWinnerLogs) return fallbackChanges;
    return (Array.isArray(fallbackChanges) ? fallbackChanges : []).map((entry) => {
      const key = normalizeHeader(entry.nick);
      const exact = exactByNick.get(key);
      if (!exact) return entry;
      const exactDelta = exact.delta === null || exact.delta === undefined ? NaN : Number(exact.delta);
      const exactNewPoints = exact.newPoints === null || exact.newPoints === undefined ? NaN : Number(exact.newPoints);
      const pointsBefore = runningPointsByNick.get(key);
      const resolvedDelta = Number.isFinite(exactDelta)
        ? exactDelta
        : (Number.isFinite(exactNewPoints) && Number.isFinite(pointsBefore)
          ? exactNewPoints - pointsBefore
          : entry.delta);
      return {
        nick: exact.nick || entry.nick,
        delta: resolvedDelta,
        newPoints: Number.isFinite(exactNewPoints) ? exactNewPoints : entry.newPoints,
        source: 'logs'
      };
    });
  };
  const applyRunningPoints = (changes = []) => {
    (Array.isArray(changes) ? changes : []).forEach((entry) => {
      const key = normalizeHeader(entry.nick);
      if (!key) return;
      const next = Number.isFinite(Number(entry.newPoints))
        ? Number(entry.newPoints)
        : (Number.isFinite(runningPointsByNick.get(key)) && Number.isFinite(Number(entry.delta))
          ? runningPointsByNick.get(key) + Number(entry.delta)
          : null);
      if (Number.isFinite(next)) runningPointsByNick.set(key, next);
    });
  };

  const dailyStats = new Map();
  const touch = (nick) => {
    const key = normalizeHeader(nick);
    if (!dailyStats.has(key)) {
      const now = nowByNick.get(key);
      const pointsAfter = Number(now?.points) || 0;
      const delta = resolveDayDelta(key, pointsAfter);
      const pointsBefore = pointsAfter - delta;
      dailyStats.set(key, {
        nick,
        avatarUrl: avatarsMap.get(key) || '',
        pointsBefore,
        pointsAfter,
        delta: 0,
        rankBefore: rankFromPoints(pointsBefore),
        rankAfter: rankFromPoints(pointsAfter),
        placeBefore: beforePlace.get(key) || null,
        placeAfter: afterPlace.get(key) || null,
        matches: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        mvp1: 0,
        mvp2: 0,
        mvp3: 0
      });
    }
    return dailyStats.get(key);
  };

  const mappedMatches = dayMatches.map((m, index) => {
    const teams = { team1: m.team1 || [], team2: m.team2 || [], team3: m.team3 || [], team4: m.team4 || [] };
    const winner = normalizeWinnerToken(m.winner);
    const participantKeys = new Set(Object.values(teams).flat().map(normalizeHeader));
    const tsMs = Date.parse(m.timestamp || '');
    const localChanges = m.revision > 1 ? [] : dayLogs.filter((entry) => {
      const nickKey = normalizeHeader(entry.nick);
      if (!participantKeys.has(nickKey)) return false;
      if (!Number.isFinite(tsMs) || !Number.isFinite(entry.tsMs)) return true;
      return Math.abs(entry.tsMs - tsMs) <= 90_000;
    });
    const exactChanges = localChanges.map((entry) => ({
      nick: entry.nick,
      delta: entry.delta === null || entry.delta === undefined ? null : Number(entry.delta),
      newPoints: Number.isFinite(Number(entry.newPoints)) ? Number(entry.newPoints) : null,
      source: 'logs'
    }));
    const fallbackChanges = buildFallbackMatchChanges(teams, winner, m);
    const pointsChanges = mergeMatchChanges(exactChanges, fallbackChanges, winner);
    applyRunningPoints(pointsChanges);
    const changeByNick = new Map(pointsChanges.map((entry) => [normalizeHeader(entry.nick), entry]));

    Object.entries(teams).forEach(([teamKey, members]) => {
      members.forEach((nick) => {
        const row = touch(nick);
        const playerChange = changeByNick.get(normalizeHeader(nick));
        const playerDelta = Number(playerChange?.delta);
        if (Number.isFinite(playerDelta)) row.delta += playerDelta;
        row.matches += 1;
        if (winner === 'tie') row.draws += 1;
        else if (winner === teamKey) row.wins += 1;
        else row.losses += 1;
      });
    });

    if (m.mvp1) touch(m.mvp1).mvp1 += 1;
    if (m.mvp2) touch(m.mvp2).mvp2 += 1;
    if (m.mvp3) touch(m.mvp3).mvp3 += 1;

    return {
      index: index + 1,
      timestamp: m.timestamp,
      date: m.date,
      winner,
      teams: { sideA: m.team1 || [], sideB: m.team2 || [], sideC: m.team3 || [], sideD: m.team4 || [] },
      mvp1: m.mvp1 || '',
      mvp2: m.mvp2 || '',
      mvp3: m.mvp3 || '',
      series: m.rawSeries || '',
      seriesSummary: formatSeriesSummaryCompact(parseSeriesWins(m.rawSeries || ''), teams),
      link: m.link || '',
      pointsChanges
    };
  });

  const players = [...dailyStats.values()]
    .filter((row) => row.matches > 0 || dayParticipants.has(normalizeHeader(row.nick)))
    .sort((a, b) => (a.placeAfter || 9999) - (b.placeAfter || 9999) || (b.delta || 0) - (a.delta || 0));
  const pointsPlayed = players.reduce((sum, p) => sum + Math.max(0, Number(p.delta) || 0), 0);
  const topGain = [...players].sort((a, b) => (b.delta || 0) - (a.delta || 0))[0] || null;
  const nicknameByKey = new Map(players.map((player) => [normalizeHeader(player.nick), player.nick]));
  const daySummary = getGameDaySummaryFromMatches(dayMatches, nicknameByKey);
  const winrateLeader = [...players]
    .filter((p) => p.matches > 0)
    .sort((a, b) => ((b.wins / b.matches) - (a.wins / a.matches)) || b.matches - a.matches)[0] || null;

  return writeCache(cacheKey, {
    date: selectedDate,
    league,
    availableDates,
    hasLeagueSnapshot: !leagueSheetMissing,
    gamesCount: dayMatches.length,
    battlesCount: dayMatches.length,
    roundsCount: dayMatches.reduce((sum, m) => sum + safeRoundCount(m.roundsCount ?? m.rounds ?? m.rawSeries), 0),
    activePlayers: players,
    matches: mappedMatches,
    summary: {
      matches: dayMatches.length,
      participants: players.length,
      totalPointsPlayed: pointsPlayed,
      bestDelta: topGain ? { nick: topGain.nick, delta: topGain.delta } : null,
      bestGain: topGain ? { nick: topGain.nick, delta: topGain.delta } : null,
      mvpDay: daySummary?.mvp ? { nick: daySummary.mvp, score: daySummary.mvpScore } : null,
      bestWinRate: winrateLeader ? { nick: winrateLeader.nick, winRate: Math.round((winrateLeader.wins / winrateLeader.matches) * 100), matches: winrateLeader.matches } : null
    }
  });
  });
}

export async function getSeasons() { return loadSeasonsConfig(); }
export async function ping() { return gasCall('ping', {}, 8_000, 5_000); }

export { safeErrorMessage };
