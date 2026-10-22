# Mystery Night OS

Runs a live murder-mystery dinner from a laptop. The TV shows the story, each guest gets secret
clues on WhatsApp (and on a private web page), and you drive the night from a host dashboard.

| Page | Who opens it | Address |
|---|---|---|
| Host dashboard | You, on the laptop or your phone | `/host` |
| TV screen | The TV (laptop over HDMI, or a smart-TV browser) | `/screen` |
| Private page | Each guest, from the link in their invite | `/g/<code>` |
| Demo | Anyone, no server state needed | `/demo` |

## Quick start

```bash
cp .env.example .env     # fill in what you have; everything is optional
./start.sh               # or: npm install && npm start
```

Open `http://localhost:3000/host`. With nothing in `.env` it runs in **mock mode**: WhatsApp messages and
calls are printed in the terminal and still appear on each guest's private page. That is enough to
rehearse the whole night.

`npm test` plays a full night of every scenario against a real server in mock mode.

## Setting up a night

1. **The night**: choose the scenario.
2. **Guests**: name, character and phone for each friend. Phones can be typed any way (`050-…`, `+972…`).
   Make sure someone plays the murderer; the pre-flight check warns you if nobody does.
3. **Invite & brief**: press **Copy invite** for each guest and send it from your own WhatsApp.
   The invite contains a tap-to-join link to the game's WhatsApp number and the guest's private page.
   When a guest taps the link and sends the pre-filled message, they are confirmed and their character file
   is sent to them automatically.
4. **Pre-flight**: run it the afternoon before and again 30 minutes before guests arrive. Fix anything red.
5. **Start the night**, then press **Next event** as the story moves. **Wildcard** throws a plot twist on the TV.

Progress is saved to `data/state.json` after every change. If the laptop restarts, run `./start.sh` again
and the night continues where it stopped.

### On the night

- Connect the TV, open `/screen`, and click it once: that turns on full screen and sound and keeps it awake.
- WhatsApp only lets the game send free messages to someone who wrote to it in the last 24 hours. When guests
  arrive, ask everyone to tap their join link once more. The dashboard shows who is connected.
- Every private clue also lands on the guest's private page, so a WhatsApp failure never loses a clue.

## Connecting WhatsApp

You need a Meta developer app with the WhatsApp product, and a phone number for the game. Meta's test number
works for a first try, but it can only message up to 5 numbers that you register in the app.

1. In [Meta for Developers](https://developers.facebook.com/apps), create an app of type **Business** and add **WhatsApp**.
2. From **WhatsApp > API Setup**, copy the **Phone number ID** into `WHATSAPP_PHONE_ID`, and the number itself
   (digits only, like `972501234567`) into `WHATSAPP_DISPLAY_NUMBER`.
3. Create a permanent token: **Business Settings > Users > System users**, add a system user, assign the app with
   full control, and generate a token with `whatsapp_business_messaging` and `whatsapp_business_management`.
   Put it in `WHATSAPP_TOKEN`. (The temporary token on the API Setup page expires after 24 hours.)
4. Copy the **App secret** (App settings > Basic) into `WHATSAPP_APP_SECRET`, and choose any string for `WHATSAPP_VERIFY_TOKEN`.
5. Expose the laptop with a tunnel (next section) and set `PUBLIC_URL`.
6. In **WhatsApp > Configuration > Webhook**, set the callback URL to `<PUBLIC_URL>/api/webhook/whatsapp`, paste the
   same verify token, and subscribe to the **messages** field.
7. Restart the server, run the pre-flight check, and press **Send me a test WhatsApp**.

### Invite template (optional)

Without a template the game can't message a guest first, which is why invites are sent from your own phone.
If you want the dashboard's **Send invites** button to work, submit a template in **WhatsApp Manager > Message
templates** (category *Marketing*, language *Hebrew*), then set `WHATSAPP_INVITE_TEMPLATE` to its name.
The body must use exactly these three variables, in this order:

```
שלום {{1}}, הוזמנת לערב תעלומה "{{3}}". הדמות שלך: {{2}}.
השב/י כן כדי לאשר ולקבל את קובץ הדמות שלך.
```

`{{1}}` is the guest's name, `{{2}}` the character, `{{3}}` the scenario title. Approval usually takes from a few
minutes to a day.

## Making the laptop reachable (tunnel)

WhatsApp has to reach the laptop over https. The simplest free option is a Cloudflare quick tunnel:

```bash
cloudflared tunnel --url http://localhost:3000
```

It prints an address like `https://something.trycloudflare.com`. Put it in `PUBLIC_URL`, update the webhook URL in
Meta, and restart. A quick tunnel gets a new address every time it starts, so start it before you send invites and
keep it running until the party is over (or set up a named tunnel for a fixed address). Set `HOST_PIN` before exposing
the server.

## Voice calls (optional)

With Twilio credentials, events that have a `callEvent` ring the guest's phone and read the script in a Hebrew voice.
Without them, the script is sent as a private message instead.

## Writing a scenario

Scenarios are JSON files in `scenarios/`. They are checked when the server loads them, and a broken file is skipped
with an explanation in the terminal.

- `characters[].id` is referenced by `buzzEvents[].characterId`, `callEvent.characterId` and `resolution.murderer`.
- Mark the final event with `"isReveal": true`. The TV counts down, shows the murderer's name and
  `resolution.revealScript`, and every guest receives the solution.
- `triggerAfterMinutes` is minutes from the start of the night. With **Auto-advance** on, the event fires on its own
  at that time; events without it wait for the host.
- Screen event types: `news`, `announcement`, `audio`, `video`, `cctv`, `evidence`, `missing`, `social`, `newspaper`.
  For `newspaper`, split the body into two columns with `|`.
