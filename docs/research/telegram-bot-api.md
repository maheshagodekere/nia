# Telegram Bot API Research: Transport, Live Status Updates, Rate Limits, and Recall Constraints

**Ticket:** [#2](https://github.com/maheshagodekere/nia/issues/2)  
**Scope:** Official Telegram Bot API mechanics, constraints, and engineering recommendations for Nia's single-user **Bookmark** **Capability** running on a home Ubuntu PC behind NAT/firewall.

---

## Executive Summary

| Area | Recommendation for Nia | Key Official Constraint |
| :--- | :--- | :--- |
| **Transport** | **Long-polling (`getUpdates`)** (`timeout=30–50`, explicit `allowed_updates`, startup `deleteWebhook(drop_pending_updates=false)`) | Mutually exclusive with webhooks (`409 Conflict`); both retain unacknowledged updates for **24 hours**; webhooks require public IPv4 + TLS on ports `443`/`80`/`88`/`8443`. |
| **Live Capture status** | **`sendMessage` + `editMessageText`** in place (1 reply anchored via `reply_parameters` per **Capture**) | `sendMessageDraft` (Bot API 9.3/9.5) is ephemeral and clients may overwrite concurrent drafts in one chat; `setMessageReaction` is limited to 1 fixed emoji; `sendChatAction` lasts ≤ 5s. |
| **Rapid-fire forwarding (5–15 URLs)** | **Per-chat outbound pacer (~1 req/s) + latest-wins edit coalescing + worker concurrency cap (2–3)** | Single-chat guideline is **≤ 1 msg/sec** (short bursts tolerated, sustained bursts trigger `429 Too Many Requests` with `parameters.retry_after`). |
| **Formatting & recall** | **`parse_mode: "HTML"`**, compact numeric `callback_data`, UTF-16 entity slicing across `entities`, `caption_entities`, and `reply_markup` | Text limit **4096 chars** (captions **1024**); `callback_data` **1–64 UTF-8 bytes**; `MessageEntity` `offset`/`length` in **UTF-16 code units**. |

---

## 1. Connectivity on a Home Ubuntu PC: Long-Polling (`getUpdates`) vs. Webhooks (`setWebhook`)

Telegram provides two **mutually exclusive** mechanisms for receiving updates: `getUpdates` (pull / long-polling) and `setWebhook` (push over HTTPS) ([Bot API — Getting updates](https://core.telegram.org/bots/api#getting-updates)). Calling `getUpdates` while a webhook is active fails with HTTP `409 Conflict`; you must clear the webhook via `deleteWebhook` first ([Bot API — `getUpdates`](https://core.telegram.org/bots/api#getupdates), [`deleteWebhook`](https://core.telegram.org/bots/api#deletewebhook)).

### Side-by-Side Comparison

| Dimension | Long-Polling (`getUpdates`) | Webhooks (`setWebhook`) |
| :--- | :--- | :--- |
| **Home PC behind NAT/firewall** | **Outbound HTTPS only** (`api.telegram.org:443`). Zero port forwarding, zero inbound firewall rules, zero public IP or tunnel needed. | Requires a publicly reachable **IPv4** endpoint (IPv6 is not supported for webhooks) on ports **`443`, `80`, `88`, or `8443`**, valid TLS (trusted CA or uploaded self-signed cert via `certificate`), and inbound access from Telegram subnets `149.154.160.0/20` and `91.108.4.0/22` — or an always-on reverse tunnel ([Marvin's Marvellous Guide to All Things Webhook](https://core.telegram.org/bots/webhooks), [Bot API — `setWebhook`](https://core.telegram.org/bots/api#setwebhook)). |
| **Security surface** | No exposed HTTP listener. Only outbound TLS to Telegram. | Public HTTPS listener must validate `X-Telegram-Bot-Api-Secret-Token` (`secret_token`, 1–256 chars `[A-Za-z0-9_-]`) and handle TLS renewal ([Bot API — `setWebhook`](https://core.telegram.org/bots/api#setwebhook)). |
| **Latency (single user)** | **Sub-second (effectively push-like)** when `timeout` > 0 (e.g., `timeout=30`–`50` seconds): Telegram holds the connection open and responds immediately when an update arrives ([Bot API — `getUpdates`](https://core.telegram.org/bots/api#getupdates)). | Sub-second push per update, up to `max_connections` (1–100, default 40) concurrent HTTPS connections ([Bot API — `setWebhook`](https://core.telegram.org/bots/api#setwebhook)). |
| **Missed-update retention** | **Up to 24 hours** on Telegram servers for unconfirmed updates ([Bot API — `getUpdates`](https://core.telegram.org/bots/api#getupdates)). | **Up to 24 hours** on Telegram servers while the endpoint is unreachable/failing; queue depth visible via `getWebhookInfo` (`pending_update_count`, `last_error_date`, `last_error_message`) ([Bot API — `WebhookInfo`](https://core.telegram.org/bots/api#webhookinfo)). |
| **Restart recovery & ack semantics** | An update is confirmed **only** when a subsequent `getUpdates` call passes `offset = max(update_id) + 1`. Passing `offset` acknowledges all updates with `update_id < offset` ([Bot API — `getUpdates`](https://core.telegram.org/bots/api#getupdates)). | Telegram retries failed/non-2xx deliveries with backoff; if the handler returns 200 before persisting locally, a crash loses the update. |
| **Operational failure modes** | Only **one** poller may run per bot token; a second concurrent `getUpdates` call terminates the first with `409 Conflict: terminated by other getUpdates request`. | DNS/DDNS drift, ISP CGNAT, TLS expiry, tunnel disconnects, or slow handlers timing out webhook delivery. |

### Recommendations for Nia

1. **Use `getUpdates` long-polling.** For a single-user bot on a home Ubuntu PC behind NAT, long-polling eliminates all public ingress, TLS, DDNS, and tunnel complexity with identical human-perceived latency and identical 24-hour outage retention.
2. **Startup hygiene:**
   - Call `deleteWebhook(drop_pending_updates=false)` once on startup so a stale webhook never causes `409 Conflict`, while preserving any updates queued during downtime ([Bot API — `deleteWebhook`](https://core.telegram.org/bots/api#deletewebhook)).
   - Pass explicit `allowed_updates` (e.g., `["message", "callback_query"]`), `limit=100` (allowed range `1–100`, default `100`), and `timeout=30`–`50` ([Bot API — `getUpdates`](https://core.telegram.org/bots/api#getupdates)).
3. **Crash-safe restart recovery:**
   - Persist incoming **Captures** to Nia's local database **before** advancing `offset = update_id + 1` on the next `getUpdates` call (and persist `last_update_id` locally as an extra guard).
   - Deduplicate incoming messages by `(chat_id, message_id)` so if Nia crashes after persisting a **Capture** but before the next `getUpdates(offset=...)` reaches Telegram, the re-delivered update is safely ignored.
4. **Prevent duplicate pollers (`409 Conflict`):** Run Nia as a single supervised instance (e.g., `systemd` service with restart backoff) and use a separate `@BotFather` token for local development/testing.

---

## 2. Live One-Word Status Updates (`Queued` → `Fetching` → `Summarizing` → `Tagging` → `Saving` → Final Bookmark Card)

### Comparison of Official Bot API Primitives

| Primitive | Official Behavior & Constraints | Fit for Nia's Capture Lifecycle |
| :--- | :--- | :--- |
| **`sendMessage` + `editMessageText`** ([`sendMessage`](https://core.telegram.org/bots/api#sendmessage), [`editMessageText`](https://core.telegram.org/bots/api#editmessagetext)) | Bot sends a reply message anchored to the user's forwarded message via `reply_parameters: { message_id }` ([`ReplyParameters`](https://core.telegram.org/bots/api#replyparameters)), then edits that `message_id` in place (`text` 1–4096 chars) through each **Capture** stage and finally into the completed **Bookmark** card with optional `InlineKeyboardMarkup`. Bots can edit their own regular text messages in private chats without the 48-hour restriction that applies to `deleteMessage` ([`deleteMessage`](https://core.telegram.org/bots/api#deletemessage)) or Telegram Business messages not sent by the bot. | **Best fit (Recommended).** Supports **arbitrary concurrent Captures** (each forwarded URL has its own anchored status reply that transforms cleanly into its final **Bookmark** card), shows exact textual stages, and leaves zero clutter behind. |
| **`sendMessageDraft`** ([`sendMessageDraft`](https://core.telegram.org/bots/api#sendmessagedraft), [Bot API Changelog](https://core.telegram.org/bots/api-changelog)) | Introduced in **Bot API 9.3** (Dec 2025) and expanded to **all bots in Bot API 9.5** (Mar 2026) for real-time streaming of partial text in private chats. Requires `chat_id` and a **non-zero** `draft_id`; sequential calls with the same `draft_id` animate smoothly (`text` 0–4096 chars; empty string displays a native "Thinking…" placeholder; optional `can_stop`/`keep_on_stop`). **Ephemeral** (~30s preview); requires a final `sendMessage` to persist. **Critical limitation:** Telegram explicitly notes that not all clients support rendering multiple concurrent drafts with different `draft_id`s in the same chat/topic—some clients overwrite or share draft state. | **Not suitable for Capture status.** Fails cleanly on rapid-fire multi-URL forwarding (concurrent drafts collide/overwrite on clients), cannot remain anchored as distinct per-URL replies, and still requires a separate `sendMessage` on completion. *(Better reserved for a future conversational Capability streaming single-turn LLM prose.)* |
| **`setMessageReaction`** ([`setMessageReaction`](https://core.telegram.org/bots/api#setmessagereaction), [`ReactionTypeEmoji`](https://core.telegram.org/bots/api#reactiontypeemoji)) | Attaches an emoji reaction directly onto the user's message (clearable with `reaction: []`). Bots are limited to **1 reaction per message** and must pick from Telegram's fixed standard `ReactionTypeEmoji` allowlist (e.g., `👀`, `⚡`, `✍`, `👍`, `👎`; arbitrary emojis like `⏳` or `🔄` are rejected; paid reactions are disallowed for bots). | **Insufficient alone; optional lightweight supplement.** Cannot render textual stages (`Queued` / `Fetching` / `Summarizing` / `Tagging` / `Saving`). Could optionally be used as a zero-bubble acknowledgement (`👀`) if Nia ever wants to defer creating a reply bubble. |
| **`sendChatAction`** ([`sendChatAction`](https://core.telegram.org/bots/api#sendchataction)) | Broadcasts a chat-header indicator (`typing`, `upload_document`, etc.) for **5 seconds or less**; automatically cleared as soon as the bot sends any message. | **Not suitable.** Chat-wide only (cannot distinguish 10 concurrent **Captures** or show stage names) and expires every 5 seconds. |

### `editMessageText` Edge Cases to Handle

1. **`400 Bad Request: message is not modified`:** Telegram rejects any `editMessageText` call whose resulting text, entities, and `reply_markup` are byte-for-byte identical to the current message state ([Bot API — `editMessageText`](https://core.telegram.org/bots/api#editmessagetext)).
   - **Mitigation:** Cache the last sent `(text, reply_markup)` per **Capture** in memory and skip identical updates; additionally catch `400` with `"message is not modified"` and treat it as a successful no-op.
2. **Legacy parameter deprecation:** Use `reply_parameters: { "message_id": user_msg_id, "allow_sending_without_reply": true }` rather than deprecated `reply_to_message_id` ([Bot API — `ReplyParameters`](https://core.telegram.org/bots/api#replyparameters)). Setting `allow_sending_without_reply: true` prevents failure if the user deletes the original forwarded message while the **Capture** is in flight.
3. **Editing into the final Bookmark card:** Replacing the single status message with the final formatted **Bookmark** card (title, summary, extraction completeness badge if partial/preview, **Tags**, and inline keyboard) works in one `editMessageText` call without sending a second notification ping or leaving orphaned status bubbles.

---

## 3. Rate Limits Under Rapid-Fire Forwarding (5–15 URLs Back-to-Back)

### Official Telegram Bot API Rate Limits

From the official Telegram Bots FAQ (*"My bot is hitting limits, how do I avoid this?"*) and Bot API `ResponseParameters` ([Bots FAQ — Rate Limits](https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this), [Bot API — `ResponseParameters`](https://core.telegram.org/bots/api#responseparameters)):

- **Single private chat:** Avoid sending more than **1 message per second** to the same chat. Telegram *may allow short bursts* above 1/sec, but sustained bursts trigger flood control (`429 Too Many Requests`).
- **Groups / supergroups:** Max **20 messages per minute** per group (not applicable to Nia's private chat, noted for future **Capabilities**).
- **Global bulk limit:** Roughly **30 messages per second** across all chats combined on the free tier. *(Paid Broadcasts raise bulk ceilings up to 1,000 msg/sec via Telegram Stars, subject to large-bot MAU/Stars thresholds—irrelevant to a single-user bot.)*
- **HTTP `429` error contract:** When flood control triggers, Telegram returns ([Bot API — Making requests](https://core.telegram.org/bots/api#making-requests), [`ResponseParameters`](https://core.telegram.org/bots/api#responseparameters)):
  ```json
  {
    "ok": false,
    "error_code": 429,
    "description": "Too Many Requests: retry after 34",
    "parameters": {
      "retry_after": 34
    }
  }
  ```
  The bot **must** pause for at least `parameters.retry_after` seconds before retrying; ignoring `retry_after` risks extended flood penalties.

### Concrete Burst Math for Nia

If a user forwards **15 separate URL messages** in 2 seconds and Nia naively emits every stage transition unthrottled:

- 15 initial `sendMessage` (`Queued`) + 15 × 4 intermediate `editMessageText` (`Fetching`, `Summarizing`, `Tagging`, `Saving`) + 15 final `editMessageText` (completed **Bookmark** card) = **90 write API calls into 1 private chat** within ~10–30 seconds.
- That is **3–9× above** Telegram's 1 req/sec per-chat guideline. Even with Telegram's short-burst tolerance, unthrottled live edits across 10–15 concurrent **Captures** will reliably trigger `429 Too Many Requests` (`retry_after` often 10–35s), freezing all status updates at once.

### Recommended Rate-Limit Architecture for Nia

1. **Decouple durable acceptance from Telegram UI rendering:** Immediately persist every forwarded URL as a `Queued` **Capture** in Nia's local DB as soon as `getUpdates` delivers it. Outbound Telegram pacing must never block or drop incoming **Captures**.
2. **Per-chat outbound pacer with `retry_after` circuit breaker:** Route every `sendMessage`, `editMessageText`, and `setMessageReaction` for the chat through a single outbound queue paced at **~1 request/sec** (small token-bucket burst of ~3–4 for snappy single-URL UX, steady-state 1/sec). On any `429`, freeze the entire chat dispatcher for `parameters.retry_after + 1` seconds before resuming.
3. **Latest-wins coalescing for intermediate status edits:** Never enqueue a FIFO backlog of stale `editMessageText` calls for the same `message_id`. Keep one dirty-state slot per **Capture**; when the outbound pacer allocates a turn to that `message_id`, render only its **current** stage. If `Fetching` completes while queued behind other edits, the user smoothly sees `Queued` → `Summarizing` (skipping stale ticks) without wasting API budget.
4. **Priority ordering in the outbound queue:**
   1. Interactive user callbacks (`answerCallbackQuery` + recall pagination edits) — keeps UI snappy during background bursts.
   2. Final `Completed` (or `Failed`) **Bookmark** cards (`editMessageText`).
   3. Initial `Queued` receipts (`sendMessage` with `reply_parameters`).
   4. Intermediate stage transitions (`Fetching` / `Summarizing` / `Tagging` / `Saving`).
5. **Cap active Capture worker concurrency (e.g., 2–3 concurrent Captures):** While 12 **Captures** wait cleanly in `Queued`, only 2–3 actively transition through `Fetching` → `Summarizing` → `Tagging` → `Saving` at a time. This naturally bounds edit traffic to well within ~1 req/sec and also protects home-PC CPU/LLM concurrency.

---

## 4. Message, Formatting, Pagination, and Entity Extraction Limits

### Length & Display Limits

| Surface | Official Limit | Reference |
| :--- | :--- | :--- |
| Text message (`sendMessage` / `editMessageText`) | **1–4096 characters** after entity parsing | [`sendMessage`](https://core.telegram.org/bots/api#sendmessage), [`editMessageText`](https://core.telegram.org/bots/api#editmessagetext) |
| Media caption (`caption`) | **0–1024 characters** after entity parsing | [`Message`](https://core.telegram.org/bots/api#message) |
| Callback notification (`answerCallbackQuery.text`) | **0–200 characters** | [`answerCallbackQuery`](https://core.telegram.org/bots/api#answercallbackquery) |
| Inline button payload (`callback_data`) | **1–64 bytes** (UTF-8 encoded) | [`InlineKeyboardButton`](https://core.telegram.org/bots/api#inlinekeyboardbutton) |
| Link previews (`LinkPreviewOptions`) | Configurable via `is_disabled`, `url`, `prefer_small_media`, `prefer_large_media`, `above_text` | [`LinkPreviewOptions`](https://core.telegram.org/bots/api#linkpreviewoptions) |

- **Tip for Nia:** Pass `link_preview_options: { "is_disabled": true }` on paginated **Bookmark** / **Tag** recall lists so Telegram does not expand noisy preview boxes; on single **Bookmark** summary cards, either disable previews or set `prefer_small_media: true`.
- Guard every rendered message against the **4096-character** ceiling (measured *after* HTML entity parsing) by truncating summary text gracefully with an ellipsis and a link to the **Tag Dashboard** if needed.

### Formatting Modes: `HTML` vs. `MarkdownV2`

From [Bot API — Formatting options](https://core.telegram.org/bots/api#formatting-options):

- **`HTML` (Recommended):**
  - Supported tags: `<b>`/`<strong>`, `<i>`/`<em>`, `<u>`, `<s>`/`<strike>`/`<del>`, `<tg-spoiler>`, `<code>`, `<pre>` (with `<code class="language-...">`), `<blockquote>`, `<blockquote expandable>`, `<a href="...">`, `<tg-emoji>`.
  - **Only 3 text characters require escaping:** `<` → `&lt;`, `>` → `&gt;`, `&` → `&amp;` (plus `"` → `&quot;` inside attribute values such as `href`).
  - Safe and predictable for arbitrary webpage titles, URLs, and LLM-generated summaries. `<blockquote expandable>` is especially useful for collapsing longer **Bookmark** excerpts in chat.
- **`MarkdownV2` (Avoid for dynamic web/LLM text):**
  - Requires backslash-escaping **18 characters** (`_`, `*`, `[`, `]`, `(`, `)`, `~`, `` ` ``, `>`, `#`, `+`, `-`, `=`, `|`, `{`, `}`, `.`, `!`) in regular text, plus `` ` `` and `\` inside `pre`/`code`, and `)` and `\` inside link URLs ([Bot API — MarkdownV2 style](https://core.telegram.org/bots/api#markdownv2-style)).
  - Any unescaped `.`, `-`, `(`, or `!` from an article title or LLM output causes `400 Bad Request: can't parse entities`.

### Inline Keyboards & Pagination for Listing Tags and Bookmarks

From [`InlineKeyboardMarkup`](https://core.telegram.org/bots/api#inlinekeyboardmarkup), [`InlineKeyboardButton`](https://core.telegram.org/bots/api#inlinekeyboardbutton), and [`answerCallbackQuery`](https://core.telegram.org/bots/api#answercallbackquery):

1. **`callback_data` is 1–64 UTF-8 bytes (not characters):** Exceeding 64 bytes fails with `400 Bad Request: BUTTON_DATA_INVALID`. Never embed raw **Tag** names (which may be long or multi-byte Unicode) or JSON payloads in `callback_data`. Use compact database IDs and short action prefixes:
   - List **Tags** page: `tl:<page>`
   - List **Bookmarks** for a **Tag**: `tb:<tag_id>:<page>`
   - Open single **Bookmark** detail: `bm:<bookmark_id>`
   - Open **Tag Dashboard** directly: use an `InlineKeyboardButton` with `url` (no `callback_data` needed).
2. **Always call `answerCallbackQuery`:** Telegram displays a spinning progress indicator on the tapped button until the bot calls `answerCallbackQuery(callback_query_id=...)` (even with no toast `text`). Call it immediately before or right after editing the message.
3. **In-place pagination:** Update the existing recall message via `editMessageText` (passing the new page's text and updated `reply_markup` with `Prev` / `Page X/Y` / `Next` buttons). Keep page sizes modest (e.g., 5–10 **Bookmarks** or 8–12 **Tags** per page) so text stays well under 4096 characters and buttons remain scannable on mobile screens. Handle `message is not modified` if the user taps the current page indicator.

### Extracting URLs from Forwarded Messages (`MessageEntity` & UTF-16 Indexing)

Real-world Telegram forwards take several shapes beyond plain text. A robust URL extractor for Nia must inspect all of the following on an incoming `Message` ([Bot API — `Message`](https://core.telegram.org/bots/api#message), [`MessageEntity`](https://core.telegram.org/bots/api#messageentity), [`MessageOrigin`](https://core.telegram.org/bots/api#messageorigin)):

1. **Forward provenance:** Read `message.forward_origin` (`MessageOriginUser`, `MessageOriginHiddenUser`, `MessageOriginChat`, or `MessageOriginChannel`) rather than deprecated `forward_from*` fields if Nia wants to record source channel/sender metadata alongside the **Bookmark**.
2. **Text AND media captions:**
   - Check `message.text` paired with `message.entities` for text messages.
   - Check `message.caption` paired with `message.caption_entities` for forwarded photos, videos, animations, and documents (extremely common for Telegram news/tech channel forwards).
3. **`url` vs. `text_link` entities:**
   - `entity.type == "url"`: A visible URL inside `text` or `caption`. Extract the slice at `[entity.offset, entity.offset + entity.length)`.
   - `entity.type == "text_link"`: A clickable hyperlink hidden behind anchor text (e.g., *"Read the full paper"*). Read **`entity.url`** directly — the URL is not in the visible text!
4. **UTF-16 code unit indexing (critical bug prevention):**
   - `MessageEntity.offset` and `MessageEntity.length` are defined strictly in **UTF-16 code units** ([Bot API — `MessageEntity`](https://core.telegram.org/bots/api#messageentity)).
   - Characters outside the Basic Multilingual Plane (e.g., most emojis like `🔥`, `🚀`, `📌`) consume **2 UTF-16 code units** (a surrogate pair), whereas Python `str` / Rust `str` / Go `string` index by Unicode code points or UTF-8 bytes.
   - Slicing a Python string directly by `text[offset:offset+length]` after an emoji silently shifts the slice and corrupts URLs. Always convert via UTF-16-LE before slicing (in Python: `text.encode("utf-16-le")[offset * 2 : (offset + length) * 2].decode("utf-16-le")`; in JS/TS, native string indexing already operates on UTF-16 code units).
5. **Additional forwarded-message URL sources:**
   - **`message.reply_markup.inline_keyboard`:** Forwarded Telegram channel posts frequently place the article URL on an inline URL button (`button.url`) rather than in the text/caption. Scanning `reply_markup` buttons (at least as a fallback or deduplicated union) catches those forwards cleanly.
   - **`message.link_preview_options.url`:** Occasionally contains a preview target URL on incoming messages; useful as a fallback when entities are absent.
   - **`message.external_reply`:** Cross-chat replies (Telegram "Replies 2.0") carry `ExternalReplyInfo` if the user forwards or quotes a message from another chat.
6. **Multi-URL & deduplication handling:** A single forwarded newsletter post may contain multiple distinct URLs (or repeat the same URL in `entities` and `reply_markup`). Extract in order, normalize/deduplicate within the message, and create one **Capture** per unique URL (or apply a configurable cap/confirmation if a forwarded digest contains an unexpectedly large number of URLs).

---

## Primary Sources

- Telegram Bot API Specification (Official): <https://core.telegram.org/bots/api>
  - Getting updates & `getUpdates`: <https://core.telegram.org/bots/api#getting-updates>, <https://core.telegram.org/bots/api#getupdates>
  - `setWebhook`, `deleteWebhook`, `getWebhookInfo`, `WebhookInfo`: <https://core.telegram.org/bots/api#setwebhook>, <https://core.telegram.org/bots/api#deletewebhook>, <https://core.telegram.org/bots/api#getwebhookinfo>, <https://core.telegram.org/bots/api#webhookinfo>
  - Making requests & `ResponseParameters` (`retry_after`): <https://core.telegram.org/bots/api#making-requests>, <https://core.telegram.org/bots/api#responseparameters>
  - Messaging & live updates (`sendMessage`, `sendMessageDraft`, `editMessageText`, `deleteMessage`, `setMessageReaction`, `ReactionTypeEmoji`, `sendChatAction`): <https://core.telegram.org/bots/api#sendmessage>, <https://core.telegram.org/bots/api#sendmessagedraft>, <https://core.telegram.org/bots/api#editmessagetext>, <https://core.telegram.org/bots/api#deletemessage>, <https://core.telegram.org/bots/api#setmessagereaction>, <https://core.telegram.org/bots/api#reactiontypeemoji>, <https://core.telegram.org/bots/api#sendchataction>
  - Formatting options (`HTML` & `MarkdownV2`): <https://core.telegram.org/bots/api#formatting-options>, <https://core.telegram.org/bots/api#html-style>, <https://core.telegram.org/bots/api#markdownv2-style>
  - Entities, replies, previews, forwards (`Message`, `MessageEntity`, `MessageOrigin`, `ReplyParameters`, `LinkPreviewOptions`): <https://core.telegram.org/bots/api#message>, <https://core.telegram.org/bots/api#messageentity>, <https://core.telegram.org/bots/api#messageorigin>, <https://core.telegram.org/bots/api#replyparameters>, <https://core.telegram.org/bots/api#linkpreviewoptions>
  - Inline keyboards & callbacks (`InlineKeyboardMarkup`, `InlineKeyboardButton`, `answerCallbackQuery`): <https://core.telegram.org/bots/api#inlinekeyboardmarkup>, <https://core.telegram.org/bots/api#inlinekeyboardbutton>, <https://core.telegram.org/bots/api#answercallbackquery>
- Telegram Bot API Changelog (Bot API 9.3 & 9.5 `sendMessageDraft`): <https://core.telegram.org/bots/api-changelog>
- Telegram Bots FAQ — Rate Limits (*"My bot is hitting limits, how do I avoid this?"*): <https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this>
- Marvin's Marvellous Guide to All Things Webhook (Official Telegram Webhook Guide): <https://core.telegram.org/bots/webhooks>
