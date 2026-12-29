# FamilyRoots Full Backend Deployment Guide (Render + Cloudflare Workers)

This guide connects your existing **Node.js + Express backend on Render** to your **Cloudflare Worker (`family-tree`)** serving `https://familyweb.in`, while preserving your existing **MongoDB Atlas** database and **Appwrite Cloud** media storage.

---

## Architecture Overview

```text
Browser (https://familyweb.in / https://www.familyweb.in)
        │
        ▼
Cloudflare Worker (`family-tree`, wrangler.jsonc)
  ├── Static SPA routes  ──► ./dist (Vite build via `npm run build:client`)
  └── /api/* & master-admin API routes
        │  (forwarded when API_BACKEND_URL is set)
        ▼
Render Node.js Web Service (`npm start` -> `node dist/server.cjs`)
  ├── MongoDB Atlas (MONGODB_URI)
  └── Appwrite Cloud Storage (APPWRITE_*)
```

> **Production entry point:** `server.ts` (bundled by `npm run build` into `dist/server.cjs`). It mounts all 20 route modules under `server/src/routes/index.ts`, binds `0.0.0.0:${PORT || 3000}`, and skips automatic seed/migration scripts when `NODE_ENV=production`.

---

## 1. GitHub Repository Connection

1. Review your local changes and commit/push them to `https://github.com/iampraveenns/Family_Tree` on branch **`main`**.
2. In the **Render Dashboard**, click **New + → Web Service**.
3. Connect GitHub and select **`iampraveenns/Family_Tree`**, branch **`main`**.

---

## 2. Render Web Service Configuration

- **Environment / Runtime**: `Node`
- **Branch**: `main`
- **Root Directory**: *(leave blank — repository root)*
- **Health Check Path**: `/api/health`
- **Auto-Deploy**: Enabled on `main` (recommended)

---

## 3. Build Command

```bash
npm ci && npm run build
```

This installs dependencies, builds the Vite frontend into `dist/`, and bundles `server.ts` into `dist/server.cjs`.

> **Lockfile note:** `npm ci` requires a committed `package-lock.json` in GitHub. This workspace currently contains `bun.lock` without `package-lock.json`. Before deploying with `npm ci`, generate and commit `package-lock.json` (`npm install --package-lock-only`), or temporarily use `npm install && npm run build` as the Render Build Command.

---

## 4. Start Command

```bash
npm start
```

This executes `node dist/server.cjs`, binding to `0.0.0.0` on `process.env.PORT || 3000`.

---

## 5. Required Render Environment Variables

Configure these strictly under **Render → Your Service → Environment** (never commit values to GitHub or `wrangler.jsonc`):

| Variable | Required | Value / Notes |
| --- | --- | --- |
| `NODE_ENV` | Yes | `production` |
| `MONGODB_URI` | Yes | Your existing MongoDB Atlas connection string (keep the same database name to preserve all collections/data). |
| `JWT_SECRET` | Yes | Cryptographically strong secret, **at least 32 characters**. Use the **same** value as any existing production tokens you want to stay valid. |
| `CLIENT_URL` | Yes | `https://familyweb.in` |
| `ALLOWED_ORIGINS` | Optional | Comma-separated extra origins if needed (e.g., `https://www.familyweb.in`). Both `https://familyweb.in` and `https://www.familyweb.in` are already allowlisted. |
| `TRUST_PROXY_HOPS` | Optional | Default in production is `2` (Cloudflare → Render → Express). Leave unset unless your proxy hop count changes. |
| `STORAGE_PROVIDER` | Yes | `appwrite` |
| `APPWRITE_ENDPOINT` | Yes | Your Appwrite Cloud endpoint URL (e.g., `https://<region>.cloud.appwrite.io/v1` — no `<REGION>` placeholder). |
| `APPWRITE_PROJECT_ID` | Yes | Your existing Appwrite project ID. |
| `APPWRITE_BUCKET_ID` | Yes | Your existing Appwrite storage bucket ID. |
| `APPWRITE_API_KEY` | Yes | Your Appwrite server API key (backend only — never expose to frontend). |
| `LOG_LEVEL` | Optional | `info` |
| `AUTH_RATE_LIMIT_MAX` | Optional | `15` (failed auth attempts per 15-minute window per IP). |
| `STORAGE_SIGNED_URL_EXPIRES_SECONDS` | Optional | `3600` |
| `MAX_FILE_SIZE_BYTES` | Optional | Defaults to server setting; set only if you need a custom cap. |
| `GEMINI_API_KEY` | Optional | Only if AI features are enabled. |

---

## 6. MongoDB Atlas Configuration

1. Keep your existing `MONGODB_URI` pointing at the **same database name** already storing your users, tenants, families, members, relationships, notifications, memories, and media metadata.
2. In **MongoDB Atlas → Network Access**, allow Render's outbound IPs (or `0.0.0.0/0` if you use dynamic Render egress IPs).
3. In production (`NODE_ENV=production`), the Express server **fails fast** if `MONGODB_URI` is missing or unreachable — it never silently switches to an in-memory database, and it never runs automatic seed or migration scripts on startup.

---

## 7. Appwrite Configuration

- Set `STORAGE_PROVIDER=appwrite` along with your existing `APPWRITE_ENDPOINT`, `APPWRITE_PROJECT_ID`, `APPWRITE_BUCKET_ID`, and `APPWRITE_API_KEY` on **Render only**.
- Appwrite credentials are never exposed in frontend bundles or `/api/health`.
- Existing media IDs, bucket IDs, and signed `/api/media/:mediaId/...` URLs continue working unchanged.

---

## 8. Backend Health Check (Render)

Once Render deploys, verify the backend directly before connecting Cloudflare:

```bash
curl -i https://<your-render-service>.onrender.com/api/health
```

Expected HTTP `200` response (no secrets or URIs included):

```json
{
  "success": true,
  "message": "FamilyRoots API is running",
  "data": {
    "runtime": "nodejs-express",
    "status": "ok",
    "database": {
      "connected": true,
      "status": "connected",
      "provider": "atlas"
    },
    "storage": {
      "provider": "appwrite",
      "configured": true
    }
  }
}
```

If MongoDB is disconnected in production, `/api/health` returns HTTP `503` with `success: false` so Render accurately marks the instance unhealthy.

---

## 9. Cloudflare Worker `API_BACKEND_URL` Configuration

Configure these separately under **Cloudflare Dashboard → Workers & Pages → `family-tree` → Settings → Variables and Secrets (Production)** — **do not** put them in `wrangler.jsonc` or frontend `VITE_*` variables:

| Variable / Secret | Location | Value |
| --- | --- | --- |
| `API_BACKEND_URL` | Cloudflare Runtime **Secret** (or Variable) | Your Render service base URL, e.g., `https://<your-render-service>.onrender.com` (no trailing slash, no `/api`). |
| `NODE_ENV` | `wrangler.jsonc` `vars` (already set) | `production` |
| `CLIENT_URL` | `wrangler.jsonc` `vars` (already set) | `https://familyweb.in` |

Or set the secret from your terminal:

```bash
npx wrangler secret put API_BACKEND_URL
```

### Custom Domains (`familyweb.in` & `www.familyweb.in`)

- Ensure **both** `familyweb.in` and `www.familyweb.in` are configured in Cloudflare: either attach `www.familyweb.in` to the same `family-tree` Worker or add a Cloudflare Redirect Rule redirecting `https://www.familyweb.in/*` → `https://familyweb.in/$1` (`301`).
- Deploy frontend + Worker updates with:

```bash
npx wrangler deploy
```

(`wrangler.jsonc` automatically runs `npm run build:client`.)

> **Difference between Render and Cloudflare variables:**
> - **Render** holds the backend secrets: `MONGODB_URI`, `JWT_SECRET`, `APPWRITE_*`, `STORAGE_PROVIDER`, `CLIENT_URL`, `ALLOWED_ORIGINS`.
> - **Cloudflare Worker** only needs `API_BACKEND_URL` (plus the non-secret `NODE_ENV` and `CLIENT_URL` already in `wrangler.jsonc`) so all `/api/*` requests proxy cleanly to Render. Do **not** set `VITE_API_BASE_URL` when using same-origin Worker proxying.

---

## 10. Final Deployment Verification

After setting `API_BACKEND_URL` on Cloudflare and deploying:

```bash
# Confirm Cloudflare Worker is now proxying to Render (runtime should be "nodejs-express")
curl -i https://familyweb.in/api/health

# Confirm protected API routes reach Express (401 JSON when unauthenticated, NOT 503 or 405)
curl -i https://familyweb.in/api/families

# Confirm login returns proper JSON (401 on invalid credentials, 200 on valid credentials)
curl -i -X POST https://familyweb.in/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"ADM-0000","password":"wrong-password"}'
```

Then sign in at `https://familyweb.in` and verify in DevTools → **Network** that:
1. `POST /api/auth/login` returns `200` JSON.
2. `GET /api/families` returns `200` JSON.
3. `GET /api/families/:familyId/tree` returns `200` JSON.
4. `GET /api/families/:familyId/notifications` returns `200` JSON.
5. Profile photos and Memory Vault media load cleanly from Appwrite via `/api/media/:mediaId/...`.
