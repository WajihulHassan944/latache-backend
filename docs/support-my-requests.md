# "My Requests" support system: database and API

This is what runs today, before the AI chat. Code: `src/modules/support/`. Models: `prisma/schema.prisma` (`SupportTicket`, `SupportTicketMessage`).

There is no AI and no automated message scanning in it yet. Every reply comes from an admin.

## How a request works

1. A signed-in Customer or Tasker opens a ticket or a live chat.
2. Admins with `support.read` see it; those with `support.manage` can reply, assign, escalate and resolve it.
3. After it is resolved, the user can leave a 1-5 score, close it or reopen it.

A user can only open their own requests. Any other ID returns 404.

## Database

### SupportTickets (one row per request)

| Column | Type | Notes |
| --- | --- | --- |
| id | int, primary key | |
| userId | int, required | -> Users. A user with tickets can't be hard-deleted by the database |
| requesterRole | varchar(32) | `customer` (default) or `tasker` |
| clientRequestId | varchar(80) | Sent by the app so a retry doesn't create a second ticket |
| channel | varchar(32) | `ticket` (default), `live_chat` |
| subject | varchar(200), required | |
| category | varchar(64), required | `booking`, `payment`, `technical`, `profile`, `account`, `verification`, `elite`, `appeal`, `other` |
| priority | varchar(16) | `low`, `normal` (default), `high`, `urgent` |
| status | varchar(32) | `open` (default), `waiting`, `in_progress`, `escalated`, `resolved`, `closed` |
| description | text | |
| attachments | jsonb | Up to 5 files |
| bookingId | int | -> Bookings, cleared if the booking is deleted |
| referenceType, referenceId | varchar(64), varchar(120) | Users can link a `payment_transaction` or `tasker_withdrawal` they own |
| assignedAdminId | int | -> Users, cleared if the admin is deleted |
| firstResponseAt, waitingSince | timestamptz | Response-time tracking |
| escalatedAt, escalationReason | timestamptz, varchar(1000) | |
| resolvedAt, resolutionSummary, closedAt | timestamptz, text, timestamptz | |
| reopenedCount | int | Default 0 |
| satisfactionScore, feedbackComment, feedbackAt | int, varchar(1000), timestamptz | |
| lastMessageAt, createdAt, updatedAt | timestamptz | |

Unique: (`userId`, `requesterRole`, `clientRequestId`).
Indexes cover user, role, assignee, channel, priority, booking and reference lookups.

### SupportTicketMessages (the conversation)

| Column | Type | Notes |
| --- | --- | --- |
| id | varchar(40), primary key | |
| ticketId | int, required | -> SupportTickets, deleted with the ticket |
| senderId | int, required | -> Users |
| clientMessageId | varchar(80) | Sent by the app so a retry doesn't post twice |
| senderRole | varchar(32), required | |
| body | text | Up to 5000 characters |
| attachments | jsonb | Up to 5 files |
| isInternalNote | boolean | `true` = admins only, never sent to the user |
| readAt | timestamptz | |
| createdAt | timestamptz | |

Unique: (`senderId`, `ticketId`, `clientMessageId`).

Attachments: JPEG, PNG, WebP or PDF.

## API

Base URL: `https://api.xn--latche-yta.com/api`

### User (signed-in Customer or Tasker)

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/support/tickets/capabilities` | Limits and supported features |
| POST | `/support/tickets` | Open a ticket or live chat. Required: `subject`, `category`, `description` |
| GET | `/support/tickets` | List own requests. Filters: `channel`, `status`, `page`, `limit` |
| GET | `/support/tickets/unread-count` | Unread replies |
| GET | `/support/tickets/:id` | One request with its booking or payment |
| GET | `/support/tickets/:id/messages` | Conversation. Use `cursor` for paging |
| POST | `/support/tickets/:id/messages` | Reply: `body` and/or `attachments` |
| POST | `/support/tickets/:id/read` | Mark replies as read |
| POST | `/support/tickets/:id/actions` | `close` or `reopen` |
| POST | `/support/tickets/:id/feedback` | `score` 1-5, optional `comment` |

### Suspended accounts (no session; email and password in the body, 5 per minute)

| Method | Path | What it does |
| --- | --- | --- |
| POST | `/support/appeals` | File an appeal |
| POST | `/support/appeals/status` | Check an appeal |

### Admin

| Method | Path | Permission | What it does |
| --- | --- | --- | --- |
| GET | `/admin/support` | support.read | Queue and reports. Filters: `view`, `status`, `priority`, `category`, `assignedAdminId`, `search`, `from`, `to`; `format=csv` exports |
| GET | `/admin/support/:id` | support.read | Full case |
| GET | `/admin/support/:id/messages` | support.read | Conversation including internal notes |
| POST | `/admin/support/:id/messages` | support.manage | Reply or add an internal note |
| POST | `/admin/support/:id/read` | support.read | Mark user replies as read |
| POST | `/admin/support/:id/actions` | support.manage | `assign`, `unassign`, `start`, `wait`, `set_priority`, `escalate`, `resolve`, `close`, `reopen` |
| GET | `/admin/support/disputes/:disputeId/threads` | support.read | Support threads for a dispute |
| POST | `/admin/support/disputes/:disputeId/messages` | support.manage | Message the customer, the Tasker or both |

## For the AI chat

- **Labelling AI replies:** `senderId` is required and points at a user, and nothing marks a message as written by AI. That needs a system user or a new column.
- **Handing over to a person:** `live_chat`, `escalate` and `assign` already cover this.
- **Drafts and summaries for staff:** `isInternalNote` can hold them without the user seeing them.
- **Guests:** these endpoints need a login, so an AI chat for visitors needs its own storage.
