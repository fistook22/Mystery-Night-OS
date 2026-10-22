# Mystery Night OS

Runs a live murder-mystery dinner from a laptop. The TV shows the story, each guest gets secret
messages on a private page on their phone, and you drive the night from a host dashboard.
Invites and character files go out from your own WhatsApp, written for you in advance.

| Page | Who opens it | Address |
|---|---|---|
| Host dashboard | You, on the laptop | `/host` |
| TV screen | The TV (laptop over HDMI, or a smart-TV browser) | `/screen` |
| Join page | Guests, by scanning the QR code on the TV | `/join` |
| Private page | Each guest, after typing their 4-digit code | `/g/<code>` |
| Demo | Anyone, no server state needed | `/demo` |

## Quick start

```bash
cp .env.example .env     # optional: add a Claude key for personal character files
./start.sh               # or: npm install && npm start
```

Open `http://localhost:3000/host`. Nothing else is required: no WhatsApp account setup, no tunnel.

`npm test` plays a full night of every scenario against a real server.

## Setting up a night

1. **The night**: choose the scenario.
2. **Guests**: name, character and phone for each friend. Phones can be typed any way (`050-…`, `+972…`).
   Make sure someone plays the murderer; the pre-flight check warns you if nobody does.
3. **Invite & brief**:
   - Press the invite's **WhatsApp ↗**. Your own WhatsApp opens with the invite to that friend already written,
     including their character and a secret 4-digit code. Press send.
   - When they answer, set their RSVP to **Coming**.
   - Press **Write character files** (Claude personalizes them if you added a key), then each guest's
     character file **WhatsApp ↗** a few days before the night.
4. **Pre-flight**: run it the afternoon before and again 30 minutes before guests arrive. Fix anything red.
5. **Start the night**, then press **Next event** as the story moves. **Wildcard** throws a plot twist on the TV.

Progress is saved to `data/state.json` after every change. If the laptop restarts, run `./start.sh` again
and the night continues where it stopped.

### On the night

- The laptop and the guests' phones must be on the same Wi-Fi.
- Connect the TV, open `/screen`, and click it once: that turns on full screen and sound and keeps it awake.
- Until you start, the TV shows a QR code. Each guest scans it, types the code from their invite, and taps
  **Turn on alerts** so their phone chimes, vibrates and stays awake when a secret message arrives.
- When someone gets a secret message, the TV shows "📱 Dana — check your phone".
- A late guest? Press **Show join QR on TV**. A guest whose page is closed? Their messages wait there, and the
  activity feed has an **Also send on WhatsApp ↗** button for each one.

## Voice calls (optional)

With Twilio credentials in `.env`, events that have a `callEvent` ring the guest's phone and read the script in a
Hebrew voice. Without them, the script arrives as a private message instead.

## Reaching pages from outside your Wi-Fi (optional)

If you set `PUBLIC_URL` to an address that reaches this laptop from the internet (for example
`cloudflared tunnel --url http://localhost:3000`), invites include a direct link to each guest's private page that works
from anywhere. Set `HOST_PIN` too, so only you can control the night.

## Writing a scenario

Scenarios are JSON files in `scenarios/`. They are checked when the server loads them, and a broken file is skipped
with an explanation in the terminal.

- `characters[].id` is referenced by `buzzEvents[].characterId`, `callEvent.characterId` and `resolution.murderer`.
- `buzzEvents` are the secret messages; they go to the private page of whoever plays that character.
- Mark the final event with `"isReveal": true`. The TV counts down, shows the murderer's name and
  `resolution.revealScript`, and every guest receives the solution.
- `triggerAfterMinutes` is minutes from the start of the night. With **Auto-advance** on, the event fires on its own
  at that time; events without it wait for the host.
- Screen event types: `news`, `announcement`, `audio`, `video`, `cctv`, `evidence`, `missing`, `social`, `newspaper`.
  For `newspaper`, split the body into two columns with `|`.
