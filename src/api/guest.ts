import { stateManager } from "../services/state";
import { loadScenario } from "../services/scenario";
import { joinLink } from "../services/whatsapp";
import { ApiError } from "./util";

/** What a guest's private page shows: their own messages, nothing about anyone else. */
export function guestView(token: string) {
  const state = stateManager.getState();
  const guest = stateManager.findGuestByToken(token);
  if (!state || !guest) throw new ApiError(404, "This link is no longer valid");
  const scenario = loadScenario(state.scenarioId);
  const character = scenario.characters.find((c) => c.id === guest.characterId);
  return {
    status: state.status,
    scenarioTitle: scenario.title,
    guestName: guest.guestName,
    characterName: character?.name,
    characterRole: character?.role,
    joinLink: joinLink(guest.token),
    inbox: guest.inbox,
  };
}
