import { stateManager } from "../services/state";
import { loadScenario } from "../services/scenario";
import { ApiError } from "./util";

/** What a guest's private page shows: their own messages, nothing about anyone else. */
export function guestView(token: string) {
  const state = stateManager.getState();
  const guest = stateManager.findGuestByToken(token);
  if (!state || !guest) throw new ApiError(404, "הקישור הזה כבר לא פעיל");
  const scenario = loadScenario(state.scenarioId);
  const character = scenario.characters.find((c) => c.id === guest.characterId);
  return {
    status: state.status,
    scenarioTitle: scenario.title,
    guestName: guest.guestName,
    characterName: character?.name,
    characterRole: character?.role,
    inbox: guest.inbox,
  };
}

/** The join page: a 4-digit code from the invite leads to the guest's private page. */
export function joinByCode(code: string) {
  const guest = stateManager.findGuestByCode(code.trim());
  if (!guest) throw new ApiError(404, "הקוד לא נמצא. בדקו את ההזמנה ונסו שוב.");
  return { token: guest.token, guestName: guest.guestName };
}
