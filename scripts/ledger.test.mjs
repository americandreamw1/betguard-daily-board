// node --test scripts/ledger.test.mjs — math only; fixtures live here, never in ledger/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { americanToDecimal, gradeParlay, payoutBasis, pickUnitProfit, gradeValue, statValue, tally, extractStatedOdds, normalizeStat, normName, canonTeam, gradeProp } from './ledger.mjs';

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-3, a + ' != ' + b);

test('american odds -> decimal and single-pick P/L', () => {
  close(americanToDecimal(-119), 1 + 100 / 119);
  close(americanToDecimal(150), 2.5);
  close(pickUnitProfit('win', -119) * 10, 8.4034);
  close(pickUnitProfit('win', 104) * 10, 10.4);
  assert.equal(pickUnitProfit('loss', -119), -1);
  assert.equal(pickUnitProfit('push', -119), 0);
  assert.equal(pickUnitProfit('void', -119), 0);
  assert.equal(pickUnitProfit('pending', -119), null);
});

test('grade value: More/Less, push on exact', () => {
  assert.equal(gradeValue(26, 25.5, 'More'), 'win');
  assert.equal(gradeValue(25, 25.5, 'More'), 'loss');
  assert.equal(gradeValue(25, 25.5, 'Less'), 'win');
  assert.equal(gradeValue(8, 8, 'More'), 'push');
});

test('combo stats and fantasy score', () => {
  const r = { pts: 20, reb: 7, ast: 5, stl: 2, blk: 1, to: 3, fg3m: 4 };
  assert.equal(statValue('PRA', r), 32); assert.equal(statValue('PR', r), 27); assert.equal(statValue('PA', r), 25);
  assert.equal(statValue('RA', r), 12); assert.equal(statValue('3PM', r), 4); assert.equal(statValue('BS', r), 3);
  assert.equal(statValue('TO', r), 3); close(statValue('FS', r), 20 + 8.4 + 7.5 + 3 + 6 - 3);
  assert.equal(normalizeStat('P+R+A'), 'PRA'); assert.equal(normalizeStat('3PT'), '3PM'); assert.equal(normalizeStat('Blks+Stls'), 'BS');
  assert.equal(normalizeStat('Dunks'), null);
});

test('Power 3: all hit 5x, one miss loses, one void -> 2-pick 3x, two void -> refund', () => {
  const b = payoutBasis('Power', 3);
  assert.equal(b.kind, 'prizepicks');
  let g = gradeParlay(b, ['win', 'win', 'win']); assert.equal(g.result, 'win'); assert.equal(g.multiplier, 5); assert.equal(g.unitProfit, 4);
  g = gradeParlay(b, ['win', 'loss', 'win']); assert.equal(g.result, 'loss'); assert.equal(g.unitProfit, -1);
  g = gradeParlay(b, ['win', 'void', 'win']); assert.equal(g.result, 'win'); assert.equal(g.multiplier, 3);
  g = gradeParlay(b, ['win', 'void', 'push']); assert.equal(g.result, 'push'); assert.equal(g.unitProfit, 0);
  g = gradeParlay(b, ['void', 'void', 'void']); assert.equal(g.result, 'void'); assert.equal(g.unitProfit, 0);
  g = gradeParlay(b, ['win', 'pending', 'win']); assert.equal(g.result, 'pending');
});

test('Flex 5: 10x / 2x / 0.4x, reductions use lower table', () => {
  const b = payoutBasis('Flex', 5);
  assert.equal(gradeParlay(b, ['win', 'win', 'win', 'win', 'win']).multiplier, 10);
  let g = gradeParlay(b, ['win', 'win', 'win', 'win', 'loss']); assert.equal(g.result, 'partial'); assert.equal(g.multiplier, 2); assert.equal(g.unitProfit, 1);
  g = gradeParlay(b, ['win', 'win', 'win', 'loss', 'loss']); assert.equal(g.result, 'partial'); close(g.unitProfit, -0.6);
  g = gradeParlay(b, ['win', 'win', 'loss', 'loss', 'loss']); assert.equal(g.result, 'loss'); assert.equal(g.unitProfit, -1);
  g = gradeParlay(b, ['win', 'win', 'win', 'win', 'void']); assert.equal(g.result, 'win'); assert.equal(g.multiplier, 5); // Flex 4: 4/4 5x
  g = gradeParlay(b, ['win', 'win', 'win', 'loss', 'void']); assert.equal(g.result, 'partial'); assert.equal(g.multiplier, 1.5); // Flex 4: 3/4
  g = gradeParlay(b, ['win', 'win', 'win', 'void', 'void']); assert.equal(g.multiplier, 2.25); // Flex 3: 3/3
  g = gradeParlay(b, ['win', 'win', 'void', 'void', 'void']); assert.equal(g.multiplier, 3); // 2 left -> 2-pick Power
  g = gradeParlay(b, ['win', 'loss', 'void', 'void', 'void']); assert.equal(g.result, 'loss');
});

test('unsupported shape -> standard -110 parlay', () => {
  const b = payoutBasis('Power', 4);
  assert.equal(b.kind, 'standard');
  const g = gradeParlay(b, ['win', 'win', 'push', 'win']);
  close(g.multiplier, Math.pow(americanToDecimal(-110), 3));
  assert.equal(g.result, 'win');
});

test('tally: win rate, ROI, voids not staked', () => {
  const t = tally([{ result: 'win', unitProfit: 0.84 }, { result: 'loss', unitProfit: -1 }, { result: 'push', unitProfit: 0 }, { result: 'void', unitProfit: 0 }, { result: 'pending', unitProfit: null }], 10);
  assert.equal(t.wins, 1); assert.equal(t.losses, 1); assert.equal(t.pushes, 1); assert.equal(t.voids, 1); assert.equal(t.pending, 1);
  assert.equal(t.staked, 30); close(t.profit, -1.6); assert.equal(t.winRate, 0.5); close(t.roi, -1.6 / 30);
  const t20 = tally([{ result: 'win', unitProfit: 0.84 }], 20); close(t20.profit, 16.8);
});

test('stated slip payout: all-or-nothing, falls back to Power table when a leg drops', () => {
  const b = payoutBasis('Power', 5, 20);
  assert.equal(b.kind, 'stated'); assert.equal(b.oddsAssumed, false);
  assert.equal(gradeParlay(b, ['win', 'win', 'win', 'win', 'win']).multiplier, 20);
  assert.equal(gradeParlay(b, ['win', 'win', 'win', 'win', 'loss']).result, 'loss');
  const g = gradeParlay(b, ['win', 'win', 'win', 'win', 'void']); assert.equal(g.multiplier, 10); assert.equal(g.result, 'win');
});

test('stated odds parsing', () => {
  assert.equal(extractStatedOdds(['DraftKings under -133 (best under), FanDuel over +118'], 'Less').odds, -133);
  assert.equal(extractStatedOdds(['DraftKings 5.5 (Over -140 / Under +107, via ESPN)'], 'Less').odds, 107);
  assert.equal(extractStatedOdds(['posted 33.5 -110/-120 (no-vig over 50%)'], 'Less').odds, -120);
  assert.equal(extractStatedOdds(['posted 1.5 at -177 (via ESPN odds feed)'], 'More').odds, -177);
  assert.equal(extractStatedOdds(['no price here'], 'More'), null);
});

test('names, teams and DNP/void handling', () => {
  assert.equal(normName('Nikola Jokić'), 'nikola jokic'); assert.equal(normName('Kelly Oubre Jr.'), 'kelly oubre');
  assert.equal(canonTeam('SA'), 'SAS'); assert.equal(canonTeam('GS'), 'GSW'); assert.equal(canonTeam('UTAH'), 'UTA');
  const players = new Map([
    ['kelly oubre', { name: 'Kelly Oubre Jr.', team: 'PHI', played: true, row: { min: 30, pts: 14, reb: 5, ast: 1, stl: 1, blk: 0, to: 1, fg3m: 2 } }],
    ['joel embiid', { name: 'Joel Embiid', team: 'PHI', played: false, row: null, reason: 'INJURY' }],
  ]);
  const games = [
    { id: '1', short: 'PHI @ BOS', statusName: 'STATUS_FINAL', final: true, postponed: false, teams: ['PHI', 'BOS'], players },
    { id: '2', short: 'NOP @ SAS', statusName: 'STATUS_IN_PROGRESS', final: false, postponed: false, teams: ['NOP', 'SAS'], players: new Map() },
    { id: '3', short: 'LAL @ GSW', statusName: 'STATUS_POSTPONED', final: false, postponed: true, teams: ['LAL', 'GSW'], players: new Map() },
  ];
  assert.equal(gradeProp({ player: 'Kelly Oubre Jr.', team: 'PHI', stat: 'PTS', side: 'More', line: 12.5 }, games).result, 'win');
  assert.equal(gradeProp({ player: 'Joel Embiid', team: 'PHI', stat: 'PTS', side: 'More', line: 25.5 }, games).result, 'void');
  assert.equal(gradeProp({ player: 'Tyrese Maxey', team: 'PHI', stat: 'PTS', side: 'More', line: 25.5 }, games).result, 'void');
  assert.equal(gradeProp({ player: 'Zion Williamson', team: 'NO', stat: 'PTS', side: 'More', line: 22.5 }, games).result, 'pending');
  assert.equal(gradeProp({ player: 'LeBron James', team: 'LAL', stat: 'PRA', side: 'More', line: 30.5 }, games).result, 'void');
  assert.equal(gradeProp({ player: 'Kelly Oubre Jr.', team: 'PHI', stat: 'DUNKS', side: 'More', line: 1.5 }, games).result, 'void');
});
