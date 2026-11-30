# Foodie WhatsApp Bot

This project is a starter WhatsApp Business API bot for the Foodie concept.

## What it does

- Receives WhatsApp messages through a webhook
- Sends simple food recommendations based on the user’s mood
- Can be extended into a full meal recommendation and vendor discovery experience

## Setup

1. Copy .env.example to .env
2. Fill in your Meta WhatsApp Cloud API credentials
3. Install dependencies:
   ```bash
   npm install
   ```
4. Install the Playwright Chromium runtime used for server-rendered receipts:
   ```bash
   npx playwright install chromium
   ```
   If Chromium is installed elsewhere, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`
   to its executable path.
5. Start the server:
   ```bash
   npm start
   ```

To verify Chromium can launch, run this from the project folder:

```bash
node -e "const {chromium}=require('playwright'); (async()=>{const browser=await chromium.launch(); console.log('Chromium works'); await browser.close();})().catch(error=>{console.error(error); process.exit(1);})"
```

## Deploying on Render

The repository's `Dockerfile` uses the official Playwright image matching the
Playwright version in `package-lock.json`. It includes Chromium and the Linux
libraries Chromium needs, so Render does not need to download or set them up
separately.

When creating the Render web service, select **Docker** as the environment,
use this repository, and set the Dockerfile path to `./Dockerfile`. The
Dockerfile installs production dependencies and starts the app with `npm
start`. Do not put secret values in the Dockerfile.

If the current Render service uses the Node environment, create and test a
Docker-based service before directing Paystack and WhatsApp webhooks to it.
Copy the current service's environment variables into the new service's
Environment settings, and set `PUBLIC_URL` to the new service's public HTTPS
address. Keep the existing service active until the new one has been checked.

## Admin dashboard access

Set `ADMIN_USERNAME` and `ADMIN_PASSWORD` for the advanced admin login. To give
the team access only to vendor and driver registration, also set
`ADMIN_TEAM_USERNAME` and `ADMIN_TEAM_PASSWORD` to a different username and
password. Team accounts can use the registration forms but cannot view dashboard
statistics, orders, registered vendor/driver lists, or charts. Restart the
server after changing these values.

## Webhook configuration

Configure your Meta app webhook to point to:

- Callback URL: https://your-domain.com/webhook
- Verify Token: the value in VERIFY_TOKEN

## Live delivery tracking

After a driver accepts an order, Foodie sends the customer a private tracking
link and the driver a separate location-sharing link. The customer sees an
order-status sheet with a button to reveal the live map. The driver must open
their link on a phone, allow location access, and keep the page open while
delivering. Browser GPS requires the deployed site to use HTTPS.

Before enabling tracking on an existing Supabase database, apply
`migrations/002_delivery_tracking.sql` and
`migrations/003_delivery_confirmation_code.sql` in the Supabase SQL editor.
Apply `migrations/004_vendor_order_notifications.sql` as well so failed vendor
WhatsApp notifications can be retried safely when Paystack resends its webhook.
Apply `migrations/005_order_receipts.sql` to add private receipt storage and
the receipt URL fields. The customer tracking link uses its existing access
token to retrieve the stored PNG.
The tracking table stores only hashed access tokens and the latest rider
location; row-level security is enabled, and the server accesses it using the
service-role key.

After Paystack confirms payment, the customer receives a six-digit delivery
confirmation code by WhatsApp. After tapping **Delivered** in WhatsApp, the
rider can enter that code in the same chat to complete the order. The rider
tracking page also supports code entry. Only a hash of the code is stored, and
five incorrect entries lock code checks for that order.

Set `GEOAPIFY_API_KEY` in the server environment to enable address geocoding
and road directions. Keep this key server-side; it is not sent to the browser.
The tracking pages use OpenStreetMap tiles with attribution as the basemap.
`PUBLIC_URL` must be the public HTTPS URL of the deployed app so WhatsApp can
open the rider and customer links.

Tracking updates are polled every five seconds. Location sharing is accepted
only for the assigned rider and only while the order is assigned or picked up;
direction routing to the customer becomes available after pickup and stops when
the order is delivered or cancelled.

## Voice notes

Users can send voice notes as orders. The bot downloads the WhatsApp audio,
transcribes it with OpenAI Whisper, and sends the transcript through the normal
ordering flow. Add these variables to `.env` to enable it:

```text
OPENAI_API_KEY=your-openai-api-key
OPENAI_TRANSCRIPTION_MODEL=gpt-4o-mini-transcribe
```

If `OPENAI_API_KEY` is missing, text ordering continues to work and voice notes
receive a configuration message instead.

## Next steps

- Add a multi-step conversation flow
- Connect restaurant/vendor data
- Add location-based suggestions for Enugu
- Add meal planning and health goal logic
