// A simple player that plays the long game: fights the furthest wave, spends souls, farms when stuck and rebirths when
// it stops getting further. Prints one line per rebirth: how long it took (battle time at 1x) and how far it got.
//   node tools/pacing.mjs [rebirths] [seed]        VERBOSE=1 for every wave, ZOMBIES=1 to play zombies only
import { Battle, zoneUnlocked, nextWave, buyMuster, buyStat, buyUnit, buySpecial, buyLegion, buyPerk, rebirth, addToArmy } from '../js/sim.js';
import { defaultSave } from '../js/save.js';
import * as D from '../js/data.js';

const RUNS = Number(process.argv[2]) || 8;
let seed = Number(process.argv[3]) || 11;
const rng = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
Math.random = rng;
const save = defaultSave();
if (process.env.SCALE) D.CURVE.scale = Number(process.env.SCALE);
// TWEAK=path/to/file.mjs tries out settings before they go into data.js (its default export is given the data module)
if (process.env.TWEAK) (await import(process.env.TWEAK)).default(D);
if (process.env.MIGHT) D.TUNING.mightPerRebirth = Number(process.env.MIGHT);
const DT = 0.08;

const ZOMBIES = !!process.env.ZOMBIES;       // the "buff zombies and fill the army" player
function buildArmy() {
  if (ZOMBIES) { save.army = { zombie: D.armyCap(save) }; return; }
  // Try a spread of armies built from the best summon of each role, and field the one that rates highest against the
  // next zone (the rating includes the role bonus and that zone's counter).
  const zone = D.ZONES.find((z) => !z.endless && !save.cleared[z.id] && zoneUnlocked(save, z.id));
  const own = D.PLAYER_UNITS.filter((u) => D.owned(save, u));
  const worth = (u) => { const m = D.statMods(save, u); return (D.threat(D.UNITS[u]) * Math.sqrt(m.hp * m.dmg)) / D.ARMY_SLOTS[u]; };
  const best = D.ROLE_KEYS.map((r) => own.filter((u) => D.roleOf(u) === r).sort((a, b) => worth(b) - worth(a))[0]).filter(Boolean);
  const cap = D.armyCap(save);
  const compose = (units, shares) => {
    const army = {};
    let used = 0;
    units.forEach((t, i) => { const n = Math.min(Math.max(1, Math.ceil((cap * shares[i]) / D.ARMY_SLOTS[t])), Math.floor((cap - used) / D.ARMY_SLOTS[t])); if (n > 0) { army[t] = n; used += n * D.ARMY_SLOTS[t]; } });
    const first = units[0], extra = Math.floor((cap - used) / D.ARMY_SLOTS[first]);
    if (extra > 0) { army[first] = (army[first] || 0) + extra; used += extra * D.ARMY_SLOTS[first]; }
    if (cap > used) army.zombie = (army.zombie || 0) + (cap - used);
    return army;
  };
  let pick = { zombie: cap }, top = -1;
  const consider = (army) => {
    save.army = army;
    // a little weight for having both a front line and something that shoots (flyers, healers)
    const types = Object.keys(army);
    const balance = types.some((t) => D.UNITS[t].range > 40) && types.some((t) => D.UNITS[t].range <= 40) ? 1.12 : 1;
    const r = D.playerRating(save, zone) * balance;
    if (r > top) { top = r; pick = army; }
  };
  consider({ zombie: cap });
  for (let mask = 1; mask < 1 << best.length; mask++) {
    const set = best.filter((_, i) => mask & (1 << i));
    for (const lead of set) {
      const rest = set.filter((u) => u !== lead);
      consider(compose([lead, ...rest], [rest.length ? Math.max(0.34, 1 - 0.22 * rest.length) : 1, ...rest.map(() => 0.22)]));
    }
  }
  save.army = pick;
}

// Spend souls: always the cheapest sensible thing next.
function spend() {
  if (!ZOMBIES) for (const u of D.PACT_ORDER) if (!D.owned(save, u) && buyUnit(save, u)) { /* unlocked */ }
  for (let guard = 0; guard < 2000; guard++) {
    const opts = [];
    const used = new Set(Object.keys(save.army || {}).concat('zombie'));
    if ((save.nodes.muster || 0) < D.musterCap(save)) opts.push([D.musterCost(save) * 0.7, () => buyMuster(save)]);
    for (const u of D.PLAYER_UNITS) {
      if (!D.owned(save, u) || (ZOMBIES && u !== 'zombie')) continue;
      const weight = used.has(u) ? 1 : 3.5;
      for (const k of ['hp', 'dmg', 'rise']) {
        const l = D.level(save, k, u);
        if (l < D.STATS[k].max && (save.rebirths || 0) >= D.statNeeds(k, l)) opts.push([D.statCost(k, u, l, save) * weight * (k === 'rise' ? 2.5 : 1), () => buyStat(save, k, u), D.statCost(k, u, l, save)]);
      }
      if (D.legionReady(save, u) && !D.legionOwned(save, u)) opts.push([D.legionCost(save, u), () => buyLegion(save, u)]);
    }
    for (const k of D.SPECIAL_KEYS) if ((!ZOMBIES || D.SPECIALS[k].unit === 'zombie') && !D.hasSpecial(save, k) && D.specialReady(save, k)) opts.push([D.SPECIALS[k].cost * (used.has(D.SPECIALS[k].unit) ? 1 : 3), () => buySpecial(save, k), D.SPECIALS[k].cost]);
    opts.sort((a, b) => a[0] - b[0]);
    const pick = opts.find((o) => (o[2] ?? o[0] / 0.7) <= save.souls);
    if (!pick || !pick[1]()) break;
  }
  buildArmy();
}

function spendEssence() {
  const order = ['might', 'horde', 'souls', 'head', 'thrift', 'conquest', 'quick', 'pact', 'echo', 'ritual', 'restless'];
  for (let guard = 0; guard < 500; guard++) {
    const opts = order.filter((k) => D.perk(save, k) < D.PERKS[k].max && !D.perkLock(save, k) && D.perkCost(k, D.perk(save, k)) <= save.essence)
      .map((k) => [D.perkCost(k, D.perk(save, k)) * ({ might: 0.7, horde: 0.8, souls: 1, conquest: 1.2, restless: 3, ritual: 3, echo: 2.5 }[k] || 1.3), k]);
    opts.sort((a, b) => a[0] - b[0]);
    if (!opts.length || !buyPerk(save, opts[0][1])) break;
  }
}

let total = 0;
for (let run = 0; run < RUNS; run++) {
  let time = 0, fights = 0, lost = 0, stuck = 0, best = '-', power = 0;
  spend();
  const t0 = Date.now();
  while (time < 5 * 3600) {
    const zone = D.ZONES.find((z) => !z.endless && !save.cleared[z.id] && zoneUnlocked(save, z.id));
    if (!zone) break;                                   // nothing more can be reached this run
    const wave = nextWave(save, zone.id);
    const fight = (z, w) => {
      const b = new Battle(save, z, w, rng);
      while (!b.result && b.time < 420) { b.update(DT); b.events.length = 0; }
      if (!b.result) b.finish('fail');
      time += b.time; fights++; if (b.result !== 'clear') lost++;
      spend();
      return b;
    };
    const b = fight(zone.id, wave);
    if (b.result === 'clear') {
      stuck = 0; best = zone.id + '-' + wave; power = D.playerRating(save);
      if (process.env.VERBOSE) console.log(`  ${zone.id}-${wave} won ${Math.round(b.time)}s army ${D.armyCap(save)} power ${power} (shown need ${D.waveRating(zone, wave)}) danger ${save.log.at(-1).danger}`);
      continue;
    }
    stuck++;
    if (process.env.FAILS && (save.rebirths || 0) >= Number(process.env.FAILS)) console.log(`  FAIL ${zone.id}-${wave} ${Math.round(b.time)}s wave-time, kills ${b.kills}, enemies left ${b.alive("enemy")}, surge ${b.surge}/${b.surges.length}, queue ${b.spawnQueue.length}, power ${D.playerRating(save)}, army ${JSON.stringify(save.log.at(-1).army)}, danger ${save.log.at(-1).danger}, left: ${b.units.filter((u) => u.team === "enemy").map((u) => u.type + "@" + Math.round(u.x)).slice(0, 6)}`);
    if (stuck >= 6) break;                              // time to rebirth
    // farm the best beaten wave a couple of times before trying again
    const fz = wave > 1 ? zone.id : zone.id - 1, fw = wave > 1 ? wave - 1 : D.BOSS_WAVE;
    if (fz >= 1) for (let i = 0; i < 2 + stuck; i++) fight(fz, fw);
  }
  total += time;
  if (process.env.ARMY) console.log('   army', JSON.stringify(save.log.at(-1).army));
  if (time >= 5 * 3600) { console.log(`run ${run + 1}: stalled at ${best} after ${(time / 3600).toFixed(1)}h`); break; }
  const info = `run ${run + 1} (rebirths ${save.rebirths || 0}): ${(time / 60).toFixed(0)} min, ${fights} fights, ${lost} lost, reached ${best}, army ${D.armyCap(save)}, power ${power}`;
  if (D.canRebirth(save)) {
    const gain = rebirth(save);
    spendEssence();
    console.log(`${info}, +${gain} essence | total ${(total / 3600).toFixed(1)}h  [${((Date.now() - t0) / 1000).toFixed(0)}s cpu]`);
  } else { console.log(info + ' (cannot rebirth yet)'); }
}
console.log('perks', JSON.stringify(save.perks), 'owned', D.PLAYER_UNITS.filter((u) => D.owned(save, u)).length, 'champ', save.champSouls);
