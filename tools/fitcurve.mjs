// Fit the strength of each new zone, one life at a time. Two players (zombies only, and a mixed army) carry their own
// saves forward; the stronger of the two on each life decides whether the zone is too easy or too hard.
import fs from 'fs';
const R = new URL('../', import.meta.url).href;
const { Battle, zoneUnlocked, nextWave, buyMuster, buyStat, buyUnit, buySpecial, buyLegion, buyPerk, rebirth } = await import(R + 'js/sim.js');
const { defaultSave } = await import(R + 'js/save.js');
const D = await import(R + 'js/data.js');
// Usage: node tools/fitcurve.mjs [lives]   (about 20 minutes for all 38). Writes fit_result.json beside this file;
// copy its anchors into CURVE and (divided by 0.88) its ratings into RATING_ANCHORS in js/data.js.

let seed = 11;
const rng = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
Math.random = rng;
// reuse the bot's own army building and shopping
const src = fs.readFileSync(new URL('./pacing.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const body = src.slice(src.indexOf('const ZOMBIES'), src.indexOf('let total = 0;'));
const makeBot = new Function('D', 'save', 'api', 'process', `const { zoneUnlocked, buyMuster, buyStat, buyUnit, buySpecial, buyLegion, buyPerk } = api;\n${body}\nreturn { spend, spendEssence };`);
const api = { zoneUnlocked, buyMuster, buyStat, buyUnit, buySpecial, buyLegion, buyPerk };

function life(startSave, zombies, s0) {
  seed = s0;
  const save = JSON.parse(JSON.stringify(startSave));
  const bot = makeBot(D, save, api, { env: zombies ? { ZOMBIES: '1' } : {} });
  let time = 0, fights = 0, lost = 0, stuck = 0;
  const bossPower = {};
  bot.spend();
  const fight = (z, w) => {
    const b = new Battle(save, z, w, rng);
    while (!b.result && b.time < 420) { b.update(0.08); b.events.length = 0; }
    if (!b.result) b.finish('fail');
    time += b.time; fights++; if (b.result !== 'clear') lost++;
    save.log.length = 0;
    bot.spend();
    return b;
  };
  while (time < 3 * 3600) {
    const zone = D.ZONES.find((z) => !z.endless && !save.cleared[z.id] && zoneUnlocked(save, z.id));
    if (!zone) break;
    const wave = nextWave(save, zone.id);
    const power = D.playerRating(save);
    const b = fight(zone.id, wave);
    if (b.result === 'clear') { stuck = 0; if (wave === 3) bossPower[zone.id] = power; continue; }
    if (++stuck >= 6) break;
    const fz = wave > 1 ? zone.id : zone.id - 1, fw = wave > 1 ? wave - 1 : D.BOSS_WAVE;
    if (fz >= 1) for (let i = 0; i < 2 + stuck; i++) fight(fz, fw);
  }
  const gate = Math.min(40, (save.rebirths || 0) + 3);
  return { save, zombies, min: time / 60, fights, lost, gate: !!save.cleared[gate], best: Math.max(0, ...Object.keys(save.cleared).map(Number)), bossPower, bot };
}

const target = (r) => [34, 32, 40][r] || 50;          // minutes of fighting (at 1x) for the stronger player
const LAST = Number(process.argv[2]) || 38;
const anchors = [[1, 1]];
let players = [defaultSave(), defaultSave()];
const ratings = {};
let total = 0;

for (let r = 0; r < LAST; r++) {
  const fresh = r === 0 ? [2, 3] : [r + 3];
  if (fresh[fresh.length - 1] > 40) break;
  const prev = anchors[anchors.length - 1][1];
  const evaluate = (mult) => {
    D.CURVE.anchors = anchors.concat(fresh.map((z, i) => [z, prev * Math.pow(mult, i + 1)]));
    const runs = players.map((p, i) => {
      const a = life(p, i === 0, 11 + r * 17), b = life(p, i === 0, 977 + r * 31);
      const ok = (a.gate ? 1 : 0) + (b.gate ? 1 : 0);
      return { a, b, ok, min: (a.min + b.min) / 2, lost: (a.lost + b.lost) / 2 };
    });
    const winners = runs.filter((x) => x.ok >= 1);
    const strong = winners.sort((x, y) => (y.ok - x.ok) || (x.min - y.min))[0] || null;
    return { runs, strong, D: D.CURVE.anchors };
  };
  let lo = 1.02, hi = 3.0, pick = null, pickScore = Infinity;
  for (let it = 0; it < 7; it++) {
    const mult = Math.sqrt(lo * hi);
    const e = evaluate(mult);
    let tooHard, score;
    if (!e.strong) { tooHard = true; score = 1000 + mult; }
    else { tooHard = e.strong.min > target(r); score = Math.abs(e.strong.min - target(r)) + (e.strong.ok < 2 ? 12 : 0); }
    if (score < pickScore) { pickScore = score; pick = { mult, e }; }
    if (tooHard) hi = mult; else lo = mult;
    if (e.strong && Math.abs(e.strong.min - target(r)) < 5 && e.strong.ok === 2) break;
  }
  fresh.forEach((z, i) => anchors.push([z, +(prev * Math.pow(pick.mult, i + 1)).toPrecision(4)]));
  D.CURVE.anchors = anchors.slice();
  const info = pick.e.runs.map((x) => `${x.a.zombies ? 'zombies' : 'mixed'} ${x.min.toFixed(0)}min lost ${x.lost.toFixed(0)} best ${x.a.best}/${x.b.best}`).join(' | ');
  total += pick.e.strong ? pick.e.strong.min : 0;
  console.log(`life ${r}: zone ${fresh.join('+')} strength ${anchors[anchors.length - 1][1]} (x${pick.mult.toFixed(2)}) :: ${info} :: total ${(total / 60).toFixed(1)}h`);
  const s = pick.e.strong || pick.e.runs[0];
  for (const [z, p] of Object.entries(s.a.bossPower)) if (!ratings[z]) ratings[z] = p;
  // each player carries on from whichever of its two tries got further, then rebirths and shops
  players = pick.e.runs.map((x) => {
    const res = x.a.gate || !x.b.gate ? x.a : x.b;
    const save = res.save;
    if (D.canRebirth(save)) { rebirth(save); makeBot(D, save, api, { env: res.zombies ? { ZOMBIES: '1' } : {} }).spendEssence(); }
    return save;
  });
  fs.writeFileSync(new URL('fit_result.json', import.meta.url), JSON.stringify({ anchors, ratings }));
}
console.log('done');
