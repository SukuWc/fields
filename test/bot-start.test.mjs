// Computer player start decisions (src/course-bot.js, M3, scenario 27):
// timed-approach trigger, holding box turn-backs, approach tack choice.
import './dom-stub.mjs';
import {
  timeToGun, timeToLine, shouldStartApproach, holdDecision, approachCrossing, approachTack,
  START_TARGET_AFTER_GUN_S, START_APPROACH_MPS, START_BOX_HALF_M, START_HOLD_MIN_M, START_HOLD_MAX_M,
  START_HOLD_TWA_DEG, START_HOLD_CLIMB_TWA_DEG, START_HOLD_DROP_TWA_DEG,
} from '../src/course-bot.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failed++;
};
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// timeToGun
check('timeToGun: before the gun is -clock', timeToGun({ clock: -12 }) === 12);
check('timeToGun: at / after the gun is 0', timeToGun({ clock: 0 }) === 0 && timeToGun({ clock: 5 }) === 0);
check('timeToGun: no sequence is 0', timeToGun(null) === 0);

// timeToLine
check('timeToLine: distance / speed', near(timeToLine(16), 16 / START_APPROACH_MPS));
check('timeToLine: wind-scaled speed', near(timeToLine(16, { vmg: 1.2 }), 16 / 1.2));

// shouldStartApproach: leave when time needed to reach the line equals time
// to the gun plus the wanted delay after it.
check('approach: not yet when far from the gun', shouldStartApproach(30, 10) === false);
check('approach: starts when time to line = time to gun + target', shouldStartApproach(8, 8 + START_TARGET_AFTER_GUN_S) === true);
check('approach: not yet just before that', shouldStartApproach(8, 8 + START_TARGET_AFTER_GUN_S - 0.1) === false);
check('approach: after the gun always', shouldStartApproach(0, 0) === true && shouldStartApproach(-3, 0) === true);
check('approach: custom target delay', shouldStartApproach(8, 10, 3) === false && shouldStartApproach(8, 11, 3) === true);

// holdDecision
{
  const mid = (START_HOLD_MIN_M + START_HOLD_MAX_M) / 2;
  check('hold: keeps direction inside the box', holdDecision(1, 0, mid).dir === 1 && holdDecision(-1, 0, mid).dir === -1);
  check('hold: turns back at the +along end', holdDecision(1, START_BOX_HALF_M, mid).dir === -1);
  check('hold: turns back at the -along end', holdDecision(-1, -START_BOX_HALF_M, mid).dir === 1);
  check('hold: default direction +1', holdDecision(0, 0, mid).dir === 1);
  check('hold: reaching TWA in the band', holdDecision(1, 0, mid).twa === START_HOLD_TWA_DEG);
  check('hold: bears away when too close to the line', holdDecision(1, 0, START_HOLD_MIN_M - 1).twa === START_HOLD_DROP_TWA_DEG);
  check('hold: climbs when too far below the line', holdDecision(1, 0, START_HOLD_MAX_M + 1).twa === START_HOLD_CLIMB_TWA_DEG);
}

// approachCrossing / approachTack
check('crossing: port goes toward +along', approachCrossing(0, 10, 1) > 0);
check('crossing: starboard goes toward -along', approachCrossing(0, 10, -1) < 0);
check('tack: from the pin side, port tack crosses nearer the middle', approachTack(-15, 10, 52) === 1);
check('tack: from the committee side, starboard tack crosses nearer the middle', approachTack(15, 10, 52) === -1);
check('tack: middle keeps current tack when symmetric', approachTack(0, 10, 52, -1) === -1 && approachTack(0, 10, 52, 1) === 1);
{
  // Bow just inside the pin end and close to the line: port crosses inside, starboard outside the end.
  const s = approachTack(-24, 2, 52);
  const c = approachCrossing(-24, 2, s);
  check('tack: chosen crossing is inside the line ends', Math.abs(c) <= 26 - 4, `tack ${s} crossing ${c.toFixed(1)}`);
}

process.exitCode = failed ? 1 : 0;
