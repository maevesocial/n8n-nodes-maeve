# Maeve Social for n8n

Community nodes for self-hosted n8n. Maeve connector access is limited to enabled workspaces during the pilot. Confirm access with support@maevesocial.com before installing. Installing the package does not enable API features or add it to n8n Cloud.

## Try it

1. In Settings → Community Nodes, install `n8n-nodes-maeve`. Choose **Maeve Social API** in Credentials and save a dedicated Maeve API key for one workspace. Use the smallest set of permissions you need. Anyone who can run this credential may be able to publish.
2. Import **examples/draft.json**. Select your credential, workspace and connected account. Run the example twice unchanged. Expect the same draft ID within Maeve's 24-hour retry window. Replace the example ID with a permanent row ID before connecting a data source. Keep the same step, ID, operation and inputs on retries. If you lose a response, check Maeve first. After the retry window, look up the original before trying again.
3. Import **examples/alert.json**. Run with the pinned sample to see an alert without contacting another service. The example prepares text only. Use the event ID to avoid sending the same alert twice. Select a credential and workspace, unpin and publish only when ready. Use a public n8n HTTPS address on port 443. The editor's live test listener is intentionally unavailable. Publishing connects the trigger. Unpublishing removes it.

## Actions

- **Create Draft** saves one post for review. No publishing job is created.
- **Schedule Post** creates a new post. Include a time zone, for example 2030-07-01T19:00:00+10:00.
- **Publish Now** requests immediate publishing. Acceptance does not confirm publication.
- **Get Content** looks up a post by ID. Keep the ID returned by each successful write.

Choose one connected account per write. Text-only drafts can be completed in Maeve. To publish a photo, video, carousel, story or reel, use existing Media Room IDs in order, separated by commas. Use the import steps below for public HTTPS files. Instagram and TikTok need suitable media to publish. Finish any platform-specific setup or approvals in Maeve.

## Events

Choose **Post Failed**, **Post Published** or **Post Could Not Be Confirmed**. For an uncertain result, check the network before taking any further action. Never automatically repost. A published post may have no public link. Use the Maeve link to inspect it.

Each published trigger consumes one of ten workspace slots. Unpublish before changing the key, workspace, event or n8n address. If a key is revoked or a trigger is disabled, ask a manager to remove the old entry in Maeve Settings → Webhooks before reconnecting. Keep callback links and credentials private.

The trigger derives a signing key from the credential and saved workflow, step and filters. It checks the original bytes, signature, event ID, five-minute clock window and configured scope. Keep clocks synchronized. A valid event can arrive more than once.

## Develop

Use Node.js 24. Run `npm ci --ignore-scripts`, `npm run build`, `npm run lint` and `npm test`. The tests use synthetic data in test/fixtures. Never point sample workflows at live accounts.

## Media imports

Use **Start Media Import** with a public HTTPS file, an optional folder ID and a stable source record ID. Keep the same step and input when retrying. A source URL may contain a secret. Keep it out of saved samples and execution logs.

Pass the import ID to **Get Imported Media** in the same workspace with the same key. Wait before checking again if the file is still processing. A failed import stops the workflow. Check the source and use a new record ID for a replacement. Map the returned mediaId into Media Room IDs and enable Require Media so an empty mapping stops the write. Keep the post step's own record ID stable on retries.

## Additional triggers

Choose a scheduled, rescheduled or unscheduled post, draft creation, media upload, account disconnection, incoming message or Auto DM email collection. [Example events](test/fixtures/domain-events.json) show the output. The matching API version is required. Use the event ID for deduplication and the content ID for calendar updates. Leave the account filter empty for media and for drafts without a single account. Inbox triggers send IDs only. An email collection does not establish marketing consent.
