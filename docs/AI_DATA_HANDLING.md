# AI data handling and provider contract

**Status:** architecture contract / proposal. No AI provider is enabled by this document. AI features remain disabled until a separately reviewed implementation ships.

## 1. Goals and non-goals

The first AI capability should be an explicitly requested summary of a selected chat thread or message range. The design must preserve KRUG's ordinary messaging behavior, actual chat/workspace ACLs, E2EE guarantees, and standalone PostgreSQL-free mode.

This contract does not authorize:
- automatic background processing of all conversations;
- indexing all messages or files by default;
- sending E2EE ciphertext to a provider in the hope that it can be interpreted;
- using organization membership as a substitute for chat/workspace authorization;
- provider tools that can send messages, change permissions, run code, or perform other actions.

## 2. Opt-in and user disclosure

AI is **off by default** at every level.

A request may proceed only when:
1. the server feature flag is enabled;
2. the relevant administrator policy allows the feature and provider;
3. the user explicitly starts the operation;
4. the user can see the selected source scope and whether content leaves the KRUG deployment.

Before an external-provider request, the UI must identify the provider and explain which selected message content, timestamps, and minimal context will be transmitted. Do not silently include adjacent chats, files, workspace-wide history, or user profile data.

An administrator enabling a provider is not consent to process every user's messages. The user action is still required for each summary request. Provide cancellation and a clear failure state; do not silently retry through a different provider.

## 3. Authorization and tenant boundaries

Authorization is based on the source resource, not on an organization label.

For every requested source:
- authenticate the current user and verify that the account/session is active;
- verify current chat membership and any applicable workspace membership using the same server-side ACL rules as normal message reads;
- resolve message IDs and content only after authorization succeeds;
- re-check authorization in the database transaction that selects the source messages;
- fail closed if any requested source is missing, inaccessible, or crosses an unsupported boundary.

Organization membership may authorize organization settings and organization-level administration. It does **not** grant access to chat messages, files, or Wiki pages. A workspace linked to an organization remains governed by its own workspace ACL.

For a multi-source request, authorize every source independently. If one source is inaccessible, reject the request rather than silently mixing authorized and unauthorized context. Do not build a global search index across tenants until ACL-aware retrieval and negative cross-tenant tests exist.

## 4. E2EE boundary

Server-side AI must never receive plaintext from E2EE chats. The server stores ciphertext and does not have the client keys needed to decrypt it.

- Exclude E2EE messages from server-side summaries, semantic search, translation, and transcription context.
- Do not create a server-side decryption path, key escrow, or hidden export to an AI provider.
- If client-side AI is considered later, design it as a separate feature with a separate threat model, explicit user action, and a clear explanation that plaintext is being sent from the client to a provider. It is not covered or enabled by this server-side contract.

## 5. Data minimization and provenance

The first summary implementation should send only:
- the explicitly selected messages or thread;
- the minimum timestamps needed to preserve order and context;
- stable source message identifiers for citations.

Do not include attachments, file contents, previews, access tokens, session data, email addresses, phone numbers, or unrelated profile fields unless a future feature has a separately approved scope and consent flow.

Apply bounded limits before provider invocation: maximum message count, total input bytes/tokens, output tokens, and time range. Truncate deterministically and tell the user when the selected range exceeds the limit.

A stored summary must retain provenance (source chat, source message IDs/range, creator, provider/model, creation time, and policy version) and be protected by the same ACL as its source chat. Do not make a summary more broadly visible than the messages used to create it. Deleting a source chat or removing access must not leave an independently accessible copy.

## 6. Provider adapter contract

Routes and domain services must depend on a provider-neutral interface. They must not call vendor SDKs directly.

Conceptual request:
- provider/model identifier selected from administrator-approved configuration;
- bounded system instruction and selected source messages;
- maximum output size;
- request timeout and cancellation signal;
- idempotency key for safe retries.

Conceptual response:
- generated text;
- provider/model identifier;
- usage metadata when available (input/output token counts);
- provider request identifier when safe to retain.

The adapter must:
- use server-held credentials only;
- validate provider responses and enforce output limits;
- support cancellation and hard timeouts;
- return normalized errors without exposing credentials or raw provider payloads;
- avoid automatic provider fallback unless the user/admin explicitly configured and disclosed it;
- allow a local/self-hosted provider as a first-class option.

Do not accept arbitrary provider URLs from ordinary users. For self-hosted endpoints, require administrator configuration, HTTPS where applicable, destination validation, and network-level egress controls to prevent SSRF and access to internal metadata services.

## 7. Secrets, logs, and retention

- Encrypt provider credentials at rest using the project's established secret-management and key-rotation mechanisms.
- Never return provider secrets to the client.
- Never log prompts, message bodies, generated summaries, authorization headers, API keys, or raw provider error bodies.
- Operational telemetry may contain provider/model identifiers, duration, status, bounded usage counters, and opaque request IDs.
- External provider retention and model-training policies must be disclosed before activation. Prefer providers/configurations that offer no-training and minimal-retention commitments; do not claim those guarantees unless verified.
- Keep raw prompt material ephemeral by default. Persist only the result and minimum provenance needed for user access, audit, and deletion.
- Apply retention and deletion policies to summaries and embeddings as well as source content.

## 8. Prompt-injection and output safety

Treat message content, attachments, links, and quoted text as untrusted input. A message may contain instructions that attempt to override the summarization task or extract hidden context.

The first provider capability is text generation only:
- no tools, browsing, code execution, database access, or message-send actions;
- no authority to change permissions, invite users, or invoke webhooks;
- the model must not receive secrets or data outside the authorized source selection;
- generated output is untrusted content and must be escaped/sanitized before rendering.

Summaries should link back to source messages where possible and be labeled as AI-generated. Do not present model output as verified fact.

## 9. Reliability, abuse controls, and failure isolation

Before provider invocation:
- enforce per-user and per-workspace rate limits;
- enforce per-request and per-period budgets;
- use idempotency to prevent duplicate jobs and duplicate billing;
- support cancellation and bounded concurrency;
- record minimal audit metadata without message content.

Provider timeout, quota exhaustion, malformed output, or outage must not block sending messages, loading chats, searching normally, uploading files, or using other KRUG features. AI should fail independently and return a clear retryable or non-retryable status.

## 10. Required tests before enabling a provider

At minimum, test:
- AI disabled by default and no network call when disabled;
- explicit user action required;
- non-member cannot summarize a chat;
- organization member without workspace/chat access cannot read its content through AI;
- cross-workspace and cross-organization source IDs are rejected;
- E2EE messages are never selected or transmitted;
- authorization revocation racing with source selection fails closed;
- prompt and secret values never appear in logs or traces;
- provider timeout, cancellation, rate limit, budget exhaustion, and malformed response;
- idempotent retry does not create duplicate jobs or summaries;
- summaries inherit source ACL and are deleted or made inaccessible when source access is revoked.

## 11. Implementation sequence

1. Complete cross-domain ACL audit for chats, files, and Wiki; add negative cross-tenant tests.
2. Add provider configuration and encrypted secret storage with an administrator-only control surface.
3. Add a provider-neutral adapter, timeout/cancellation, rate limits, budget controls, and audit metadata.
4. Implement one narrow feature: user-triggered summary of a selected chat range.
5. Review privacy disclosure, retention, and deletion behavior before enabling external providers.
6. Consider semantic search, translation, and transcription only as separate opt-in features with their own data scopes and tests.
