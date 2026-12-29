# Maeve Social for n8n

Community nodes for self-hosted n8n. Use a workspace API key to create posts, manage media and receive events from Maeve Social. Webhooks are available on all plans and active trials. Cloud verification is pending.

## Try it

1. In Settings → Community Nodes, install `n8n-nodes-maeve`. Choose **Maeve Social API** in Credentials and save a dedicated Maeve API key for one workspace. Use the smallest set of permissions you need. Anyone who can run this credential may be able to publish.
2. Import **examples/draft.json**. Select your credential, workspace and connected account. Run the example twice unchanged. Expect the same draft ID within Maeve's 24-hour retry window. Replace the example ID with a permanent row ID before connecting a data source. Keep the same step, ID, operation and inputs on retries. If you lose a response, check Maeve first. After the retry window, look up the original before trying again.
3. Import **examples/alert.json**. Run with the pinned sample to see an alert without contacting another service. The example prepares text only. Use the event ID to avoid sending the same alert twice. Select a credential and workspace, unpin and publish only when ready. Use a public n8n HTTPS address on port 443. The editor's live test listener is intentionally unavailable. Publishing connects the trigger. Unpublishing removes it.

## Actions

Choose **Post**, **Media** or **Account** under **Resource**. New steps use node version 3. Find **Post Text** under **Additional Fields** for posts and **Folder ID** there for media imports and uploads. **Automation Label** is also in **Additional Fields** for steps that create records. Use the same label on every retry.

Saved steps on versions 1 and 2 keep their existing fields and retry keys. If you replace a step or manually change its node version, check the mappings before running it. A new step can have a different retry key.

### Create posts

- **Create Draft** saves one post for review. No publishing job is created.
- **Schedule** creates a new post. Include a time zone, for example 2030-07-01T19:00:00+10:00.
- **Publish Now** requests immediate publishing. Acceptance does not confirm publication.

Text-only drafts can be completed in Maeve. To publish a photo, video, carousel, story or reel, use existing Media Room IDs in order, separated by commas. Upload a file from an earlier step or import a public HTTPS file first. Instagram and TikTok need suitable media to publish. Finish any platform-specific setup or approvals in Maeve.

### Several accounts in one step (new)

Set **Post To** to **Several Accounts** and choose up to 25. The step checks every account, the media count and any required title before it sends the first post. It returns one result per account with an outcome of accepted, failed, unknown or not_sent, plus the post ID when there is one. If some accounts fail, the step stops and names the posts confirmed on this run. If the rate limit interrupts a replay, a previous run may already have saved posts the replay could not check. Set On Error to Continue to pass the results on instead. Run the step again with the same record ID to finish. Each account has its own retry key, the same one a single-account step uses, so saved posts are not created again within the 24-hour window. Platform settings work only when every chosen account is on the same platform.

### Change saved posts (new)

- **Add to Queue** gives a draft the next open slot, or the front of the queue. The result shows whether the account is active or paused, because a paused account takes posts and sends nothing until someone resumes it. When every slot in the next year is taken the draft stays a draft. An account with no time slots keeps the draft waiting until it gets some.
- **Reschedule** moves a scheduled post by its ID. Include a time zone. Fill in the expected current time to stop when the post has already been moved. The step also stops if someone edits the post while it runs.
- **Cancel Schedule** returns a scheduled or queued post to drafts. It never deletes a post or changes anything on a network. A post that goes out together with other accounts has to be changed in Maeve.
- **Update** changes the text, title, first comment or media of a draft or scheduled post. Fields you do not add stay as they are. If someone changes the post after this step reads it, the step stops. Check the post in Maeve before retrying a lost response.

### Look things up

- **Get** looks up a post by ID. Keep the ID returned by each successful write.
- **List** (new) returns one item per post. Filter by status and account, then set a limit or return all.
- **Get Analytics** (new) returns the latest stored results of a published post or `no_results_yet` if none have arrived.
- **Get Requirements** and **Get Platform Options** (new) show what an account accepts, such as post types, media limits and Pinterest boards.

### Upload a file (new)

**Upload File** sends a file from an earlier step to the Media Room. Enter the name of the input file field, usually data, and a permanent source record ID. Map the returned mediaId into **Media Room IDs**. Repeating the step within 24 hours with the same record ID and file returns the same media item, also after a lost response. A changed file needs a new record ID. The storage limits of your plan apply, and a refused file does not use up storage. An upload that never finishes expires on its own. The Maeve key is never sent to the storage service.

### Text or media

A new writing step has a **Media** field, set to **Media required**. It stops before creating a post when a mapped ID is missing, including one of several. Choose **Text only** for a post without media. If the previous step is a media import or upload, both modes block a failed or pending result, even with Continue On Fail enabled. Send intentional text-only posts on a separate branch.

Steps saved before this field existed stay on node version 1 with **Require Media** and work as before. An empty mapping there still creates a text-only post when Require Media is off. To get the new check, add the step again and keep its record IDs. A replacement step has its own identity, so do not rerun rows the old step already created.

## Events

Choose **Post Failed**, **Post Published** or **Post Could Not Be Confirmed**. For an uncertain result, check the network before taking any further action. Never automatically repost. A published post may have no public link. Use the Maeve link to inspect it.

Each published trigger consumes one of 20 workspace slots, shared with every other tool and with webhooks that are switched off. Unpublish before changing the key, workspace, event or n8n address. If a key is revoked or a trigger is disabled, ask a manager to remove the old entry in Maeve Settings → Webhooks before reconnecting. Keep callback links and credentials private.

The trigger derives a signing key from the credential and saved workflow, step and filters. It checks the original bytes, signature, event ID, five-minute clock window and configured scope. Keep clocks synchronized. Delivery can repeat or arrive out of order. Store the event ID before taking an action that must run once. When the current schedule matters, read the post again by ID. After activating a workflow, verify its subscription in Maeve Settings → Webhooks before sending the first event.

## Develop

Use Node.js 24. Run `npm ci --ignore-scripts`, `npm run build`, `npm run lint` and `npm test`. The tests use synthetic data in test/fixtures. Never point sample workflows at live accounts.

## Media imports

Use **Media → Start Import** with a public HTTPS file, an optional folder ID and a stable source record ID. Keep the same step and input when retrying. A source URL may contain a secret. Keep it out of saved samples and execution logs.

Pass the import ID to **Media → Get Import** in the same workspace with the same key. Wait before checking again if the file is still processing. A failed import stops the workflow. Check the source and use a new record ID for a replacement. Map the returned mediaId into Media Room IDs and choose **Media Required** so an empty mapping stops the write. Keep the post step's own record ID stable on retries.

## Additional triggers

Choose a scheduled, rescheduled or unscheduled post, draft creation, media upload, account disconnection, incoming message or Auto DM email collection. [Example events](test/fixtures/domain-events.json) show the output. The matching API version is required. Use the event ID for deduplication and the content ID for calendar updates. For events tied to one account, turn off **All Accounts** and select that account. Keep **All Accounts** on for drafts without a single account. Media uploads always use the workspace. Inbox triggers send IDs only. An email collection does not establish marketing consent.
