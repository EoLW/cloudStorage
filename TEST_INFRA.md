# E2E Test Infra: cloudstorage

## Test Philosophy

- **Opaque-box, requirement-driven**: Derived strictly from user requirements (`R1`–`R5`, Acceptance Criteria, `PROJECT.md § Feature Inventory`), independent of internal code structure or implementation milestones.
- **No shortcuts or mocking of core paths**: Browser flows interact through real Next.js UI + `/api/*` same-origin proxy + Hono server + PostgreSQL + Redis + BullMQ Worker. Email OTP flows use an in-process loopback TCP SMTP sink (`127.0.0.1:<ephemeralPort>`) configured opaque-box via `/admin/smtp` so real `nodemailer` + BullMQ `mail.send` delivery is exercised end-to-end without reading hashed OTPs from the database.
- **Methodology**: Category-Partition + Boundary Value Analysis (BVA) + Pairwise Combinatorial Testing + Real-World Workload Testing across 4 tiers.
- **Progressive testability & isolation**: `tests/e2e/reset.ts` resets database tables (including `password_reset_tokens`, `email_verification_tokens`, `admin_invites`, `app_settings`, `verification`), founder credentials/email, and `<STORAGE_ROOT>` before each suite run; unconfigured-SMTP fallback tests run prior to tests that configure the loopback SMTP sink.

## Feature Inventory

Every feature from `PROJECT.md § Feature Inventory` (#1–#18) mapped to opaque-box E2E coverage (marking `[Vitest-Primary + E2E-Smoke]` where destructive workspace mutation like `install` is tested non-destructively in E2E and destructively in isolated Vitest):

| #   | Feature                                                                      | Source             | Tier 1 | Tier 2 | Tier 3 | Tier 4 |
| --- | ---------------------------------------------------------------------------- | ------------------ | :----: | :----: | :----: | :----: |
| 1   | Single Root `.env` Loading                                                   | R1, Spec §R1       |   5    |   5    |   ✓    |   ✓    |
| 2   | Env Schema Convergence & Varlock Types `[Vitest-Primary + E2E-Smoke]`        | R1, Spec §R1       |   5    |   5    |   ✓    |   —    |
| 3   | Dynamic `STORAGE_ROOT` Resolution                                            | R1, Spec §R1       |   5    |   5    |   ✓    |   ✓    |
| 4   | Remove `BETTER_AUTH_URL` & `/api/auth/*` Routes (404)                        | R3, Spec §R3       |   5    |   5    |   ✓    |   ✓    |
| 5   | Adaptive `CORS_ORIGIN` & Shared `trustedOrigins`                             | R3, Spec §R3       |   5    |   5    |   ✓    |   ✓    |
| 6   | Adaptive `COOKIE_SECURE` (`auto`/`true`/`false`)                             | R3, Spec §R3       |   5    |   5    |   ✓    |   ✓    |
| 7   | Unified 6-Digit Numeric OTP Lifecycle (Hash, TTL, Cooldown, Resend, Lockout) | R4, Spec §R4       |   5    |   5    |   ✓    |   ✓    |
| 8   | Change Email via 6-Digit OTP (`/settings/profile` & `/verify-email`)         | R4, Spec §R4       |   5    |   5    |   ✓    |   ✓    |
| 9   | Password Reset via 6-Digit OTP (`/forgot-password` & `/reset-password`)      | R4, Spec §R4       |   5    |   5    |   ✓    |   ✓    |
| 10  | Admin Invite via 6-Digit OTP (`/invite` & No-SMTP Temp Password Fallback)    | R4, Spec §R4       |   5    |   5    |   ✓    |   ✓    |
| 11  | Complete Removal of `APP_URL` & Relative `/s/${token}` Share Links           | R4, Spec §R4       |   5    |   5    |   ✓    |   ✓    |
| 12  | Runtime `API_URL` Injection & Remove `NEXT_PUBLIC_SERVER_URL`                | R5, Spec §R5       |   5    |   5    |   ✓    |   ✓    |
| 13  | Built-in Next.js `/api/*` Fallback Proxy (RPC, >10MB Upload, Range, WebDAV)  | R5, Spec §R5       |   5    |   5    |   ✓    |   ✓    |
| 14  | Reordered Interactive Installer `[Vitest-Primary + E2E-Smoke]`               | R2, Spec §R2       |   5    |   5    |   ✓    |   —    |
| 15  | Commented Root `.env` Template `[Vitest-Primary + E2E-Smoke]`                | R1–R2, Spec §R1–R2 |   5    |   5    |   ✓    |   —    |
| 16  | `install.lock` Guard & Non-Blocked Ops (`doctor`/`migrate`/processes)        | R2, Spec §R2       |   5    |   5    |   ✓    |   ✓    |
| 17  | PM2 Ecosystem Config & `.gitignore` `[Vitest-Primary + E2E-Smoke]`           | R5, Spec §R5       |   5    |   5    |   —    |   —    |
| 18  | Production Deployment Docs & Core Drive/WebDAV/Admin Workflows               | R5, Spec §R5       |   5    |   5    |   ✓    |   ✓    |

## Test Architecture

- **Test Runner**: Playwright (`@playwright/test`), executed via `bun run test:e2e` (`playwright.config.ts`, `workers: 1`, `fullyParallel: false`, `baseURL = E2E_WEB_URL ?? "http://localhost:3001"`).
- **Type Verification**: `tests/e2e/tsconfig.json` (extends `@cloudstorage/config/tsconfig.base.json` with `"lib": ["ESNext", "DOM"]`), verified via `bunx tsc --noEmit -p tests/e2e/tsconfig.json` and `bunx biome check tests/e2e`.
- **Global Setup & Reset (`tests/e2e/global-setup.ts`, `tests/e2e/reset.ts`)**:
  - Reads `<repoRoot>/.env` (single root env file, quote/comment aware).
  - Truncates/cleans all runtime tables (`session`, `admin_invites`, `webdav_credentials`, `admin_favorites`, `admin_recent_items`, `share_links`, `upload_parts`, `upload_tasks`, `sync_items`, `sync_tasks`, `archive_tasks`, `object_placements`, `drive_nodes`, `storage_connections` non-default, `audit_logs`, `verification`, `app_settings`, `password_reset_tokens`, `email_verification_tokens`, non-founder `user` rows).
  - Restores founder email/verified status and runs `bun run setup -- admin:password endmyworld --password E2eReset12345`.
  - Cleans `<STORAGE_ROOT || join(repoRoot, "storage")>` while preserving/recreating empty root.
- **Shared Helpers (`tests/e2e/helpers.ts` & `tests/e2e/smtp-sink.ts`)**:
  - `WEB_URL` (`E2E_WEB_URL ?? "http://localhost:3001"`), `API_URL` (`E2E_API_URL ?? "${WEB_URL}/api"`), `DIRECT_API_URL` (`E2E_DIRECT_API_URL ?? "http://localhost:3000"` only for explicit direct-backend header/CORS/404 protocol assertions).
  - `SmtpSink`: Zero-dependency `node:net` TCP SMTP server on `127.0.0.1:0` with dot-unstuffing, `base64`/`quoted-printable` MIME decoding, `waitForMail()`, and 6-digit OTP extraction (`/\b(\d{6})\b/`).
- **Directory Layout (`tests/e2e/`)**:
  - `tsconfig.json` — E2E TypeScript configuration
  - `global-setup.ts`, `reset.ts`, `root-env.ts`, `helpers.ts`, `smtp-sink.ts` — Harness & helpers
  - `01-auth.spec.ts` — Core auth lifecycle, session, password change, founder protection
  - `02-files.spec.ts` — Folder/file CRUD, rename, move, search, favorites, trash/restore/delete
  - `03-upload.spec.ts` — Single/chunked upload, pause/resume, thumbnail & preview via `/api/data/*`
  - `04-share.spec.ts` — Public/password shares, relative `/s/${token}` links, browse, ZIP download via `/api/data/shares/*`, revoke
  - `05-archive.spec.ts` — Batch archive jobs & trash management
  - `06-webdav.spec.ts` — WebDAV UI `<origin>/api/webdav` display, credential lifecycle, WebDAV protocol methods
  - `07-admin-storage.spec.ts` — Storage connections, audit export, unconfigured SMTP, temp-password invite fallback, admin RBAC & deletion
  - `08-domain-free-proxy.spec.ts` — R1/R3/R5 Tiers 1–4 (same-origin `/api` interception check, zero `localhost:3000` browser calls, `/api/auth/*` 404, `CORS_ORIGIN` echo & credentials, `COOKIE_SECURE=auto`, >10MB upload chunking, `Range` 206, WebDAV `/api/webdav`, non-destructive `doctor` & root `.env`/`STORAGE_ROOT` checks)
  - `09-otp-flows.spec.ts` — R4 Tiers 1–4 (loopback SMTP setup, 6-digit OTP email change + `/verify-email` notice + session invalidation, 6-digit OTP password reset + anti-enumeration + session invalidation, 6-digit OTP fixed `/invite` activation, 60s cooldown, resend invalidation, 5-attempt lockout, cross-purpose isolation, real-world scenarios)

## Real-World Application Scenarios (Tier 4)

| #   | Scenario                                                                                                                                      | Features Exercised       | Complexity |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ---------- |
| 1   | Domain-free single-node HTTP Day-1 onboarding & file operations (unset `API_URL`, same-origin `/api`, default `<repoRoot>/storage`)           | F1, F3, F4, F6, F12, F13 | High       |
| 2   | Multi-file chunked (>10MB) upload, Range 206 preview, password-protected relative `/s/${token}` share & ZIP download                          | F11, F12, F13, F18       | High       |
| 3   | WebDAV endpoint `<origin>/api/webdav` discovery, credential generation, directory mount & file round-trip                                     | F12, F13, F18            | Medium     |
| 4   | Unconfigured SMTP admin invite fallback -> temporary password login -> forced initial password change                                         | F4, F10, F18             | Medium     |
| 5   | Loopback SMTP setup -> admin invite via 6-digit OTP -> fixed `/invite` activation -> RBAC non-founder isolation                               | F4, F7, F10, F13         | High       |
| 6   | Multi-session admin email change via 6-digit OTP in `/settings/profile` -> automatic invalidation of peer sessions -> login with new email    | F4, F7, F8, F13          | High       |
| 7   | Password reset lifecycle via `/forgot-password` & `/reset-password` 6-digit OTP -> old session revocation -> new password login & audit trail | F4, F7, F9, F18          | High       |
| 8   | Brute-force & cooldown resilience workflow (5-attempt OTP lockout, cooldown rejection, resend old-OTP invalidation, recovery via fresh OTP)   | F7, F8, F9, F10          | High       |
| 9   | Reverse-proxy HTTPS simulation (`X-Forwarded-Proto: https`) & CORS cross-origin credentialed access alongside admin & audit verification      | F4, F5, F6, F12, F18     | High       |

## Coverage Thresholds

- **Tier 1 (Feature Coverage)**: >= 5 happy-path/core check scenarios per feature area (total >= 90 distinct checks across 34+ Playwright `test()` blocks in `01`–`09`).
- **Tier 2 (Boundary & Corner Cases)**: >= 5 boundary/negative/security check scenarios per feature area (total >= 90 distinct checks across `01`–`09`).
- **Tier 3 (Cross-Feature Combinations)**: Pairwise combinations covering R1+R3+R4+R5 interactions (>= 18 combined assertions/flows).
- **Tier 4 (Real-World Application Scenarios)**: 9 full end-to-end application scenarios (`>= max(5, 18 / 2) = 9`).
