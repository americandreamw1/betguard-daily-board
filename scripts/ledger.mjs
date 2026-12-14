#!/usr/bin/env node
// BetGuard suggestion ledger + results grader (zero dependencies, Node 18+).
//
// Logs every suggestion on a published research board (ranked props = individual picks,
// slips = parlays) into ledger/YYYY-MM-DD.json, grades them from ESPN's public final box
// scores, and computes P/L, win rate and ROI. Rebuilds ledger/ledger.json and ledger/summary.json.
//
//   node scripts/ledger.mjs log <boards/YYYY-MM-DD.json | YYYY-MM-DD> [--backfill] [--force] [--source=chat] [--rules=<id>] [--commit] [--push]
//     --hr80-rules=<id>: rules id for the board's optional hr80 (80% Board) section (else board.hr80.rulesVersion, else hr80-2026-12-14).
//     --rules=<id>: pick rule-set version (else board.rulesVersion, else the previous log of that date, else "v1").
//     --source=chat: a board that was delivered in chat but never published to boards/ (always backfilled: true).
//     Log it exactly as delivered (schemaVersion 1 JSON transcribed verbatim); never reconstruct picks.
//   node scripts/ledger.mjs grade <YYYY-MM-DD | yesterday | today | pending | all> [--pick-stake 10] [--parlay-stake 10] [--no-commit] [--no-push]
//   node scripts/ledger.mjs summary [--pick-stake N] [--parlay-stake N]     # rebuild ledger.json/summary.json, print the latest results line
//   node scripts/ledger.mjs line [YYYY-MM-DD]                               # print the results line for a graded date
//
// Rules are documented in ledger/README.md. Never put sample or demo data in ledger/.
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCHEMA_VERSION = 1;
const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_DIR = resolve(process.env.BOARD_REPO_DIR || resolve(HERE, '..'));
const LEDGER_DIR = () => resolve(REPO_DIR, 'ledger');

export const DEFAULT_CONFIG = { pickStake: 10, parlayStake: 10, defaultPickOdds: -119, defaultGoblinPickOdds: -250, defaultParlayLegOdds: -110 };

// ---------- odds + payout math ----------
export const americanToDecimal = (a) => (a > 0 ? 1 + a / 100 : 1 + 100 / Math.abs(a));
const round2 = (x) => Math.round(x * 100) / 100;
const round4 = (x) => Math.round(x * 10000) / 10000;

/** PrizePicks standard payout multipliers (return incl. stake). Power: all must hit. Flex: hits -> multiplier. */
export const POWER_TABLE = { 2: 3, 3: 5, 4: 10, 5: 20, 6: 37.5 };
export const FLEX_TABLE = {
  3: { 3: 2.25, 2: 1.25 },
  4: { 4: 5, 3: 1.5 },
  5: { 5: 10, 4: 2, 3: 0.4 },
  6: { 6: 25, 5: 2, 4: 0.4 },
};
/** Original slip shapes the task spec defines payouts for. Anything else is graded as a standard -110 parlay. */
const SPEC_SHAPES = new Set(['Power2', 'Power3', 'Flex3', 'Flex5', 'Flex6']);

export function payoutBasis(type, legCount, statedMultiplier) {
  if (statedMultiplier && typeof statedMultiplier === 'object') {
    const table = Object.fromEntries(Object.entries(statedMultiplier).map(([k, v]) => [+k, +v]).filter(([k, v]) => k >= 0 && k <= legCount && v >= 0));
    return { kind: 'statedTable', type, legCount, table, oddsAssumed: false,
      description: legCount + '-pick ' + type + ' as stated on the board: ' + Object.entries(table).sort((a, b) => b[0] - a[0]).map(([h, m]) => h + '/' + legCount + ' ' + m + 'x').join(', ') };
  }
  if (statedMultiplier) {
    return { kind: 'stated', type, legCount, multiplier: statedMultiplier, oddsAssumed: false,
      description: legCount + '-pick ' + type + ' ' + statedMultiplier + 'x as stated on the board (all-or-nothing)' };
  }
  if (SPEC_SHAPES.has(type + legCount)) {
    return { kind: 'prizepicks', type, legCount, oddsAssumed: true,
      description: type === 'Power' ? 'PrizePicks ' + legCount + '-pick Power ' + POWER_TABLE[legCount] + 'x'
        : 'PrizePicks ' + legCount + '-pick Flex ' + Object.entries(FLEX_TABLE[legCount]).sort((a, b) => b[0] - a[0]).map(([h, m]) => h + '/' + legCount + ' ' + m + 'x').join(', ') };
  }
  return { kind: 'standard', type, legCount, oddsAssumed: true, legOdds: DEFAULT_CONFIG.defaultParlayLegOdds,
    description: 'Standard ' + legCount + '-leg parlay at ' + DEFAULT_CONFIG.defaultParlayLegOdds + ' per leg (slip type/size has no PrizePicks table in the spec)' };
}

/**
 * Grade a parlay from its leg results.
 * Pushed/void legs are dropped. PrizePicks slips fall back to the lower-leg table of the same type
 * (Flex reduced to 2 legs pays as a 2-pick Power 3x; reduced to 1 leg = refund). Standard parlays drop the leg's price.
 * Returns { result, multiplier, unitProfit, legsActive, legsHit, note }.
 */
export function gradeParlay(basis, legResults) {
  if (legResults.some((r) => r === 'pending')) return { result: 'pending', multiplier: null, unitProfit: null, legsActive: null, legsHit: null, note: 'waiting on unfinished games' };
  const active = legResults.filter((r) => r === 'win' || r === 'loss');
  const n = active.length; const hits = active.filter((r) => r === 'win').length;
  const dropped = legResults.length - n;
  const dropNote = dropped ? dropped + ' leg(s) pushed/void and dropped' : '';
  if (n === 0) return { result: 'void', multiplier: 1, unitProfit: 0, legsActive: 0, legsHit: 0, note: 'every leg pushed or void: stake refunded' };
  let mult; let table;
  if (basis.kind === 'stated' && dropped === 0) {
    mult = hits === n ? basis.multiplier : 0; table = 'stated ' + basis.multiplier + 'x';
  } else if (basis.kind === 'statedTable' && dropped === 0) {
    mult = basis.table[hits] || 0; table = 'stated table';
  } else if (basis.kind === 'standard') {
    mult = hits === n ? Math.pow(americanToDecimal(basis.legOdds ?? DEFAULT_CONFIG.defaultParlayLegOdds), n) : 0;
    table = n + '-leg parlay';
  } else if (n === 1) {
    return { result: 'push', multiplier: 1, unitProfit: 0, legsActive: 1, legsHit: hits, note: [dropNote, 'reduced to 1 pick: PrizePicks refunds the entry'].filter(Boolean).join('; ') };
  } else if (basis.type === 'Power' || n === 2) {
    mult = hits === n ? POWER_TABLE[n] : 0; table = n + '-pick Power';
  } else {
    mult = (FLEX_TABLE[n] && FLEX_TABLE[n][hits]) || 0; table = n + '-pick Flex';
  }
  mult = round4(mult);
  let result;
  if (hits === n) result = mult > 1 ? 'win' : mult === 1 ? 'push' : 'loss';
  else result = mult > 0 ? 'partial' : 'loss';
  const note = [dropNote, dropped ? 'graded on the ' + table + ' table' : '', result === 'partial' ? 'Flex partial payout ' + hits + '/' + n + ' = ' + mult + 'x' : ''].filter(Boolean).join('; ');
  return { result, multiplier: mult, unitProfit: round4(mult - 1), legsActive: n, legsHit: hits, note: note || null };
}

/** Profit per $1 staked for a single pick. */
export function pickUnitProfit(result, odds) {
  if (result === 'win') return round4(americanToDecimal(odds) - 1);
  if (result === 'loss') return -1;
  if (result === 'push' || result === 'void') return 0;
  return null;
}

export function gradeValue(actual, line, side) {
  if (actual === line) return 'push';
  const over = actual > line;
  return (side === 'More' ? over : !over) ? 'win' : 'loss';
}

// ---------- stats ----------
export const MARKETS = {
  PTS: 'Points', REB: 'Rebounds', AST: 'Assists', PRA: 'Pts+Rebs+Asts', PR: 'Pts+Rebs', PA: 'Pts+Asts', RA: 'Rebs+Asts',
  '3PM': '3-PT Made', STL: 'Steals', BLK: 'Blocked Shots', BS: 'Blks+Stls', TO: 'Turnovers', FS: 'Fantasy Score',
};
const STAT_ALIASES = {
  POINTS: 'PTS', PT: 'PTS', REBOUNDS: 'REB', REBS: 'REB', ASSISTS: 'AST', ASTS: 'AST',
  'P+R+A': 'PRA', 'PTS+REB+AST': 'PRA', 'PTS+REBS+ASTS': 'PRA', 'P+R': 'PR', 'PTS+REB': 'PR', 'PTS+REBS': 'PR',
  'P+A': 'PA', 'PTS+AST': 'PA', 'PTS+ASTS': 'PA', 'R+A': 'RA', 'REB+AST': 'RA', 'REBS+ASTS': 'RA',
  '3PT': '3PM', '3PTM': '3PM', FG3M: '3PM', '3-PT MADE': '3PM', THREES: '3PM', STEALS: 'STL', BLOCKS: 'BLK', BLKS: 'BLK',
  'BLOCKED SHOTS': 'BLK', 'B+S': 'BS', 'BLK+STL': 'BS', 'BLKS+STLS': 'BS', TURNOVERS: 'TO', TOV: 'TO', 'FANTASY SCORE': 'FS', FANTASY: 'FS',
};
export function normalizeStat(s) {
  const k = String(s || '').trim().toUpperCase();
  if (MARKETS[k]) return k;
  return STAT_ALIASES[k] || STAT_ALIASES[k.replace(/\s+/g, '')] || null;
}
/** Stat value from a box-score row { pts, reb, ast, stl, blk, to, fg3m }. */
export function statValue(stat, r) {
  switch (stat) {
    case 'PTS': return r.pts; case 'REB': return r.reb; case 'AST': return r.ast;
    case 'PRA': return r.pts + r.reb + r.ast; case 'PR': return r.pts + r.reb; case 'PA': return r.pts + r.ast; case 'RA': return r.reb + r.ast;
    case '3PM': return r.fg3m; case 'STL': return r.stl; case 'BLK': return r.blk; case 'BS': return r.blk + r.stl; case 'TO': return r.to;
    case 'FS': return round2(r.pts + 1.2 * r.reb + 1.5 * r.ast + 3 * r.blk + 3 * r.stl - r.to);
    default: return null;
  }
}

// ---------- names + teams ----------
export const normName = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[.'’\-]/g, ' ').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, ' ').replace(/\s+/g, ' ').trim();
const TEAM_CANON = { SA: 'SAS', NO: 'NOP', NOR: 'NOP', GS: 'GSW', NY: 'NYK', UTAH: 'UTA', UTH: 'UTA', WSH: 'WAS', PHO: 'PHX', BRK: 'BKN', BRO: 'BKN', CHO: 'CHA' };
export const canonTeam = (t) => { const u = String(t || '').toUpperCase().trim(); return TEAM_CANON[u] || u; };

// ---------- stated odds ----------
/** Price for the picked side when the board's reasons state one; null otherwise. */
export function extractStatedOdds(reasons, side) {
  const text = (Array.isArray(reasons) ? reasons.join(' | ') : String(reasons || '')).replace(/[−–]/g, '-');
  const ok = (v) => Number.isFinite(v) && Math.abs(v) >= 100 && Math.abs(v) <= 2000;
  const word = side === 'More' ? 'over' : 'under';
  const sideRe = new RegExp('\\b' + word + '\\b[^0-9+\\-|%]{0,18}?~?([+-]\\d{3,4})\\b', 'i');
  let m = text.match(sideRe);
  if (m && ok(+m[1])) return { odds: +m[1], note: 'stated on board: "' + m[0].trim() + '"' };
  m = text.match(/([+-]\d{3,4})\s*\/\s*([+-]\d{3,4})/);
  if (m) { const v = side === 'More' ? +m[1] : +m[2]; if (ok(v)) return { odds: v, note: 'stated on board as over/under "' + m[0] + '"' }; }
  m = text.match(/\bat\s+~?([+-]\d{3,4})\b/i);
  if (m && ok(+m[1])) return { odds: +m[1], note: 'stated on board: "' + m[0].trim() + '"' };
  return null;
}

// ---------- config + files ----------
export function loadConfig(overrides = {}) {
  const f = resolve(LEDGER_DIR(), 'config.json');
  const fileCfg = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {};
  const cfg = { ...DEFAULT_CONFIG, ...fileCfg };
  for (const [k, v] of Object.entries(overrides)) if (v !== undefined && v !== null && !Number.isNaN(v)) cfg[k] = v;
  return cfg;
}
const dayFile = (date) => resolve(LEDGER_DIR(), date + '.json');
const readJSON = (f) => JSON.parse(readFileSync(f, 'utf8'));
const writeJSON = (f, o) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, JSON.stringify(o, null, 2) + '\n'); };
export const listDays = () => existsSync(LEDGER_DIR()) ? readdirSync(LEDGER_DIR()).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map((f) => f.slice(0, 10)).sort() : [];

// ---------- logging ----------
export const DEFAULT_RULES = 'v1';
export const cleanRules = (r) => (typeof r === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(r) ? r : null);
export const TRACKS = { main: { defaultRules: 'v1', label: 'Main board' }, hr80: { defaultRules: 'hr80-2026-12-14', label: '80% Board' } };
export const decimalToAmerican = (d) => (d >= 2 ? Math.round((d - 1) * 100) : Math.round(-100 / (d - 1)));

/** Price for one pick: explicit odds/payout on the entry, else a price quoted in its reasons, else a configurable assumption. */
export function pickPrice(p, cfg = DEFAULT_CONFIG) {
  if (typeof p.odds === 'number' && Math.abs(p.odds) >= 100) return { odds: p.odds, oddsAssumed: false, oddsNote: 'odds stated on the board entry' };
  if (typeof p.payout === 'number' && p.payout > 1) return { odds: decimalToAmerican(p.payout), oddsAssumed: false, oddsNote: 'payout ' + p.payout + 'x stated on the board entry' };
  const stated = extractStatedOdds(p.reasons, p.side);
  if (stated) return { odds: stated.odds, oddsAssumed: false, oddsNote: stated.note };
  if (p.oddsType === 'goblin') {
    const o = cfg.defaultGoblinPickOdds ?? DEFAULT_CONFIG.defaultGoblinPickOdds;
    return { odds: o, oddsAssumed: true, oddsNote: 'Goblin with no price on the board: assumed ' + o + ' (config defaultGoblinPickOdds)' };
  }
  return { odds: cfg.defaultPickOdds, oddsAssumed: true, oddsNote: 'no price on the board: assumed ' + cfg.defaultPickOdds + ' (PrizePicks-style single pick)' };
}

/** Leg win probability at which a slip breaks even (independent legs, same p), from its payout table. */
export function legBreakEven(basis) {
  const n = basis.legCount;
  let table;
  if (basis.kind === 'stated') table = { [n]: basis.multiplier };
  else if (basis.kind === 'statedTable') table = basis.table;
  else if (basis.kind === 'standard') table = { [n]: Math.pow(americanToDecimal(basis.legOdds ?? -110), n) };
  else if (basis.type === 'Power') table = { [n]: POWER_TABLE[n] };
  else table = FLEX_TABLE[n] || { [n]: POWER_TABLE[n] };
  const C = (a, b) => { let r = 1; for (let i = 1; i <= b; i++) r = (r * (a - b + i)) / i; return r; };
  const ev = (p) => Object.entries(table).reduce((s, [k, m]) => s + C(n, +k) * Math.pow(p, +k) * Math.pow(1 - p, n - +k) * m, 0);
  let lo = 0; let hi = 1;
  if (ev(1) < 1) return null;
  for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (ev(mid) >= 1) hi = mid; else lo = mid; }
  return round4(hi);
}

export function buildDayFromBoard(board, { backfilled = false, boardPath, source = 'feed', rulesVersion, hr80RulesVersion, now = new Date().toISOString(), cfg = DEFAULT_CONFIG } = {}) {
  const date = board.date;
  const mainRules = cleanRules(rulesVersion) || cleanRules(board.rulesVersion) || TRACKS.main.defaultRules;
  const gameFor = (team) => {
    const t = canonTeam(team);
    const g = (board.slate || []).find((s) => canonTeam(s.away) === t || canonTeam(s.home) === t);
    return g ? g.away + ' @ ' + g.home : null;
  };
  const section = (track, ranked, slips, rules, pickPrefix, slipPrefix) => {
    const byKey = new Map();
    const picks = (ranked || []).slice().sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0)).map((p, i) => {
      const stat = normalizeStat(p.stat);
      const rank = p.rank ?? i + 1;
      const id = date + '-' + pickPrefix + String(rank).padStart(2, '0');
      byKey.set(normName(p.player) + '|' + (stat || p.stat), id);
      const price = pickPrice(p, cfg);
      return {
        id, kind: 'pick', track, date, rank, player: p.player, team: p.team, opp: p.opp, game: p.game || gameFor(p.team),
        stat: p.stat, market: MARKETS[stat] || p.stat, side: p.side, line: p.line, lineSource: p.lineSource, oddsType: p.oddsType || 'standard',
        odds: price.odds, oddsAssumed: price.oddsAssumed, oddsNote: price.oddsNote, breakEven: round4(1 / americanToDecimal(price.odds)),
        rating: p.rating, hitPct: p.hitPct, risk: p.risk, backfilled, source, rulesVersion: rules,
        result: 'pending', actual: null, minutes: null, note: null, unitProfit: null,
      };
    });
    const parlays = (slips || []).map((s, i) => {
      const stated = s.payout ?? s.statedPayout;
      const basis = payoutBasis(s.type, s.legs.length, stated);
      const hasGoblin = s.legs.some((l) => l.oddsType === 'goblin' || l.oddsType === 'demon');
      if (hasGoblin && basis.oddsAssumed) basis.description += '; WARNING: Goblin/Demon legs, the real payout differs from this assumed table';
      return {
        id: date + '-' + slipPrefix + (i + 1), kind: 'parlay', track, date, name: s.name, type: s.type, legCount: s.legs.length,
        payout: basis, oddsAssumed: basis.oddsAssumed, legBreakEven: legBreakEven(basis), fullSlipHitPct: s.fullSlipHitPct, backfilled, source, rulesVersion: rules,
        legs: s.legs.map((l) => {
          const stat = normalizeStat(l.stat);
          const linked = byKey.get(normName(l.player) + '|' + (stat || l.stat)) || null;
          const lp = linked ? picks.find((p) => p.id === linked) : null;
          return { player: l.player, team: l.team, game: lp ? lp.game : gameFor(l.team), stat: l.stat, market: MARKETS[stat] || l.stat,
            side: l.side, line: l.line, hitPct: l.hitPct, oddsType: l.oddsType || (lp ? lp.oddsType : 'standard'), lineSource: lp ? lp.lineSource : null, linkedPick: linked,
            result: 'pending', actual: null, note: null };
        }),
        result: 'pending', multiplier: null, unitProfit: null, legsActive: null, legsHit: null, note: null,
      };
    });
    return { picks, parlays };
  };
  const main = section('main', board.ranked, board.slips, mainRules, 'p', 's');
  let hr = { picks: [], parlays: [] };
  let hrRules = null;
  if (board.hr80 && (board.hr80.ranked?.length || board.hr80.slips?.length)) {
    hrRules = cleanRules(hr80RulesVersion) || cleanRules(board.hr80.rulesVersion) || TRACKS.hr80.defaultRules;
    hr = section('hr80', board.hr80.ranked, board.hr80.slips, hrRules, 'h', 'hs');
  }
  return { schemaVersion: SCHEMA_VERSION, date, backfilled, source, rulesVersion: mainRules, ...(hrRules ? { hr80RulesVersion: hrRules } : {}),
    board: { file: boardPath || 'boards/' + date + '.json', generatedAt: board.generatedAt },
    loggedAt: now, gradedAt: null, status: 'pending', picks: [...main.picks, ...hr.picks], parlays: [...main.parlays, ...hr.parlays] };
}

export function logBoard(boardFile, { backfilled = false, force = false, source = 'feed', rulesVersion, hr80RulesVersion, cfg } = {}) {
  const board = readJSON(boardFile);
  if (board.schemaVersion !== 1 || !board.date) throw new Error('not a schemaVersion 1 board: ' + boardFile);
  const f = dayFile(board.date);
  if (existsSync(f) && !force) {
    const prev = readJSON(f);
    const graded = [...prev.picks, ...prev.parlays].some((e) => e.result !== 'pending');
    if (graded) { console.log('Ledger ' + board.date + ' already has graded entries; kept as is (use --force to re-log).'); return prev; }
    backfilled = backfilled || prev.backfilled;
    rulesVersion = rulesVersion || prev.rulesVersion;
  }
  if (source === 'chat') backfilled = true; // chat-only boards are always logged after the fact
  const day = buildDayFromBoard(board, { backfilled, source, rulesVersion, hr80RulesVersion, cfg: cfg || loadConfig(), boardPath: source === 'chat' ? 'chat:' + board.date : 'boards/' + board.date + '.json' });
  writeJSON(f, day);
  console.log('Logged ' + day.picks.length + ' picks and ' + day.parlays.length + ' parlays for ' + board.date + ' [rules ' + day.rulesVersion + (day.hr80RulesVersion ? '; 80% Board ' + day.picks.filter((e) => e.track === 'hr80').length + ' picks, rules ' + day.hr80RulesVersion : '') + ']' + (backfilled ? ' (backfilled)' : '') + ' -> ledger/' + board.date + '.json');
  return day;
}

// ---------- ESPN ----------
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
async function getJSON(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 betguard-ledger', accept: 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
      return await r.json();
    } catch (e) { last = e; await new Promise((res) => setTimeout(res, 800 * (i + 1))); }
  }
  throw last;
}
const num = (v) => { const n = parseFloat(String(v ?? '').replace('+', '')); return Number.isFinite(n) ? n : 0; };

/** Games for a slate date with final box scores: [{ id, short, state, final, postponed, teams:[canon], players: Map(normName -> row) }] */
export async function loadSlateResults(date) {
  const sb = await getJSON(ESPN + '/scoreboard?dates=' + date.replace(/-/g, ''));
  const games = [];
  for (const e of sb.events || []) {
    const st = e.status?.type || {};
    const comp = e.competitions?.[0] || {};
    const teams = (comp.competitors || []).map((c) => canonTeam(c.team?.abbreviation));
    const name = st.name || '';
    const g = { id: e.id, short: e.shortName, statusName: name, final: !!st.completed && /FINAL/.test(name),
      postponed: /POSTPONED|CANCEL|SUSPENDED|FORFEIT/.test(name), teams, players: new Map(), finalScore: null };
    if (g.final) {
      const sm = await getJSON(ESPN + '/summary?event=' + e.id);
      g.finalScore = (sm.header?.competitions?.[0]?.competitors || []).map((c) => c.team?.abbreviation + ' ' + c.score).join(', ');
      for (const t of sm.boxscore?.players || []) {
        const team = canonTeam(t.team?.abbreviation);
        const block = t.statistics?.[0]; if (!block) continue;
        const ix = (k) => block.keys.indexOf(k);
        for (const a of block.athletes || []) {
          const s = a.stats || [];
          const played = !a.didNotPlay && s.length > 0 && num(s[ix('minutes')]) > 0;
          const row = played ? {
            min: num(s[ix('minutes')]), pts: num(s[ix('points')]), reb: num(s[ix('rebounds')]), ast: num(s[ix('assists')]),
            stl: num(s[ix('steals')]), blk: num(s[ix('blocks')]), to: num(s[ix('turnovers')]),
            fg3m: num(String(s[ix('threePointFieldGoalsMade-threePointFieldGoalsAttempted')] || '0').split('-')[0]),
          } : null;
          g.players.set(normName(a.athlete?.displayName), { name: a.athlete?.displayName, espnId: a.athlete?.id, team, played, row, reason: a.reason || null, eventId: e.id });
        }
      }
    }
    games.push(g);
  }
  return games;
}

/** Grade one prop (pick or leg) against a slate. */
export function gradeProp(prop, games) {
  const stat = normalizeStat(prop.stat);
  if (!stat) return { result: 'void', actual: null, note: 'unmappable stat "' + prop.stat + '"' };
  const key = normName(prop.player);
  const team = canonTeam(prop.team);
  let hit = null; let game = null;
  for (const g of games) { const p = g.players.get(key); if (p && (!hit || p.team === team)) { hit = p; game = g; } }
  if (!hit) {
    // fallback: same team, same last name + first initial
    const parts = key.split(' '); const last = parts[parts.length - 1]; const first = parts[0]?.[0];
    for (const g of games) for (const [k, p] of g.players) {
      const kp = k.split(' ');
      if (p.team === team && kp[kp.length - 1] === last && kp[0]?.[0] === first) { hit = p; game = g; }
    }
  }
  if (!game) game = games.find((g) => g.teams.includes(team)) || null;
  if (!game) return games.length === 0 ? { result: 'pending', actual: null, note: 'no ESPN scoreboard data yet' } : { result: 'void', actual: null, note: 'no ' + prop.team + ' game on the ESPN scoreboard for this date' };
  if (game.postponed) return { result: 'void', actual: null, note: 'game ' + game.short + ' ' + game.statusName.replace('STATUS_', '').toLowerCase() };
  if (!game.final) return { result: 'pending', actual: null, note: game.short + ' not final (' + game.statusName.replace('STATUS_', '').toLowerCase() + ')' };
  if (!hit) return { result: 'void', actual: null, note: 'not on the ' + game.short + ' box score (inactive)', espnEvent: game.id };
  if (!hit.played) return { result: 'void', actual: null, note: 'did not play' + (hit.reason ? ' (' + hit.reason.toLowerCase() + ')' : ''), espnEvent: game.id };
  const actual = statValue(stat, hit.row);
  return { result: gradeValue(actual, prop.line, prop.side), actual, minutes: hit.row.min, note: null, espnEvent: game.id,
    box: { pts: hit.row.pts, reb: hit.row.reb, ast: hit.row.ast, stl: hit.row.stl, blk: hit.row.blk, to: hit.row.to, fg3m: hit.row.fg3m } };
}

export function applyGrades(day, games, now = new Date().toISOString()) {
  for (const p of day.picks) {
    const g = gradeProp(p, games);
    Object.assign(p, { result: g.result, actual: g.actual, minutes: g.minutes ?? null, box: g.box ?? null, note: g.note, espnEvent: g.espnEvent ?? null });
    p.unitProfit = pickUnitProfit(p.result, p.odds);
  }
  for (const s of day.parlays) {
    for (const l of s.legs) {
      const g = gradeProp(l, games);
      Object.assign(l, { result: g.result, actual: g.actual, note: g.note });
    }
    Object.assign(s, gradeParlay(s.payout, s.legs.map((l) => l.result)));
  }
  const all = [...day.picks, ...day.parlays];
  day.status = all.some((e) => e.result === 'pending') ? (all.every((e) => e.result === 'pending') ? 'pending' : 'partial') : 'graded';
  day.gradedAt = now;
  return day;
}

// ---------- totals ----------
export function tally(entries, stake) {
  const t = { count: entries.length, wins: 0, losses: 0, pushes: 0, voids: 0, partials: 0, pending: 0, staked: 0, returned: 0, profit: 0, winRate: null, roi: null, breakEven: null };
  let be = 0; let beN = 0;
  for (const e of entries) {
    const b = e.kind === 'parlay' ? e.legBreakEven : e.breakEven;
    if (typeof b === 'number') { be += b; beN++; }
    const r = e.result;
    if (r === 'pending') { t.pending++; continue; }
    if (r === 'win') t.wins++; else if (r === 'loss') t.losses++; else if (r === 'push') t.pushes++; else if (r === 'void') t.voids++; else if (r === 'partial') t.partials++;
    if (r !== 'void') { t.staked += stake; t.profit += stake * (e.unitProfit || 0); }
  }
  t.staked = round2(t.staked); t.profit = round2(t.profit); t.returned = round2(t.staked + t.profit);
  const decided = t.wins + t.losses + t.partials;
  t.winRate = decided ? round4(t.wins / decided) : null;
  t.roi = t.staked ? round4(t.profit / t.staked) : null;
  t.breakEven = beN ? round4(be / beN) : null; // picks: avg 1/decimal; parlays: avg leg break-even
  if (entries.some((e) => e.kind === 'parlay')) {
    let lw = 0; let ll = 0;
    for (const e of entries) for (const l of e.legs || []) { if (l.result === 'win') lw++; else if (l.result === 'loss') ll++; }
    t.legHitRate = lw + ll ? round4(lw / (lw + ll)) : null;
  }
  return t;
}
const ofTrack = (list, track) => list.filter((e) => (e.track || 'main') === track);
export function dayTotals(day, cfg, track = 'main') {
  return { picks: tally(ofTrack(day.picks, track), cfg.pickStake), parlays: tally(ofTrack(day.parlays, track), cfg.parlayStake) };
}
function withProfit(day, cfg) {
  for (const p of day.picks) {
    p.stake = cfg.pickStake; p.profit = p.unitProfit == null ? null : round2(p.unitProfit * cfg.pickStake);
    if (p.breakEven == null && typeof p.odds === 'number') p.breakEven = round4(1 / americanToDecimal(p.odds));
  }
  for (const s of day.parlays) {
    s.stake = cfg.parlayStake; s.profit = s.unitProfit == null ? null : round2(s.unitProfit * cfg.parlayStake);
    if (s.legBreakEven == null && s.payout) s.legBreakEven = legBreakEven(s.payout);
  }
  day.totals = dayTotals(day, cfg, 'main');
  day.totalsByTrack = {};
  for (const tr of Object.keys(TRACKS)) if (day.picks.some((e) => (e.track || 'main') === tr) || day.parlays.some((e) => (e.track || 'main') === tr)) day.totalsByTrack[tr] = dayTotals(day, cfg, tr);
  return day;
}

const money = (x) => (x < 0 ? '-$' : '+$') + Math.abs(x).toFixed(2);
const pctS = (x) => x == null ? 'n/a' : (x * 100).toFixed(1) + '%';
const roiS = (x) => x == null ? 'n/a' : (x >= 0 ? '+' : '') + (x * 100).toFixed(1) + '%';
const rec = (t) => t.wins + '-' + t.losses + '-' + t.pushes + (t.partials ? ' (' + t.partials + ' flex partial)' : '') + (t.voids ? ', ' + t.voids + ' void' : '');
const shortDate = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function resultsLine(day, allTime, cfg, rulesTotals, hr80AllTime) {
  const t = day.totals;
  const pend = t.picks.pending + t.parlays.pending;
  const h = day.totalsByTrack && day.totalsByTrack.hr80;
  return shortDate(day.date) + ' results' + (day.backfilled ? ' (backfilled)' : '') + ': picks ' + rec(t.picks) + ' ' + money(t.picks.profit)
    + ', parlays ' + rec(t.parlays) + ' ' + money(t.parlays.profit)
    + (pend ? ' (' + pend + ' still pending)' : '')
    + '; all-time picks ' + rec(allTime.picks) + ' ' + money(allTime.picks.profit) + ' (win ' + pctS(allTime.picks.winRate) + ', ROI ' + roiS(allTime.picks.roi) + ')'
    + ', parlays ' + rec(allTime.parlays) + ' ' + money(allTime.parlays.profit) + ' (ROI ' + roiS(allTime.parlays.roi) + ')'
    + (rulesTotals && day.rulesVersion && day.rulesVersion !== DEFAULT_RULES ? '; rules ' + day.rulesVersion + ' picks ' + rec(rulesTotals.picks) + ' ' + money(rulesTotals.picks.profit) + ' (ROI ' + roiS(rulesTotals.picks.roi) + '), parlays ' + rec(rulesTotals.parlays) + ' ' + money(rulesTotals.parlays.profit) : '')
    + (h ? '; 80% Board picks ' + rec(h.picks) + ' ' + money(h.picks.profit) + ', slips ' + rec(h.parlays) + ' ' + money(h.parlays.profit)
      + (hr80AllTime ? ' (all-time hit ' + pctS(hr80AllTime.picks.winRate) + ' vs break-even ' + pctS(hr80AllTime.picks.breakEven) + ', ROI ' + roiS(hr80AllTime.picks.roi) + ')' : '') : '')
    + ' at $' + cfg.pickStake + '/pick, $' + cfg.parlayStake + '/parlay';
}

/** Older day files predate rulesVersion/source: they were all logged under the original rules (v1) from the feed. */
function migrate(day) {
  day.rulesVersion = day.rulesVersion || DEFAULT_RULES;
  day.source = day.source || 'feed';
  for (const e of [...day.picks, ...day.parlays]) { e.track = e.track || 'main'; e.rulesVersion = e.rulesVersion || (e.track === 'hr80' ? day.hr80RulesVersion || TRACKS.hr80.defaultRules : day.rulesVersion); e.source = e.source || day.source; }
  return day;
}
function breakdown(days, cfg, keyOf) {
  const groups = {};
  for (const d of days) for (const [kind, list] of [['picks', d.picks], ['parlays', d.parlays]]) for (const e of list) {
    const k = keyOf(e); (groups[k] ||= { picks: [], parlays: [] })[kind].push(e);
  }
  const out = {};
  for (const [k, g] of Object.entries(groups)) {
    const picks = tally(g.picks, cfg.pickStake); const parlays = tally(g.parlays, cfg.parlayStake);
    out[k] = { picks, parlays, combinedProfit: round2(picks.profit + parlays.profit) };
  }
  return out;
}
/** Rebuild ledger.json + summary.json from the per-day files. Returns { days, summary }. */
export function rebuild(cfg, { write = true } = {}) {
  const days = listDays().map((d) => withProfit(migrate(readJSON(dayFile(d))), cfg));
  if (write) for (const d of days) writeJSON(dayFile(d.date), d);
  const mainOf = (d) => ({ picks: ofTrack(d.picks, 'main'), parlays: ofTrack(d.parlays, 'main') });
  const allPicks = days.flatMap((d) => mainOf(d).picks); const allParlays = days.flatMap((d) => mainOf(d).parlays);
  const allTime = { track: 'main', picks: tally(allPicks, cfg.pickStake), parlays: tally(allParlays, cfg.parlayStake) };
  allTime.combinedProfit = round2(allTime.picks.profit + allTime.parlays.profit);
  const byTrack = breakdown(days, cfg, (e) => e.track || 'main');
  for (const [k, v] of Object.entries(byTrack)) v.label = TRACKS[k] ? TRACKS[k].label : k;
  let running = { picks: 0, parlays: 0 };
  const runTrack = {};
  const daySummaries = days.map((d) => {
    running = { picks: round2(running.picks + d.totals.picks.profit), parlays: round2(running.parlays + d.totals.parlays.profit) };
    const tracks = {};
    for (const [tr, tt] of Object.entries(d.totalsByTrack || {})) {
      runTrack[tr] = round2((runTrack[tr] || 0) + tt.picks.profit + tt.parlays.profit);
      tracks[tr] = { picks: tt.picks, parlays: tt.parlays, dayProfit: round2(tt.picks.profit + tt.parlays.profit), runningProfit: runTrack[tr] };
    }
    return { date: d.date, status: d.status, backfilled: d.backfilled, source: d.source, rulesVersion: d.rulesVersion, gradedAt: d.gradedAt, picks: d.totals.picks, parlays: d.totals.parlays,
      dayProfit: round2(d.totals.picks.profit + d.totals.parlays.profit), runningProfit: { ...running, combined: round2(running.picks + running.parlays) }, byTrack: tracks };
  });
  const lastGraded = [...days].reverse().find((d) => d.status === 'graded' || d.status === 'partial');
  const generatedAt = new Date().toISOString();
  const mainDays = days.map((d) => ({ ...d, ...mainOf(d) }));
  const summary = { schemaVersion: SCHEMA_VERSION, generatedAt, stakes: { pick: cfg.pickStake, parlay: cfg.parlayStake },
    oddsDefaults: { pick: cfg.defaultPickOdds, goblinPick: cfg.defaultGoblinPickOdds, parlayLeg: cfg.defaultParlayLegOdds },
    note: 'days[].picks/parlays, runningProfit and allTime are the main track. byTrack has main and the 80% Board (hr80) separately. byOrigin is the main track split backfilled vs live. Break-even: picks = average 1/decimal odds; parlays = average leg hit rate at which the payout table breaks even.',
    days: daySummaries, allTime, byTrack,
    byRulesVersion: breakdown(days, cfg, (e) => e.rulesVersion || DEFAULT_RULES),
    byOrigin: breakdown(mainDays, cfg, (e) => (e.backfilled ? 'backfilled' : 'live')),
    currentRulesVersion: days.length ? days[days.length - 1].rulesVersion : DEFAULT_RULES,
    latestResultsLine: null };
  if (lastGraded) summary.latestResultsLine = resultsLine(lastGraded, allTime, cfg, summary.byRulesVersion[lastGraded.rulesVersion], byTrack.hr80);
  if (write) {
    writeJSON(resolve(LEDGER_DIR(), 'summary.json'), summary);
    writeJSON(resolve(LEDGER_DIR(), 'ledger.json'), { schemaVersion: SCHEMA_VERSION, generatedAt, stakes: summary.stakes, days });
  }
  return { days, summary, allTime, byRules: summary.byRulesVersion, byTrack };
}

// ---------- git ----------
function commitAndPush(msg, { commit = true, push = true } = {}) {
  if (!commit) return;
  const sh = (c) => execSync(c, { cwd: REPO_DIR, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const cfgv = (k) => { try { return sh('git config ' + k); } catch { return ''; } };
  const ident = (!cfgv('user.email') || !cfgv('user.name')) ? '-c user.email=americandreamw1@users.noreply.github.com -c user.name=americandreamw1 ' : '';
  sh('git add ledger');
  if (!sh('git status --porcelain -- ledger')) { console.log('Ledger: nothing new to commit.'); return; }
  sh('git ' + ident + 'commit -m ' + JSON.stringify(msg));
  console.log('Committed: ' + msg);
  if (push) { execSync('git push origin HEAD', { cwd: REPO_DIR, stdio: 'inherit' }); console.log('Pushed. https://raw.githubusercontent.com/americandreamw1/betguard-daily-board/main/ledger/summary.json'); }
}

// ---------- dates ----------
export function etToday(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
const shiftDate = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// ---------- CLI ----------
async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const flags = {}; const pos = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) flags[k] = v;
      else if (['pick-stake', 'parlay-stake'].includes(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  const cfg = loadConfig({ pickStake: flags['pick-stake'] != null ? +flags['pick-stake'] : undefined, parlayStake: flags['parlay-stake'] != null ? +flags['parlay-stake'] : undefined });
  const git = { commit: !flags['no-commit'], push: !flags['no-push'] };
  if (cmd === 'log') {
    const arg = pos[0]; if (!arg) throw new Error('log needs a board file or date');
    const file = /^\d{4}-\d{2}-\d{2}$/.test(arg) ? resolve(REPO_DIR, 'boards', arg + '.json') : resolve(arg);
    const day = logBoard(file, { backfilled: !!flags.backfill, force: !!flags.force, source: flags.source === 'chat' ? 'chat' : 'feed', rulesVersion: cleanRules(flags.rules) || undefined, hr80RulesVersion: cleanRules(flags['hr80-rules']) || undefined, cfg });
    if (flags.rules && !cleanRules(flags.rules)) throw new Error('--rules must be letters, digits, . _ - (max 40)');
    rebuild(cfg);
    // log does not commit unless asked: the publisher commits boards + ledger together.
    if (flags.commit) commitAndPush('ledger log ' + day.date, { commit: true, push: !!flags.push });
    return;
  }
  if (cmd === 'grade') {
    const arg = pos[0] || 'yesterday';
    let dates;
    if (arg === 'yesterday') dates = [shiftDate(etToday(), -1)];
    else if (arg === 'today') dates = [etToday()];
    else if (arg === 'pending') dates = listDays().filter((d) => readJSON(dayFile(d)).status !== 'graded');
    else if (arg === 'all') dates = listDays();
    else if (/^\d{4}-\d{2}-\d{2}$/.test(arg)) dates = [arg];
    else throw new Error('grade needs YYYY-MM-DD, yesterday, today, pending or all');
    const graded = [];
    for (const d of dates) {
      const f = dayFile(d);
      if (!existsSync(f)) {
        const b = resolve(REPO_DIR, 'boards', d + '.json');
        if (!existsSync(b)) { console.log(d + ': no board published, nothing to grade.'); continue; }
        logBoard(b, {});
      }
      const day = readJSON(f);
      applyGrades(day, await loadSlateResults(d));
      writeJSON(f, day);
      graded.push(d);
    }
    const { days, allTime, byRules, byTrack } = rebuild(cfg);
    for (const d of graded) { const day = days.find((x) => x.date === d); console.log(resultsLine(day, allTime, cfg, byRules[day.rulesVersion], byTrack.hr80)); }
    if (graded.length) commitAndPush('ledger grade ' + (graded.length === 1 ? graded[0] : graded[0] + '..' + graded[graded.length - 1]), git);
    return;
  }
  if (cmd === 'summary' || cmd === 'line') {
    const { days, summary, allTime, byRules, byTrack } = rebuild(cfg, { write: cmd === 'summary' });
    const d = pos[0] ? days.find((x) => x.date === pos[0]) : [...days].reverse().find((x) => x.status !== 'pending');
    console.log(d ? resultsLine(d, allTime, cfg, byRules[d.rulesVersion], byTrack.hr80) : 'No graded days yet.');
    if (cmd === 'summary' && flags.commit) commitAndPush('ledger summary', git);
    void summary; return;
  }
  console.error('Usage: node scripts/ledger.mjs log|grade|summary|line … (see header)');
  process.exit(2);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e?.stack || String(e)); process.exit(1); });
}
void basename;
