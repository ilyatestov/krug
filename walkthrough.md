# Security Summary

**Reviewed Files**: 14 (`server.ts`, `src/*.ts`, `frontend/app.js`, `frontend/index.html`)  
**Issues Resolved**: 6

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Cross-Chat Message Reference (IDOR) | `src/chat.ts` | 367 | `POST /chats/:chat_id/messages` allowed referencing any `reply_to` message ID across chats, leaking up to 80 chars of foreign private messages in `reply_preview`. | High | Fixed | Verified `replyTarget` belongs to the target `chatId` and is not deleted before saving and again inside `enrichMessage`. |
| Cross-Chat File Metadata Reference (IDOR) | `src/chat.ts` | 358 | `POST /chats/:chat_id/messages` accepted any numeric `file_id` without checking ownership or chat membership, exposing foreign file metadata. | Medium | Fixed | Verified the referenced file exists and was uploaded by the sender or belongs to the current chat (or admin). |
| Webhook SSRF via Redirects & DNS Resolution | `src/webhooks.ts` | 36 | Webhook URLs only checked literal hostnames/IPs and followed HTTP redirects, allowing DNS names resolving to private/loopback/metadata IPs or 3xx redirects to internal targets. | High | Fixed | Added DNS lookup IP validation (blocking loopback, RFC1918, CGNAT, link-local, and ULA addresses) at registration and dispatch, and set `redirect: 'error'` on outbound `fetch`. |
| Unverified 2FA Disable | `src/auth.ts` | 676 | `POST /auth/2fa/disable` disabled two-factor authentication with only an active session, without verifying password or current TOTP code. | Medium | Fixed | Required either the account password or a valid 6-digit TOTP code before disabling active 2FA (and updated `frontend/app.js` UI prompt). |
| Cookie CSRF Header Precedence | `src/auth.ts` | 308 | `isSameOriginMutationAllowed` trusted `X-Requested-With: XMLHttpRequest` before checking whether a supplied `Origin` header matched `Host`. | Medium | Fixed | Enforced `Origin` vs `Host`/`X-Forwarded-Host` matching whenever both headers are present before evaluating `X-Requested-With`. |
| Unbounded GraphQL Query Depth/Size | `src/graphql.ts` | 63 | `/graphql` accepted arbitrarily large or deeply nested selection sets without size or depth bounds. | Low | Fixed | Added an 8 KB query size limit and maximum nesting depth check (`<= 8`). |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Dependency Audit | `bun.lock` / `package.json` | Ran `bun audit` across 137 packages: 0 known vulnerabilities found. |
| Passwords & Sessions | `src/auth.ts` | Passwords use per-user 32-byte random salts with 120,000-iteration PBKDF2-HMAC-SHA256; session tokens are stored only as SHA-256 hashes and emitted via `HttpOnly` cookies / Bearer memory tokens. |
| File Upload & Encryption | `src/files.ts` | Enforces allowed extension allowlist, size limit, EICAR scan, path sanitization, and AES-256-GCM encryption at rest. |
| WebSocket Access Control | `src/ws.ts` | Authenticates WS connections via validated session tokens and enforces chat membership checks on `typing` and `read` events. |
| Filesystem Confinement | `src/cache.ts`, `src/backup.ts` | Normalizes target paths with `path.resolve` and validates strict containment within base directories (`path.sep` check). |
| XSS Protection | `src/validation.ts`, `frontend/app.js` | Rejects dangerous HTML/JS tags and schemes on input and renders all untrusted strings with safe `textContent` DOM bindings. |

## PoC Verification

### 1. Cross-Chat Message Preview Disclosure (`reply_to` IDOR)

#### Summary
| Field | Value |
|---|---|
| Issue Type | Cross-Chat Message Reference (IDOR) |
| Impact | High |
| Affected File | `src/chat.ts:367` |
| Test Scenario | `POST /chats/1/messages` by `charlie_krug` containing `{"body":"Попытка ответа на чужой чат","reply_to":3}` where message `#3` belongs to `Private Alice Chat` (`chat_id=2`). |

#### How It Was Fixed
Added a membership-scoped lookup ensuring `reply_to` references an active message inside the same `chatId`, plus a secondary `replyMsg.chat_id === m.chat_id` guard in `enrichMessage`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `POST /chats/1/messages` enters `chatRouter.post('/:chat_id/messages')` after `requireUser` and `ensureChatMember(1, charlieId)`. | Authenticated chat 1 member enters handler |
| 2 | Reaches `replyTo` validation at `src/chat.ts:367`: fetches `db.messages.get(3)` (`chat_id = 2`). | `replyTarget.chat_id !== 1` detected |
| 3 | Handler immediately responds `HTTP 400` (`Целевое сообщение для ответа не найдено в этом чате`) without creating the message. | **Handled Safely** |

#### Conclusion
**Fix Verified** — Verified by automated integration test in `tests/krug.test.ts` (`crossReply.status === 400`); foreign chat messages can no longer be previewed via `reply_to`.

### 2. Unverified 2FA Disable

#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Re-authentication on Sensitive Security Action |
| Impact | Medium |
| Affected File | `src/auth.ts:676` |
| Test Scenario | `POST /auth/2fa/disable` with `{}` by an authenticated user who has TOTP 2FA enabled. |

#### How It Was Fixed
Required verification of either the user's current password (`verifyPassword`) or current 6-digit TOTP code (`verifyTotp`) before clearing `two_factor_enabled` and `two_factor_secret`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `POST /auth/2fa/disable` enters handler after `requireUser`. | Authenticated session resolved |
| 2 | Checks `user.two_factor_enabled` at `src/auth.ts:676` and evaluates `passwordOk` and `totpOk` (both `false` for `{}`). | Verification fails |
| 3 | Logs `failed_2fa_disable` security event and responds `HTTP 403`. | **Handled Safely** |

#### Conclusion
**Fix Verified** — Verified by automated test in `tests/krug.test.ts` (`disableDenied.status === 403`); active 2FA cannot be turned off without re-authentication.
