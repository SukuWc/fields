// The scenario in play as chat system lines (issue #23: the scenario card on
// the minimap is gone; its name and description go to the chat instead).
// Server rooms post them right after "Room seed N" (apps/server/room.js
// _chatRoomSeed, same _chatSystem / _chatPush path); single player adds the
// same lines on the page (controls.js onScenarioAnnounce → chat-panel).
// Plain data in, strings out: no DOM.
import { CUSTOM_SCENARIO } from './custom-scenario.js';

/** { index, title, description } of the scenario a Sim is running, or null. */
export function scenarioOfSim(sim) {
  if (!sim) return null;
  const i = sim.scenarioIndex;
  if (i === CUSTOM_SCENARIO) {
    const c = sim.customLayout;
    return c ? { index: i, title: c.title || 'Custom course', description: c.description || '' } : null;
  }
  const sc = Number.isInteger(i) && Array.isArray(sim.scenarios) ? sim.scenarios[i] : null;
  return sc ? { index: i, title: sc.title || '', description: sc.description || '' } : null;
}

/**
 * Chat lines for a scenario: "Scenario N · Title", then the description (one
 * line, whitespace collapsed) when it has one. [] without a scenario.
 */
export function scenarioChatLines(scenario) {
  if (!scenario || !scenario.title) return [];
  const head = Number.isInteger(scenario.index) ? `Scenario ${scenario.index} · ${scenario.title}` : `Scenario · ${scenario.title}`;
  const desc = String(scenario.description || '').replace(/\s+/g, ' ').trim();
  return desc ? [head, desc] : [head];
}
