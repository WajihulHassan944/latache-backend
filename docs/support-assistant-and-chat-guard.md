# Support assistant and chat guard

- **Chat guard** (`src/modules/chat-guard`): blocks phone numbers (digits or words), emails, messaging apps, outside links and @handles, bank details, asking for or offering a contact, and off-platform deals in customer–Tasker chat. Google Maps links and GPS positions in or around Morocco are allowed; text inside such a link is still checked. Runs on fixed rules, so it works without Gemini. Unclear messages are delivered and then checked by Gemini, which can only flag them for admins.
- **Support assistant** (`src/modules/assistant`): answers from published help articles and the user's own bookings and tickets. It cannot change anything. It hands over to the existing support ticket queue when the user asks for a person, for urgent matters, and whenever Gemini is off, failing or over budget.
- **Ticket AI** (`src/modules/support/ticket-ai.service.ts`): sorts each new ticket (summary, next step, mood, language), fills in a missing category and may raise the priority. Agents can ask for a reply draft or a translation. It never answers a user by itself and never reads internal notes for a draft.
- **Reply deadlines** (`src/modules/support/support-sla.util.ts`): first reply within 1 h (urgent), 4 h (high), 24 h (normal), 48 h (low); solved within 24 h, 48 h, 5 days, 7 days. The clock stops while waiting for the user (that time is added to the deadline, `slaStartAt`) and restarts when a ticket is reopened. The team is notified once per missed urgent or high ticket.

Not covered by the guard: booking notes, reviews, profile text, and numbers inside images.

Tests against a real database: `npm run test:e2e -- support-ai`, with `DATABASE_URL` pointing at an empty, migrated test database (never a shared one: the test changes and deletes rows).

## Going live

1. Enable the Vertex AI API (`aiplatform.googleapis.com`) in the Google Cloud project.
2. Give the VM's service account the Vertex AI User role (or a role that includes it) and give the VM the `cloud-platform` access scope. Changing the scope needs the VM stopped and started, so the API is down for a short time. `scripts/enable-gemini-access.sh` does this step.
3. Set the variables below and run `npm run prisma:migrate:deploy`.
4. Restart the API, publish help articles (`npx tsx scripts/import-assistant-articles.ts` copies the existing FAQ), then call `POST /admin/assistant/articles/reindex` once.
5. Set a billing alert in Google Cloud as well: the limit below is this app's own estimate, not Google's bill.

No API key is needed; the app uses the VM's service account.

| Variable | Default | |
| --- | --- | --- |
| `GEMINI_ENABLED` | `false` | |
| `GEMINI_PROJECT_ID` | | required when enabled |
| `GEMINI_MODEL`, `GEMINI_LOCATION` | `gemini-3.1-flash-lite`, `global` | |
| `GEMINI_EMBEDDING_MODEL`, `GEMINI_EMBEDDING_LOCATION` | `gemini-embedding-001`, `us-central1` | reindex after changing the model |
| `GEMINI_MONTHLY_BUDGET_USD` | `20` | for the whole app, per UTC month |
| `GEMINI_INPUT_PRICE_PER_MILLION`, `GEMINI_OUTPUT_PRICE_PER_MILLION` | `0.25`, `1.5` | update together with the model |
| `GEMINI_TIMEOUT_MS`, `GEMINI_GUARD_TIMEOUT_MS` | `20000`, `5000` | |
| `ASSISTANT_DAILY_MESSAGE_LIMIT` | `30` | per user |
| `CHAT_GUARD_ENABLED` | `true` | |
| `CHAT_GUARD_STRIKE_LIMIT`, `CHAT_GUARD_STRIKE_WINDOW_HOURS` | `3`, `24` | |

Requests already running when the limit is reached still finish, so spending can end slightly above it.

## API (all paths under `/api`)

| Method | Path | Who |
| --- | --- | --- |
| GET | `/support/assistant/capabilities` | customer, tasker |
| POST | `/support/assistant/sessions` | customer, tasker |
| GET | `/support/assistant/sessions/:id` | customer, tasker |
| POST | `/support/assistant/sessions/:id/messages` | customer, tasker |
| POST | `/support/assistant/sessions/:id/human` | customer, tasker |
| POST | `/support/assistant/sessions/:id/messages/:messageId/feedback` | customer, tasker |
| GET, POST, PUT, DELETE | `/admin/assistant/articles` | content.read / content.manage |
| POST | `/admin/assistant/articles/reindex` | content.manage |
| GET | `/admin/assistant/usage` | support.read |
| GET | `/admin/assistant/insights?days=7\|30\|90` | support.read |
| POST | `/admin/support/:id/ai/summary`, `/admin/support/:id/ai/draft` | support.manage |
| POST | `/admin/support/:id/ai/translate/:messageId` | support.read |
| GET, POST, PUT, DELETE | `/admin/support-replies` | support.read / support.manage |
| GET, PATCH | `/admin/chat-guard/events` | conversations.read (review also needs support.manage) |

## For the frontend

- `CHAT_CONTACT_SHARING_BLOCKED` (422, with `attemptsLeft`): the message was not sent.
- `CHAT_RESTRICTED` (403): sending is paused after repeated blocked messages, unless a job is under way.
- `ASSISTANT_HANDED_OVER` (409, with `ticketId`): open the support ticket.
- An answer carries `bookings` (cards), `sources` (article titles) and `followUps` (next questions).
- `SUPPORT_AI_UNAVAILABLE` (503): the desk works on without AI.
- When `suggestHuman` is true, show a "talk to a person" button.
- The other person's phone number is now an empty string in conversation, booking and task responses.
