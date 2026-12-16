# Security Summary

**Reviewed Files**: 27
**Issues Resolved**: 8

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Cookie Decoding & Token Parsing | `src/auth.ts`, `src/ws.ts` | 235, 22 | `decodeURIComponent` on raw cookie headers was unguarded and session tokens were not checked for control/newline bytes or length bounds, allowing malformed `%`-sequences to trigger unhandled `URIError` exceptions. | Medium | Fixed | Added `parseCookies` with `try/catch` fallback, max cookie value bounds (`<= 4096`), and `isSafeSessionToken` guarding both HTTP (`src/auth.ts`) and WebSocket/SSE (`src/ws.ts`). |
| Extensionless Upload Bypass | `src/files.ts` | 455 | Uploaded filenames without an extension produced an empty string extension that slipped past extension allowlist checks or bypassed strict media handling. | Medium | Fixed | Required a non-empty allowed extension (`!ext || !ALLOWED_EXTENSIONS.has(ext)`) in `precheckUploadConstraints` before storing any buffer or streamed file. |
| Active MIME Content Serving | `src/files.ts` | 259, 499, 1145 | Client-declared MIME types such as `text/html`, `image/svg+xml`, or `application/javascript` could be preserved on uploaded files and served back on download/preview. | High | Fixed | Added `resolveSafeMimeType` mapping safe preview extensions to canonical types and coercing HTML/XHTML/SVG/script MIME declarations to `application/octet-stream` on upload and download. |
| Unescaped Download Filenames | `src/files.ts` | 270, 1146 | `Content-Disposition` embedded filenames inside double quotes without stripping quotes, semicolons, backslashes, or newline characters or providing an encoded UTF-8 parameter. | Medium | Fixed | Added `buildSafeContentDisposition` to sanitize special characters from the ASCII fallback and emit RFC 5987 `filename*=UTF-8''...`. |
| Framework Disclosure & Browser Feature Headers | `server.ts` | 67, 90 | Express sent `X-Powered-By: Express` on every response and omitted `X-Permitted-Cross-Domain-Policies` and `Permissions-Policy`. | Low | Fixed | Disabled `x-powered-by` via `app.disable('x-powered-by')` and set `X-Permitted-Cross-Domain-Policies: none` and `Permissions-Policy: camera=(self), microphone=(self), geolocation=()`. |
| OAuth Host Header Fallback | `src/oauth.ts` | 35 | When `APP_URL` was unset, `redirect_uri` concatenated the raw `Host` header directly without validating host/port format. | Medium | Fixed | Added `resolveOAuthBaseOrigin` validating `req.get('host')` strictly against `/^[A-Za-z0-9.-]+(?::\d{1,5})?$/` with a safe `localhost:3000` fallback. |
| IPv6 & Mapped-IPv4 Outbound URL Filtering | `src/webhooks.ts`, `src/linkPreview.ts` | 71, 89, 108 | Bracketed IPv6 (`[::1]`) and WHATWG-normalized hex IPv4-mapped IPv6 addresses (`[::ffff:a9fe:a9fe]`, `[::ffff:7f00:1]`) bypassed internal IP checks in webhook and link-preview URL validation. | High | Fixed | Normalized bracketed hosts, added hex-pair IPv4-mapped IPv6 decoding in `isPrivateOrLoopbackIp`, expanded `fe80::/10`/`ff00::/8` checks, and blocked credentialed URLs. |
| User Last-Login Privacy | `src/users.ts` | 297 | `GET /users/:user_id` still returned `last_login_at` when a user disabled `privacy_online_visible`. | Low | Fixed | Gated `last_login_at` behind `canSeePresence` so hidden-presence profiles return `null`. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Database Queries | `src/db/repository.ts`, `src/db/schema.ts` | Uses Drizzle ORM parameterized queries and prepared FTS queries (`sql` bound parameters) with no raw string concatenation. |
| Outbound HTTP & SSRF Defense | `src/webhooks.ts`, `src/linkPreview.ts` | Validates URL schemes/hosts, blocks IPv4, IPv6, and IPv4-mapped IPv6 private/loopback/metadata ranges, and verifies DNS lookups before outbound fetches with redirects disabled. |
| Client Markdown Rendering | `frontend/format.js` | Escapes HTML entities before applying Markdown formatting and permits only `http://` and `https://` link schemes. |
| File Confidentiality at Rest | `src/files.ts`, `src/storage.ts` | Encrypts all uploaded attachments and avatars with `AES-256-GCM`, unique 96-bit IVs, auth tags, and rotatable encryption key IDs. |
| Mobile WebView Isolation | `android/app/src/main/java/com/krug/chat/MainActivity.java` | Restricts origin navigation to trusted HTTPS Krug hosts, keeps `allowFileAccess` disabled, and scopes microphone permission requests to trusted origins. |

## PoC Verification

### Unhandled Exception via Malformed Cookie Encoding
#### Summary
| Field | Value |
|---|---|
| Issue Type | Improper Input Parsing / Unhandled Exception |
| Impact | Medium |
| Affected File | `src/auth.ts:239` & `src/ws.ts:22` |
| Test Scenario | Send `Cookie: krug_session=%E0%A4%A` or `Cookie: krug_session=valid%00token%0d%0a` to `/auth/session` and `/events`. |

#### How It Was Fixed
Cookie decoding now runs inside a guarded `try/catch` block and rejects values exceeding 4096 bytes or containing CR/LF/NUL characters via `isSafeSessionToken`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Incoming HTTP or SSE/WS request carries `Cookie: krug_session=%E0%A4%A` | Request reaches `parseCookies` (`src/auth.ts:239`) |
| 2 | `decodeURIComponent(v)` throws `URIError`, caught by `try/catch` (`src/auth.ts:248-252`) | Falls back safely without crashing |
| 3 | `isSafeSessionToken(token)` checks control bytes and length (`src/auth.ts:235`) | Returns clean `401` / unauthenticated response (`{ authenticated: false }`) |

#### Conclusion
**Fix Verified** - Malformed percent-encodings or control characters in session cookies can no longer cause server exceptions or token parsing errors.

---

### Active HTML/SVG MIME Spoofing on File Upload & Download
#### Summary
| Field | Value |
|---|---|
| Issue Type | Unsafe Content-Type Handling / Extensionless Upload Bypass |
| Impact | High |
| Affected File | `src/files.ts:259, 455, 499, 1145` |
| Test Scenario | Upload a file named `payload` (no extension) or `note.txt` with declared `mime_type: "text/html"` and payload `<html><script>alert(1)</script></html>`, then request `GET /files/:id?preview=1`. |

#### How It Was Fixed
Uploads without an allowed extension are rejected upfront, and `resolveSafeMimeType` overrides active MIME types (`text/html`, `image/svg+xml`, `javascript`) on both storage metadata and HTTP response headers while keeping `X-Content-Type-Options: nosniff`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Upload `payload` (no extension) hits `precheckUploadConstraints` (`src/files.ts:455`) | `!ext` triggers immediate `400` rejection |
| 2 | Upload `note.txt` with `mime_type: "text/html"` hits `finalizeFileRecord` (`src/files.ts:499`) | `resolveSafeMimeType('.txt', 'text/html')` stores `text/plain; charset=utf-8` |
| 3 | Download `GET /files/:id?preview=1` executes (`src/files.ts:1145, 1160-1162, 1195-1197`) | Browser receives `Content-Type: text/plain; charset=utf-8`, `X-Content-Type-Options: nosniff`, and sanitized `Content-Disposition` |

#### Conclusion
**Fix Verified** - Extensionless uploads are rejected and spoofed active HTML/SVG/script MIME declarations cannot execute in browsers.

---

### OAuth Redirect Origin Host Validation
#### Summary
| Field | Value |
|---|---|
| Issue Type | Unvalidated Host Header Fallback |
| Impact | Medium |
| Affected File | `src/oauth.ts:35` |
| Test Scenario | Call `GET /auth/oauth/github/start` without `APP_URL` set and with injected `Host: evil.example/redirect`. |

#### How It Was Fixed
`resolveOAuthBaseOrigin` validates `req.get('host')` strictly against `/^[A-Za-z0-9.-]+(?::\d{1,5})?$/`, falling back to `localhost:3000` when invalid.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request reaches `resolveOAuthBaseOrigin(req)` (`src/oauth.ts:35`) | `APP_URL` is empty, checks `req.get('host')` |
| 2 | Host string fails `/^[A-Za-z0-9.-]+(?::\d{1,5})?$/` (`src/oauth.ts:42`) | Replaced with `localhost:3000` |
| 3 | `redirect_uri` is constructed (`src/oauth.ts:187`) | Returns `http://localhost:3000/auth/oauth/github/callback` safely |

#### Conclusion
**Fix Verified** - Malformed or injected `Host` headers cannot corrupt generated OAuth `redirect_uri` values.

---

### IPv6 & Hex-Mapped IPv4 Outbound URL Filtering
#### Summary
| Field | Value |
|---|---|
| Issue Type | Outbound URL Validation Bypass |
| Impact | High |
| Affected File | `src/webhooks.ts:71, 108` & `src/linkPreview.ts:64` |
| Test Scenario | Pass `http://[::ffff:169.254.169.254]/latest/meta-data/` or `http://[::1]/hook` into webhook registration or link preview validation. |

#### How It Was Fixed
`isPrivateOrLoopbackIp` strips IPv6 brackets, decodes WHATWG hex-normalized IPv4-mapped IPv6 addresses (`::ffff:a9fe:a9fe` -> `169.254.169.254`) back into IPv4 for range checks, and `validateWebhookUrl` blocks bracketed private IPv6 hosts and embedded URL credentials.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `new URL('http://[::ffff:169.254.169.254]/')` parses hostname as `'[::ffff:a9fe:a9fe]'` | Enters `validateWebhookUrl` (`src/webhooks.ts:130`) / `validatePublicPreviewUrl` (`src/linkPreview.ts:77`) |
| 2 | Brackets are stripped and `isPrivateOrLoopbackIp('::ffff:a9fe:a9fe')` decodes `a9fe:a9fe` (`src/webhooks.ts:71-101`) | Resolves to `169.254.169.254` and returns `true` |
| 3 | Validation guard throws immediately (`src/webhooks.ts:144` / `src/linkPreview.ts:86`) | **Handled Safely** — outbound fetch is blocked |

#### Conclusion
**Fix Verified** - IPv6 loopback, link-local, unique-local, and hex-mapped IPv4 metadata addresses are consistently blocked across webhooks and link previews.
