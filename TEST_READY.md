# E2E Test Suite Ready

## Test Runner

- Command: `bun run test:e2e` (runs Playwright against `tests/e2e/01`–`09*.spec.ts`, with `tests/e2e/global-setup.ts` -> `tests/e2e/reset.ts`)
- Static Checks:
  - `bunx tsc --noEmit -p tests/e2e/tsconfig.json` (passed, exit code 0)
  - `bunx biome check tests/e2e` (passed, 15 files checked, exit code 0)
- Expected: all tests pass with exit code 0 when Web (`WEB_PORT=3001`, `API_URL` unset), Server (`PORT=3000`), Worker (`bun run dev:worker`), PostgreSQL, and Redis are running with root `.env`.

## Coverage Summary

| Tier                      |                                                     Count | Description                                                                                                                                                                                                                                           |
| ------------------------- | --------------------------------------------------------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Feature Coverage       |     >= 90 checks (across 35 `test()` blocks in `01`–`09`) | >= 5 core scenarios per requirement area (R1–R5, Auth, Files, Upload, Share, Archive, WebDAV, Admin/Storage, Proxy, 6-Digit OTP)                                                                                                                      |
| 2. Boundary & Corner      |                                              >= 90 checks | >= 5 boundary/error/security checks per feature area (404 `/api/auth/*`, CORS whitelist, `COOKIE_SECURE`, >10MB upload, Range `206`/`416`, 60s OTP cooldown `429`, resend invalidation, 5-attempt lockout, cross-purpose isolation, anti-enumeration) |
| 3. Cross-Feature          |                                                 18+ flows | Pairwise combinations across R1+R3+R4+R5 (proxy + OTP + RBAC + session invalidation + shares + WebDAV)                                                                                                                                                |
| 4. Real-World Application |                                               9 scenarios | Full end-to-end production scenarios (`01`–`09`)                                                                                                                                                                                                      |
| **Total**                 | **35 Playwright `test()` specs / 200+ opaque-box checks** | **Requirement-driven opaque-box E2E suite ready for M7 execution**                                                                                                                                                                                    |

## Feature Checklist

| Feature                                                                    | Tier 1 | Tier 2 | Tier 3 | Tier 4 |
| -------------------------------------------------------------------------- | :----: | :----: | :----: | :----: |
| F1. Single Root `.env` Loading                                             |   5    |   5    |   ✓    |   ✓    |
| F2. Env Schema Convergence `[Vitest-Primary + E2E-Smoke]`                  |   5    |   5    |   ✓    |   —    |
| F3. Dynamic `STORAGE_ROOT` Resolution                                      |   5    |   5    |   ✓    |   ✓    |
| F4. Remove `BETTER_AUTH_URL` & `/api/auth/*` Routes (404)                  |   5    |   5    |   ✓    |   ✓    |
| F5. Adaptive `CORS_ORIGIN` & Shared `trustedOrigins`                       |   5    |   5    |   ✓    |   ✓    |
| F6. Adaptive `COOKIE_SECURE` (`auto`/`true`/`false`)                       |   5    |   5    |   ✓    |   ✓    |
| F7. Unified 6-Digit Numeric OTP Lifecycle                                  |   5    |   5    |   ✓    |   ✓    |
| F8. Change Email via 6-Digit OTP (`/settings/profile`, `/verify-email`)    |   5    |   5    |   ✓    |   ✓    |
| F9. Password Reset via 6-Digit OTP (`/forgot-password`, `/reset-password`) |   5    |   5    |   ✓    |   ✓    |
| F10. Admin Invite via 6-Digit OTP (`/invite`) & No-SMTP Fallback           |   5    |   5    |   ✓    |   ✓    |
| F11. Complete Removal of `APP_URL` & Relative `/s/${token}` Share Links    |   5    |   5    |   ✓    |   ✓    |
| F12. Runtime `API_URL` Injection & Remove `NEXT_PUBLIC_SERVER_URL`         |   5    |   5    |   ✓    |   ✓    |
| F13. Built-in Next.js `/api/*` Fallback Proxy (RPC, >10MB, Range, WebDAV)  |   5    |   5    |   ✓    |   ✓    |
| F14. Reordered Interactive Installer `[Vitest-Primary + E2E-Smoke]`        |   5    |   5    |   ✓    |   —    |
| F15. Commented Root `.env` Template `[Vitest-Primary + E2E-Smoke]`         |   5    |   5    |   ✓    |   —    |
| F16. `install.lock` Guard & Non-Blocked Ops (`doctor`/`migrate`)           |   5    |   5    |   ✓    |   ✓    |
| F17. PM2 Ecosystem Config & `.gitignore` `[Vitest-Primary + E2E-Smoke]`    |   5    |   5    |   —    |   —    |
| F18. Production Deployment Docs & Core Drive/WebDAV/Admin Workflows        |   5    |   5    |   ✓    |   ✓    |

## Notes for M4 & M7 Integration

1. **Concurrency Rule Honored**: `tests/e2e/reset.ts` and `bun run test:e2e` were intentionally NOT run while M1–M6 execute Vitest against the shared database.
2. **M4 WebDAV `/api/webdav` `Destination` Coordination**: `tests/e2e/06-webdav.spec.ts` sets `DAV = ${API_URL}/webdav` (`${WEB_URL}/api/webdav` when `API_URL` is unset), which exercises `COPY`/`MOVE` with `Destination: http://localhost:3001/api/webdav/...`. Ensure M4's `/api/*` proxy normalizes the `Destination` header (`/api/webdav` -> `/webdav`) or `apps/server/src/webdav.ts` strips `/api` so `COPY`/`MOVE` through `/api/webdav` succeeds.
3. **M3 UI Selector Alignment**: `tests/e2e/09-otp-flows.spec.ts` uses accessible role/label selectors aligned with `PROJECT.md § Interface Contracts` and `docs/ui-style-guide.md`; verify live selector alignment when executing `bun run test:e2e` in M7.
