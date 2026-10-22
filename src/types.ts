export type DeliveryChannel = "screen" | "whatsapp" | "call";

// setup: guests entered, invites/briefings going out, night not started yet
export type GameStatus = "setup" | "active" | "paused" | "ended";

export interface Character {
  id: string;
  name: string;
  role: string;
  motive: string;
  alibi: string;
  secrets: string[];
  instructions: string;
}

export interface ScreenEvent {
  type: "video" | "news" | "audio" | "announcement" | "cctv" | "evidence" | "missing" | "social" | "newspaper" | "reveal";
  title: string;
  body: string;
  mediaUrl?: string;
  duration?: number;
  // cctv fields
  cameraId?: string;
  location?: string;
  // evidence / reveal fields
  caseNo?: string;
  suspect?: string;
  // missing poster fields
  emoji?: string;
  sub?: string;
  contact?: string;
  reward?: string;
  // social media fields
  platform?: "facebook" | "instagram" | "twitter";
  username?: string;
  avatar?: string;
  postTime?: string;
  likes?: number;
  comments?: number;
  shares?: number;
  // newspaper fields
  masthead?: string;
  tagline?: string;
  subheadline?: string;
  dateline?: string;
  date?: string;
  edition?: string;
}

export interface BuzzEvent {
  characterId: string;
  message: string;
  isSecret?: boolean;
}

export interface CallEvent {
  characterId: string;
  callerName: string;
  script: string;
}

export interface TimelineEvent {
  id: string;
  order: number;
  label: string;
  triggerAfterMinutes?: number;
  channels: DeliveryChannel[];
  /** The final event: shows the murderer and ends the night. */
  isReveal?: boolean;
  screenEvent?: ScreenEvent;
  buzzEvents?: BuzzEvent[];
  callEvent?: CallEvent;
}

export interface Scenario {
  id: string;
  title: string;
  genre: string;
  minPlayers: number;
  maxPlayers: number;
  difficulty: "easy" | "medium" | "hard";
  durationMinutes: number;
  synopsis: string;
  characters: Character[];
  timeline: TimelineEvent[];
  resolution: {
    murderer: string;
    explanation: string;
    revealScript: string;
  };
}

export type InviteStatus = "not_sent" | "sent" | "failed" | "confirmed" | "declined";

export interface InboxMessage {
  at: string;
  kind: "invite" | "briefing" | "buzz" | "reveal" | "system";
  text: string;
  /** How it reached the guest: WhatsApp, or only the private web page. */
  delivered: "whatsapp" | "page" | "failed";
}

export interface GuestAssignment {
  guestName: string;
  characterId: string;
  /** Digits only, international format without "+", e.g. 972501234567. */
  phone: string;
  /** Secret for the guest's private page (/g/<token>) and WhatsApp join code. */
  token: string;
  inviteStatus: InviteStatus;
  briefingSent: boolean;
  /** Last time the guest messaged us; WhatsApp allows free text for 24h after it. */
  lastInboundAt?: string;
  lastError?: string;
  inbox: InboxMessage[];
}

export interface ActivityEntry {
  at: string;
  level: "info" | "warn" | "error";
  kind: "screen" | "buzz" | "call" | "inbound" | "system" | "wildcard";
  title: string;
  detail?: string;
}

export interface GameState {
  sessionId: string;
  scenarioId: string;
  status: GameStatus;
  createdAt: string;
  startedAt?: string;
  pausedAt?: string;
  /** Total time spent paused, so the elapsed clock and auto-timers skip it. */
  pausedMs: number;
  currentEventIndex: number;
  /** Night clock (pause-free ms) when the current event fired, for auto-advance. */
  currentEventElapsedMs?: number;
  autoAdvance: boolean;
  guests: GuestAssignment[];
  completedEventIds: string[];
  wildcardCount: number;
  /** Pre-generated wildcard twists, used before generating live. */
  wildcardPool: Array<{ title: string; body: string }>;
  /** What the TV should be showing, replayed when it reconnects. */
  lastScreenEvent?: ScreenEvent;
  hostPhone?: string;
  activity: ActivityEntry[];
}

export type SSERole = "host" | "screen" | "guest";

export interface SSEMessage {
  type: "state" | "event_fired" | "screen_update" | "buzz" | "call" | "activity" | "inbox" | "error";
  payload: unknown;
  timestamp: string;
}
