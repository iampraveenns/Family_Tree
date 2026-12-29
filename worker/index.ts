import mongoose, { type Connection, type Model, Schema, Types } from 'mongoose';
import bcrypt from 'bcryptjs';

/**
 * Cloudflare Worker bindings & secrets for FamilyTree (`familyweb.in`).
 *
 * Configure secrets with:
 *   npx wrangler secret put MONGODB_URI
 *   npx wrangler secret put JWT_SECRET
 *   (optional, if proxying all /api/* requests to a separate Node.js/Express backend)
 *   npx wrangler secret put API_BACKEND_URL
 */
export interface Env {
  ASSETS: {
    fetch(request: Request | string): Promise<Response>;
  };
  /** Optional upstream Node.js/Express backend URL (e.g. Cloud Run service URL) for full /api/* proxying. */
  API_BACKEND_URL?: string;
  /** MongoDB Atlas connection string (used when API_BACKEND_URL is not set). */
  MONGODB_URI?: string;
  /** Primary JWT signing secret (at least 32 characters; matches Express backend JWT_SECRET). */
  JWT_SECRET?: string;
  /** Optional alias accepted by the Worker if JWT_SECRET is not set. */
  SESSION_SECRET?: string;
  /** Optional comma-separated list of allowed cross-origin browser origins. */
  ALLOWED_ORIGINS?: string;
  /** Primary allowed browser origin (matches Express backend CLIENT_URL). */
  CLIENT_URL?: string;
  /** Runtime environment label ("production" | "development" | "test"). */
  NODE_ENV?: string;
}

const MIN_JWT_SECRET_LENGTH = 32;
const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes (matches server/src/utils/security.ts)
const REFRESH_TOKEN_TTL_DAYS = 30;
const WEAK_JWT_SECRETS = new Set([
  'familyroots_jwt_development_secret_change_in_prod',
  'secret',
  'jwt_secret',
  'changeme',
  'default',
  'password',
  'supersecret',
  'development',
]);

const DEFAULT_ADMIN_PERMISSIONS = [
  'MANAGE_FAMILY',
  'MANAGE_MEMBERSHIPS',
  'INVITE_MEMBER',
  'MANAGE_BRANCHES',
  'CREATE_MEMBER',
  'EDIT_MEMBER',
  'DELETE_MEMBER',
  'CREATE_RELATIONSHIP',
  'DELETE_RELATIONSHIP',
  'CREATE_MEMORY',
  'EDIT_MEMORY',
  'DELETE_MEMORY',
  'UPLOAD_MEDIA',
  'DELETE_MEDIA',
  'MANAGE_MILESTONES',
  'EXPORT_ARCHIVE',
  'RESTORE_ARCHIVE',
  'VIEW_AUDIT_LOGS',
  'APPROVE_CHANGES',
  'VIEW_FAMILY',
];

const DEFAULT_VIEWER_PERMISSIONS = ['VIEW_FAMILY'];

const MASTER_LOGIN_PATHS = new Set([
  '/access/masteradmin',
  '/masterlogin',
  '/auth/masterlogin',
  '/auth/masteradmin',
]);

const API_MASTER_LOGIN_PATHS = new Set([
  '/api/access/masteradmin',
  '/api/masterlogin',
  '/api/auth/masterlogin',
  '/api/auth/masteradmin',
]);

type WorkerRole = 'SUPER_ADMIN' | 'ADMIN' | 'VIEWER';

// ---------------------------------------------------------------------------
// Utility Helpers (Web Crypto — zero Node-only dependencies)
// ---------------------------------------------------------------------------

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function getCorsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get('Origin');
  if (!origin) return {};

  const allowed = new Set<string>([
    'https://familyweb.in',
    'https://www.familyweb.in',
    'http://localhost:3000',
    'http://localhost:5173',
  ]);
  if (env.CLIENT_URL?.trim()) {
    allowed.add(env.CLIENT_URL.trim().replace(/\/+$/, ''));
  }
  if (env.ALLOWED_ORIGINS?.trim()) {
    for (const item of env.ALLOWED_ORIGINS.split(',')) {
      const cleaned = item.trim().replace(/\/+$/, '');
      if (cleaned) allowed.add(cleaned);
    }
  }

  let isAllowed = allowed.has(origin.replace(/\/+$/, ''));
  if (!isAllowed) {
    try {
      const reqUrl = new URL(request.url);
      const originUrl = new URL(origin);
      const forwardedHost = request.headers.get('X-Forwarded-Host')?.split(',')[0]?.trim().toLowerCase();
      const originHost = originUrl.host.toLowerCase();
      if (originHost === reqUrl.host.toLowerCase() || (forwardedHost && originHost === forwardedHost)) {
        isAllowed = true;
      }
    } catch {
      isAllowed = false;
    }
  }

  if (!isAllowed) return {};

  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
    Vary: 'Origin',
  };
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  request: Request,
  env: Env,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      ...getCorsHeaders(request, env),
      ...extraHeaders,
    },
  });
}

function sendSuccess(
  request: Request,
  env: Env,
  data: unknown,
  message: string,
  status = 200
): Response {
  return jsonResponse({ success: true, message, data }, status, request, env);
}

function sendError(
  request: Request,
  env: Env,
  code: string,
  message: string,
  status: number,
  extraHeaders: Record<string, string> = {}
): Response {
  return jsonResponse(
    {
      success: false,
      error: {
        code,
        message,
        details: null,
      },
    },
    status,
    request,
    env,
    extraHeaders
  );
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlEncodeString(text: string): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(text));
}

function base64UrlDecodeToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const binary = atob(normalized + '='.repeat(padLen));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

/**
 * Signs an HS256 JWT fully compatible with `jsonwebtoken.verify(token, JWT_SECRET)` on the Express backend.
 */
async function signAccessToken(
  payload: { sub: string; email: string; tokenVersion: number },
  secret: string
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = base64UrlEncodeString(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadB64 = base64UrlEncodeString(
    JSON.stringify({
      sub: payload.sub,
      email: payload.email,
      tokenVersion: payload.tokenVersion,
      iat: nowSec,
      exp: nowSec + ACCESS_TOKEN_TTL_SECONDS,
    })
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput))
  );
  return `${signingInput}.${base64UrlEncodeBytes(sig)}`;
}

async function verifyAccessToken(
  token: string,
  secret: string
): Promise<{ sub: string; email: string; tokenVersion?: number } | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    const header = JSON.parse(new TextDecoder().decode(base64UrlDecodeToBytes(headerB64))) as {
      alg?: string;
    };
    if (header.alg !== 'HS256') return null;

    const key = await importHmacKey(secret);
    const sigBytes = base64UrlDecodeToBytes(sigB64);
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      new TextEncoder().encode(`${headerB64}.${payloadB64}`)
    );
    if (!valid) return null;

    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecodeToBytes(payloadB64))) as {
      sub?: string;
      email?: string;
      tokenVersion?: number;
      exp?: number;
    };
    if (!payload.sub || !payload.email) return null;
    if (typeof payload.exp === 'number' && payload.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return {
      sub: payload.sub,
      email: payload.email,
      tokenVersion: payload.tokenVersion,
    };
  } catch {
    return null;
  }
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function generateRandomHex(byteLength = 40): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function resolveJwtSecret(env: Env): { secret: string | null; error?: string } {
  const raw = (env.JWT_SECRET || env.SESSION_SECRET || '').trim();
  const nodeEnv = (env.NODE_ENV || 'production').trim().toLowerCase();

  if (!raw) {
    return {
      secret: null,
      error: 'Missing JWT_SECRET (or SESSION_SECRET) secret binding.',
    };
  }

  if (nodeEnv === 'production') {
    if (raw.length < MIN_JWT_SECRET_LENGTH) {
      return {
        secret: null,
        error: `JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters in production.`,
      };
    }
    if (WEAK_JWT_SECRETS.has(raw.toLowerCase())) {
      return {
        secret: null,
        error: 'JWT_SECRET cannot use a default or placeholder value in production.',
      };
    }
  }

  return { secret: raw };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isBlockedPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '::1' ||
    h === '0.0.0.0' ||
    h === '169.254.169.254' ||
    h.endsWith('.internal') ||
    h.endsWith('.local')
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

function parseBackendBaseUrl(rawUrl: string | undefined, requestUrl: URL, env: Env): URL | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    // Prevent self-proxy loops
    if (parsed.host.toLowerCase() === requestUrl.host.toLowerCase()) {
      return null;
    }
    const isProduction = (env.NODE_ENV || 'production').trim().toLowerCase() === 'production';
    if (isProduction && isBlockedPrivateHost(parsed.hostname)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function readJsonBody(request: Request): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
  if (contentType && contentType.includes('application/x-www-form-urlencoded')) {
    try {
      const formText = await request.text();
      const params = new URLSearchParams(formText);
      const data: Record<string, unknown> = {};
      params.forEach((v, k) => {
        data[k] = v;
      });
      return { ok: true, data };
    } catch {
      return { ok: false, error: 'Invalid form-encoded request body.' };
    }
  }

  try {
    const text = await request.text();
    if (!text.trim()) {
      return { ok: true, data: {} };
    }
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Request body must be a JSON object.' };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: 'Invalid JSON request body.' };
  }
}

// ---------------------------------------------------------------------------
// Upstream Backend Proxy (when API_BACKEND_URL is configured)
// ---------------------------------------------------------------------------

async function proxyToBackend(request: Request, backendBase: URL, env: Env): Promise<Response> {
  if (request.headers.get('X-FamilyTree-Proxy')) {
    return sendError(
      request,
      env,
      'PROXY_LOOP_DETECTED',
      'Refusing to proxy request because a proxy loop was detected.',
      508
    );
  }

  const incomingUrl = new URL(request.url);
  const targetUrl = new URL(incomingUrl.pathname + incomingUrl.search, backendBase);

  const forwardHeaders = new Headers();
  const allowedHeaderNames = [
    'accept',
    'accept-language',
    'authorization',
    'content-type',
    'cookie',
    'if-modified-since',
    'if-none-match',
    'origin',
    'range',
    'user-agent',
    'x-master-email',
    'x-master-password',
    'x-request-id',
    'x-requested-with',
  ];
  for (const name of allowedHeaderNames) {
    const value = request.headers.get(name);
    if (value) forwardHeaders.set(name, value);
  }
  forwardHeaders.set('X-FamilyTree-Proxy', 'cloudflare-worker');
  forwardHeaders.set('X-Forwarded-Host', incomingUrl.host);
  forwardHeaders.set('X-Forwarded-Proto', incomingUrl.protocol.replace(':', ''));
  const connectingIp = request.headers.get('CF-Connecting-IP');
  if (connectingIp) {
    forwardHeaders.set('X-Forwarded-For', connectingIp);
  }

  try {
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const upstreamResponse = await fetch(targetUrl.toString(), {
      method: request.method,
      headers: forwardHeaders,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
    });

    const responseHeaders = new Headers(upstreamResponse.headers);

    // Explicitly preserve multiple Set-Cookie headers when supported by runtime
    const getSetCookie = (upstreamResponse.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
    if (typeof getSetCookie === 'function') {
      const cookies = getSetCookie.call(upstreamResponse.headers);
      if (cookies.length > 0) {
        responseHeaders.delete('set-cookie');
        for (const cookie of cookies) {
          responseHeaders.append('set-cookie', cookie);
        }
      }
    }

    // Never emit wildcard CORS on credentialed responses
    if (responseHeaders.get('Access-Control-Allow-Origin') === '*') {
      responseHeaders.delete('Access-Control-Allow-Origin');
      responseHeaders.delete('Access-Control-Allow-Credentials');
    }

    const corsHeaders = getCorsHeaders(request, env);
    for (const [key, value] of Object.entries(corsHeaders)) {
      responseHeaders.set(key, value);
    }

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  } catch {
    return sendError(
      request,
      env,
      'BAD_GATEWAY',
      'Unable to reach the configured backend API service.',
      502
    );
  }
}

// ---------------------------------------------------------------------------
// Direct MongoDB Atlas Auth Models & Cached Connection (Isolate-Safe)
// ---------------------------------------------------------------------------

interface SuperAdminDoc {
  _id: Types.ObjectId;
  singletonKey: string;
  email: string;
  passwordHash: string;
}

interface CustomerTenantDoc {
  _id: Types.ObjectId;
  customerId: string;
  customerName: string;
  adminCode: string;
  adminEmail: string;
  adminPasswordHash: string;
  viewerLoginCode: string;
  viewerPasswordHash: string;
  familyTreeName: string;
  familyTreeId: Types.ObjectId;
}

interface UserDoc {
  _id: Types.ObjectId;
  email: string;
  passwordHash: string;
  displayName: string;
  avatar?: string;
  status: 'ACTIVE' | 'INVITED' | 'SUSPENDED';
  role?: WorkerRole;
  familyTreeId?: string;
  tokenVersion: number;
  lastLoginAt?: Date;
}

interface RefreshTokenDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  tokenHash: string;
  familyId?: Types.ObjectId | null;
  expiresAt: Date;
  revokedAt?: Date | null;
  replacedBy?: string | null;
}

interface FamilyMembershipDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  familyId: Types.ObjectId;
  memberId?: Types.ObjectId | null;
  role: string;
  status: 'ACTIVE' | 'INVITED' | 'SUSPENDED';
  permissions: string[];
}

interface FamilyMemberDoc {
  _id: Types.ObjectId;
  familyId: Types.ObjectId;
  linkedUserId?: Types.ObjectId;
  registeredEmail?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  displayName?: string;
  profilePhoto?: string;
}

interface AuditLogDoc {
  _id: Types.ObjectId;
  familyId?: Types.ObjectId | null;
  actorUserId: string;
  action: string;
  entityType: string;
  entityId: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

function getOrCreateModel<T>(name: string, schema: Schema<T>, connection: Connection): Model<T> {
  return (connection.models[name] as Model<T>) || connection.model<T>(name, schema);
}

function getAuthModels(connection: Connection) {
  const SuperAdminCredential = getOrCreateModel<SuperAdminDoc>(
    'SuperAdminCredential',
    new Schema<SuperAdminDoc>(
      {
        singletonKey: { type: String, required: true, unique: true, default: 'MASTER_ADMIN' },
        email: { type: String, required: true, lowercase: true, trim: true },
        passwordHash: { type: String, required: true, trim: true },
      },
      { collection: 'super_admin_credentials', timestamps: true }
    ),
    connection
  );

  const CustomerTenant = getOrCreateModel<CustomerTenantDoc>(
    'CustomerTenant',
    new Schema<CustomerTenantDoc>(
      {
        customerId: { type: String, required: true, unique: true, uppercase: true, trim: true },
        customerName: { type: String, required: true, trim: true },
        adminCode: { type: String, required: true, unique: true, uppercase: true, trim: true },
        adminEmail: { type: String, required: true, lowercase: true, trim: true },
        adminPasswordHash: { type: String, required: true, trim: true },
        viewerLoginCode: { type: String, required: true, unique: true, uppercase: true, trim: true },
        viewerPasswordHash: { type: String, default: '', trim: true },
        familyTreeName: { type: String, required: true, trim: true },
        familyTreeId: { type: Schema.Types.ObjectId, ref: 'Family', required: true, unique: true },
      },
      { collection: 'customer_tenants', timestamps: true }
    ),
    connection
  );

  const User = getOrCreateModel<UserDoc>(
    'User',
    new Schema<UserDoc>(
      {
        email: { type: String, required: true, unique: true, lowercase: true, trim: true },
        passwordHash: { type: String, required: true },
        displayName: { type: String, required: true, trim: true },
        avatar: { type: String, default: '' },
        status: { type: String, enum: ['ACTIVE', 'INVITED', 'SUSPENDED'], default: 'ACTIVE' },
        role: { type: String, default: 'ADMIN' },
        familyTreeId: { type: String },
        tokenVersion: { type: Number, default: 0 },
        lastLoginAt: { type: Date },
      },
      { timestamps: true }
    ),
    connection
  );

  const RefreshToken = getOrCreateModel<RefreshTokenDoc>(
    'RefreshToken',
    new Schema<RefreshTokenDoc>(
      {
        userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
        tokenHash: { type: String, required: true, unique: true, index: true },
        familyId: { type: Schema.Types.ObjectId, ref: 'Family', default: null },
        expiresAt: { type: Date, required: true },
        revokedAt: { type: Date, default: null },
        replacedBy: { type: String, default: null },
      },
      { timestamps: true }
    ),
    connection
  );

  const FamilyMembership = getOrCreateModel<FamilyMembershipDoc>(
    'FamilyMembership',
    new Schema<FamilyMembershipDoc>(
      {
        userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        familyId: { type: Schema.Types.ObjectId, ref: 'Family', required: true },
        memberId: { type: Schema.Types.ObjectId, ref: 'FamilyMember', default: null },
        role: { type: String, default: 'VIEWER' },
        status: { type: String, enum: ['ACTIVE', 'INVITED', 'SUSPENDED'], default: 'ACTIVE' },
        permissions: [{ type: String }],
      },
      { timestamps: true }
    ),
    connection
  );

  const FamilyMember = getOrCreateModel<FamilyMemberDoc>(
    'FamilyMember',
    new Schema<FamilyMemberDoc>(
      {
        familyId: { type: Schema.Types.ObjectId, ref: 'Family', required: true },
        linkedUserId: { type: Schema.Types.ObjectId, ref: 'User' },
        registeredEmail: { type: String },
        email: { type: String },
        firstName: { type: String },
        lastName: { type: String },
        displayName: { type: String },
        profilePhoto: { type: String },
      },
      { strict: false, timestamps: true }
    ),
    connection
  );

  const AuditLog = getOrCreateModel<AuditLogDoc>(
    'AuditLog',
    new Schema<AuditLogDoc>(
      {
        familyId: { type: Schema.Types.ObjectId, ref: 'Family', default: null },
        actorUserId: { type: String, required: true },
        action: { type: String, required: true },
        entityType: { type: String, required: true },
        entityId: { type: String, required: true },
        metadata: { type: Schema.Types.Mixed, default: () => ({}) },
        createdAt: { type: Date, default: Date.now, immutable: true },
      },
      { timestamps: false, versionKey: false }
    ),
    connection
  );

  return {
    SuperAdminCredential,
    CustomerTenant,
    User,
    RefreshToken,
    FamilyMembership,
    FamilyMember,
    AuditLog,
  };
}

let cachedUri = '';
let cachedConnectPromise: Promise<Connection> | null = null;

async function ensureMongoConnection(uri: string): Promise<Connection> {
  const cleanUri = uri.trim();
  if (mongoose.connection.readyState === 1 && cachedUri === cleanUri) {
    return mongoose.connection;
  }

  if (cachedConnectPromise && cachedUri === cleanUri) {
    return cachedConnectPromise;
  }

  mongoose.set('bufferCommands', false);
  cachedUri = cleanUri;
  cachedConnectPromise = (async () => {
    try {
      if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
      }
      await mongoose.connect(cleanUri, {
        serverSelectionTimeoutMS: 8000,
        socketTimeoutMS: 15000,
        maxPoolSize: 2,
      });
      return mongoose.connection;
    } catch (err) {
      cachedConnectPromise = null;
      cachedUri = '';
      throw err;
    }
  })();

  return cachedConnectPromise;
}

async function safeWriteAudit(
  AuditLog: Model<AuditLogDoc>,
  actorUserId: string,
  action: string,
  entityId: string,
  metadata: Record<string, unknown>
): Promise<void> {
  try {
    await AuditLog.create({
      actorUserId,
      action,
      entityType: 'User',
      entityId,
      metadata,
      createdAt: new Date(),
    });
  } catch {
    // Audit write failures must not block auth responses
  }
}

async function issueSessionResponse(
  models: ReturnType<typeof getAuthModels>,
  user: UserDoc & mongoose.Document,
  role: WorkerRole,
  jwtSecret: string,
  request: Request,
  familyTreeId?: string
) {
  if (user.status === 'SUSPENDED') {
    return {
      ok: false as const,
      status: 403,
      code: 'FORBIDDEN',
      message: 'This user account has been suspended. Please contact administrator.',
    };
  }

  user.lastLoginAt = new Date();
  if (user.role !== role || (familyTreeId && user.familyTreeId !== familyTreeId)) {
    user.role = role;
    if (familyTreeId) {
      user.familyTreeId = familyTreeId;
    }
  }
  await user.save();

  const accessToken = await signAccessToken(
    {
      sub: user._id.toString(),
      email: user.email,
      tokenVersion: user.tokenVersion ?? 0,
    },
    jwtSecret
  );

  const rawRefreshToken = generateRandomHex(40);
  const refreshTokenHash = await sha256Hex(rawRefreshToken);
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);

  await models.RefreshToken.create({
    userId: user._id,
    tokenHash: refreshTokenHash,
    expiresAt,
  });

  await safeWriteAudit(models.AuditLog, user._id.toString(), 'USER_LOGIN', user._id.toString(), {
    role,
    ip: request.headers.get('CF-Connecting-IP') || undefined,
    userAgent: request.headers.get('User-Agent') || undefined,
  });

  let linkedMember = await models.FamilyMember.findOne({ linkedUserId: user._id });
  if (!linkedMember && user.email) {
    const cleanEmail = user.email.toLowerCase().trim();
    linkedMember = await models.FamilyMember.findOne({
      $or: [{ registeredEmail: cleanEmail }, { email: cleanEmail }],
    });
    if (linkedMember) {
      linkedMember.linkedUserId = user._id;
      await linkedMember.save();
    }
  }

  const targetFamilyId = familyTreeId || user.familyTreeId;
  if (targetFamilyId && Types.ObjectId.isValid(targetFamilyId)) {
    const famOid = new Types.ObjectId(targetFamilyId);
    const effectiveRole = role === 'SUPER_ADMIN' || role === 'ADMIN' ? 'ADMIN' : 'VIEWER';
    await models.FamilyMembership.findOneAndUpdate(
      { userId: user._id, familyId: famOid },
      {
        $setOnInsert: {
          userId: user._id,
          familyId: famOid,
          role: effectiveRole,
          status: 'ACTIVE',
          permissions: effectiveRole === 'ADMIN' ? DEFAULT_ADMIN_PERMISSIONS : DEFAULT_VIEWER_PERMISSIONS,
          memberId: linkedMember ? linkedMember._id : null,
        },
      },
      { upsert: true }
    );
  }

  const memberships = await models.FamilyMembership.find({ userId: user._id, status: 'ACTIVE' }).lean();
  const resolvedFamilyId =
    familyTreeId ||
    user.familyTreeId ||
    (memberships[0]?.familyId ? memberships[0].familyId.toString() : undefined);

  return {
    ok: true as const,
    data: {
      user: {
        id: user._id.toString(),
        email: user.email,
        displayName: user.displayName,
        avatar: user.avatar || '',
        status: user.status,
        role,
        familyTreeId: resolvedFamilyId,
        lastLoginAt: user.lastLoginAt,
        memberId: linkedMember ? linkedMember._id.toString() : undefined,
        linkedMemberId: linkedMember ? linkedMember._id.toString() : undefined,
      },
      member: linkedMember ? linkedMember.toObject() : undefined,
      memberships,
      accessToken,
      refreshToken: rawRefreshToken,
    },
  };
}

// ---------------------------------------------------------------------------
// Direct Auth Route Handlers
// ---------------------------------------------------------------------------

async function handleDirectHealth(request: Request, env: Env): Promise<Response> {
  const mongoUri = (env.MONGODB_URI || '').trim();
  const jwtCheck = resolveJwtSecret(env);
  let dbConnected = false;
  let dbStatus = mongoUri ? 'disconnected' : 'unconfigured';

  if (mongoUri) {
    try {
      const conn = await ensureMongoConnection(mongoUri);
      dbConnected = conn.readyState === 1;
      dbStatus = dbConnected ? 'connected' : 'disconnected';
    } catch {
      dbConnected = false;
      dbStatus = 'connection_error';
    }
  }

  return sendSuccess(
    request,
    env,
    {
      runtime: 'cloudflare-worker',
      mode: 'direct-auth',
      status: dbConnected && Boolean(jwtCheck.secret) ? 'ok' : 'degraded',
      database: {
        connected: dbConnected,
        status: dbStatus,
      },
      authConfigured: Boolean(jwtCheck.secret),
      fullApiProxyConfigured: false,
    },
    'FamilyRoots Worker API is running'
  );
}

async function getReadyAuthContext(request: Request, env: Env) {
  const mongoUri = (env.MONGODB_URI || '').trim();
  const jwtCheck = resolveJwtSecret(env);
  const missing: string[] = [];
  if (!mongoUri) missing.push('MONGODB_URI');
  if (!jwtCheck.secret) missing.push('JWT_SECRET');

  if (missing.length > 0) {
    return {
      ok: false as const,
      response: sendError(
        request,
        env,
        'SERVICE_UNAVAILABLE',
        `Authentication backend is not configured on Cloudflare Workers. Set ${missing.join(' and ')} as Worker secrets (or set API_BACKEND_URL to proxy to the Node.js server).`,
        503
      ),
    };
  }

  try {
    const conn = await ensureMongoConnection(mongoUri);
    const models = getAuthModels(conn);
    return { ok: true as const, models, jwtSecret: jwtCheck.secret! };
  } catch {
    return {
      ok: false as const,
      response: sendError(
        request,
        env,
        'DATABASE_UNAVAILABLE',
        'Unable to connect to MongoDB Atlas from the Worker runtime. Check MONGODB_URI and Atlas Network Access (allow 0.0.0.0/0 for Cloudflare Workers).',
        503
      ),
    };
  }
}

async function handleDirectLogin(request: Request, env: Env, masterOnly = false): Promise<Response> {
  if (request.method !== 'POST') {
    return sendError(
      request,
      env,
      'METHOD_NOT_ALLOWED',
      `Method ${request.method} is not allowed on this endpoint. Use POST.`,
      405,
      { Allow: 'POST, OPTIONS' }
    );
  }

  const parsed = await readJsonBody(request);
  if ('error' in parsed) {
    return sendError(request, env, 'VALIDATION_ERROR', parsed.error, 400);
  }

  const body = parsed.data;
  const rawIdentifier = masterOnly
    ? body.email ?? body.identifier ?? body.username ?? body.adminEmail
    : body.email ?? body.identifier ?? body.viewerCode;
  const rawPassword = masterOnly ? body.password ?? body.adminPassword : body.password;

  const identifier = asTrimmedString(rawIdentifier).toLowerCase();
  const password = asTrimmedString(rawPassword);

  if (!identifier || !password) {
    return sendError(
      request,
      env,
      'VALIDATION_ERROR',
      masterOnly
        ? 'Master Admin email and password are required.'
        : 'Both login code and password are required.',
      400
    );
  }

  const ctx = await getReadyAuthContext(request, env);
  if (!ctx.ok) return ctx.response;
  const { models, jwtSecret } = ctx;

  // 1. Master Admin (stored in MongoDB super_admin_credentials)
  const superCreds = await models.SuperAdminCredential.findOne({ singletonKey: 'MASTER_ADMIN' });
  const activeSuperEmail = (superCreds?.email || 'superadmin@familyroots.heritage').toLowerCase().trim();
  const isDefaultSuperEmail = activeSuperEmail === 'superadmin@familyroots.heritage';
  const isSuperAdminIdentifier =
    identifier === activeSuperEmail ||
    (isDefaultSuperEmail &&
      (identifier === 'superadmin@familyroots.heritage' ||
        identifier === 'superadmin' ||
        identifier === 'masteradmin@familyroots.heritage' ||
        identifier === 'masteradmin' ||
        identifier === 'master'));

  if (masterOnly || isSuperAdminIdentifier) {
    if (!isSuperAdminIdentifier || !superCreds?.passwordHash) {
      await safeWriteAudit(models.AuditLog, 'unauthenticated', 'SECURITY_VIOLATION', identifier, {
        attempt: 'MASTER_ADMIN_LOGIN_FAILURE',
        email: identifier,
      });
      return sendError(
        request,
        env,
        'UNAUTHORIZED',
        'Invalid Master Admin email or password. Please verify your credentials and try again.',
        401
      );
    }

    const valid = await bcrypt.compare(password, superCreds.passwordHash);
    if (!valid) {
      await safeWriteAudit(models.AuditLog, 'unauthenticated', 'SECURITY_VIOLATION', identifier, {
        attempt: 'MASTER_ADMIN_LOGIN_FAILURE',
        email: identifier,
      });
      return sendError(
        request,
        env,
        'UNAUTHORIZED',
        'Invalid Master Admin email or password. Please verify your credentials and try again.',
        401
      );
    }

    let superUser =
      (await models.User.findOne({ email: activeSuperEmail })) ||
      (await models.User.findOne({ role: 'SUPER_ADMIN' }));

    if (!superUser) {
      superUser = await models.User.create({
        email: activeSuperEmail,
        passwordHash: superCreds.passwordHash,
        displayName: 'Platform Master Admin',
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      });
    }

    const issued = await issueSessionResponse(models, superUser, 'SUPER_ADMIN', jwtSecret, request);
    if (!issued.ok) {
      return sendError(request, env, issued.code, issued.message, issued.status);
    }
    return sendSuccess(request, env, issued.data, 'Master Admin login successful');
  }

  // 2. Customer Admin (stored in MongoDB customer_tenants)
  const upperCode = identifier.toUpperCase();
  const safeIdRegex = new RegExp(`^${escapeRegex(identifier)}$`, 'i');
  const adminTenant = await models.CustomerTenant.findOne({
    $or: [{ adminCode: upperCode }, { adminEmail: identifier }, { adminCode: safeIdRegex }],
  });

  if (adminTenant) {
    const valid = Boolean(adminTenant.adminPasswordHash) && (await bcrypt.compare(password, adminTenant.adminPasswordHash));
    if (!valid) {
      await safeWriteAudit(models.AuditLog, 'unauthenticated', 'SECURITY_VIOLATION', identifier, {
        attempt: 'ADMIN_LOGIN_FAILURE',
        email: identifier,
      });
      return sendError(
        request,
        env,
        'UNAUTHORIZED',
        'Invalid login code or password. Please verify your credentials and try again.',
        401
      );
    }

    const tenantFamilyId = adminTenant.familyTreeId.toString();
    let adminUser = await models.User.findOne({ email: adminTenant.adminEmail.toLowerCase().trim() });
    if (!adminUser) {
      adminUser = await models.User.create({
        email: adminTenant.adminEmail.toLowerCase().trim(),
        passwordHash: adminTenant.adminPasswordHash,
        displayName: adminTenant.customerName,
        role: 'ADMIN',
        familyTreeId: tenantFamilyId,
        status: 'ACTIVE',
      });
    }

    if (adminUser.status === 'SUSPENDED') {
      return sendError(
        request,
        env,
        'UNAUTHORIZED',
        'This account has been deactivated. Please contact Master Admin.',
        401
      );
    }

    const issued = await issueSessionResponse(models, adminUser, 'ADMIN', jwtSecret, request, tenantFamilyId);
    if (!issued.ok) {
      return sendError(request, env, issued.code, issued.message, issued.status);
    }
    return sendSuccess(request, env, issued.data, 'Login successful');
  }

  // 3. Shared Viewer (stored in MongoDB customer_tenants)
  const viewerTenant = await models.CustomerTenant.findOne({
    $or: [{ viewerLoginCode: upperCode }, { viewerLoginCode: safeIdRegex }],
  });

  if (viewerTenant || identifier === 'viewer@familyroots.heritage' || identifier === 'viewer') {
    let valid = false;
    if (viewerTenant?.viewerPasswordHash) {
      valid = await bcrypt.compare(password, viewerTenant.viewerPasswordHash);
    } else if (!viewerTenant) {
      const legacyViewer = await models.User.findOne({ email: 'viewer@familyroots.heritage' });
      if (legacyViewer && legacyViewer.status === 'ACTIVE' && legacyViewer.passwordHash) {
        valid = await bcrypt.compare(password, legacyViewer.passwordHash);
      }
    }

    if (!valid) {
      await safeWriteAudit(models.AuditLog, 'unauthenticated', 'SECURITY_VIOLATION', identifier, {
        attempt: 'VIEWER_LOGIN_FAILURE',
        email: identifier,
      });
      return sendError(
        request,
        env,
        'UNAUTHORIZED',
        'Invalid login code or password. Please verify your credentials and try again.',
        401
      );
    }

    const targetFamilyId = viewerTenant?.familyTreeId?.toString();
    const viewerEmail = viewerTenant
      ? `${viewerTenant.viewerLoginCode.toLowerCase()}@familyroots.heritage`
      : 'viewer@familyroots.heritage';
    let viewerUser = await models.User.findOne({ email: viewerEmail });

    if (!viewerUser && viewerTenant) {
      viewerUser = await models.User.create({
        email: viewerEmail,
        passwordHash: viewerTenant.viewerPasswordHash,
        displayName: `${viewerTenant.familyTreeName} Viewer`,
        role: 'VIEWER',
        familyTreeId: targetFamilyId,
        status: 'ACTIVE',
      });
    }

    if (viewerUser) {
      if (viewerUser.status === 'SUSPENDED') {
        return sendError(
          request,
          env,
          'UNAUTHORIZED',
          'This viewer account has been deactivated. Please contact Master Admin.',
          401
        );
      }
      const issued = await issueSessionResponse(models, viewerUser, 'VIEWER', jwtSecret, request, targetFamilyId);
      if (!issued.ok) {
        return sendError(request, env, issued.code, issued.message, issued.status);
      }
      return sendSuccess(request, env, issued.data, 'Login successful');
    }
  }

  // 4. Direct User Account lookup in MongoDB
  const user = await models.User.findOne({ email: identifier });
  if (user && user.passwordHash) {
    if (user.status === 'SUSPENDED') {
      return sendError(
        request,
        env,
        'UNAUTHORIZED',
        'This user account has been deactivated. Please contact administrator.',
        401
      );
    }
    const valid = await bcrypt.compare(password, user.passwordHash);
    if (valid) {
      const issued = await issueSessionResponse(
        models,
        user,
        (user.role as WorkerRole) || 'ADMIN',
        jwtSecret,
        request,
        user.familyTreeId
      );
      if (!issued.ok) {
        return sendError(request, env, issued.code, issued.message, issued.status);
      }
      return sendSuccess(request, env, issued.data, 'Login successful');
    }
  }

  await safeWriteAudit(models.AuditLog, 'unauthenticated', 'SECURITY_VIOLATION', identifier, {
    attempt: 'LOGIN_FAILURE',
    email: identifier,
  });

  return sendError(
    request,
    env,
    'UNAUTHORIZED',
    'Account not registered or invalid credentials. Please sign up or contact Master Admin.',
    401
  );
}

async function handleDirectRefresh(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return sendError(request, env, 'METHOD_NOT_ALLOWED', 'Use POST for token refresh.', 405, {
      Allow: 'POST, OPTIONS',
    });
  }

  const parsed = await readJsonBody(request);
  if ('error' in parsed) {
    return sendError(request, env, 'VALIDATION_ERROR', parsed.error, 400);
  }
  const rawToken = asTrimmedString(parsed.data.refreshToken);
  if (!rawToken) {
    return sendError(request, env, 'VALIDATION_ERROR', 'Refresh token is required.', 400);
  }

  const ctx = await getReadyAuthContext(request, env);
  if (!ctx.ok) return ctx.response;
  const { models, jwtSecret } = ctx;

  const tokenHash = await sha256Hex(rawToken);
  const existing = await models.RefreshToken.findOne({ tokenHash });
  if (!existing || existing.revokedAt || existing.expiresAt <= new Date()) {
    return sendError(request, env, 'UNAUTHORIZED', 'Invalid or expired refresh token.', 401);
  }

  const user = await models.User.findById(existing.userId);
  if (!user || user.status === 'SUSPENDED') {
    return sendError(request, env, 'UNAUTHORIZED', 'Account is no longer active.', 401);
  }

  const newRawRefresh = generateRandomHex(40);
  const newHash = await sha256Hex(newRawRefresh);
  existing.revokedAt = new Date();
  existing.replacedBy = newHash;
  await existing.save();

  await models.RefreshToken.create({
    userId: user._id,
    tokenHash: newHash,
    familyId: existing.familyId ?? null,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000),
  });

  const accessToken = await signAccessToken(
    {
      sub: user._id.toString(),
      email: user.email,
      tokenVersion: user.tokenVersion ?? 0,
    },
    jwtSecret
  );

  return sendSuccess(request, env, { accessToken, refreshToken: newRawRefresh }, 'Token refreshed successfully');
}

async function handleDirectLogout(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return sendError(request, env, 'METHOD_NOT_ALLOWED', 'Use POST for logout.', 405, {
      Allow: 'POST, OPTIONS',
    });
  }

  const parsed = await readJsonBody(request);
  const rawToken = parsed.ok ? asTrimmedString(parsed.data.refreshToken) : '';

  if (rawToken && (env.MONGODB_URI || '').trim()) {
    try {
      const conn = await ensureMongoConnection(env.MONGODB_URI!);
      const models = getAuthModels(conn);
      const tokenHash = await sha256Hex(rawToken);
      await models.RefreshToken.updateOne({ tokenHash }, { $set: { revokedAt: new Date() } });
    } catch {
      // Logout succeeds client-side even if DB revocation cannot complete
    }
  }

  return sendSuccess(request, env, { loggedOut: true }, 'Logged out successfully');
}

async function handleDirectMe(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') {
    return sendError(request, env, 'METHOD_NOT_ALLOWED', 'Use GET for /api/auth/me.', 405, {
      Allow: 'GET, OPTIONS',
    });
  }

  const authHeader = request.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    return sendError(request, env, 'UNAUTHORIZED', 'Authentication token is required.', 401);
  }
  const token = authHeader.slice(7).trim();

  const ctx = await getReadyAuthContext(request, env);
  if (!ctx.ok) return ctx.response;
  const { models, jwtSecret } = ctx;

  const claims = await verifyAccessToken(token, jwtSecret);
  if (!claims || !Types.ObjectId.isValid(claims.sub)) {
    return sendError(request, env, 'UNAUTHORIZED', 'Invalid or expired access token.', 401);
  }

  const user = await models.User.findById(claims.sub);
  if (!user || user.status === 'SUSPENDED') {
    return sendError(request, env, 'UNAUTHORIZED', 'Account not found or suspended.', 401);
  }
  if (typeof claims.tokenVersion === 'number' && claims.tokenVersion !== (user.tokenVersion ?? 0)) {
    return sendError(request, env, 'UNAUTHORIZED', 'Session has been invalidated. Please sign in again.', 401);
  }

  const memberships = await models.FamilyMembership.find({ userId: user._id, status: 'ACTIVE' }).lean();
  return sendSuccess(
    request,
    env,
    {
      user: {
        id: user._id.toString(),
        email: user.email,
        displayName: user.displayName,
        avatar: user.avatar || '',
        status: user.status,
        role: user.role || 'VIEWER',
        familyTreeId: user.familyTreeId,
        lastLoginAt: user.lastLoginAt,
      },
      memberships,
    },
    'Current user profile retrieved'
  );
}

// ---------------------------------------------------------------------------
// Cloudflare Worker Entrypoint
// ---------------------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const isApiRoute = pathname === '/api' || pathname.startsWith('/api/');
    const isMasterLoginPath = MASTER_LOGIN_PATHS.has(pathname);

    // Let browser navigations to /access/masteradmin load the SPA HTML
    const acceptHeader = (request.headers.get('Accept') || '').toLowerCase();
    const isMasterPortalHtmlGet =
      isMasterLoginPath &&
      request.method === 'GET' &&
      !url.searchParams.has('email') &&
      !url.searchParams.has('identifier') &&
      !url.searchParams.has('password') &&
      acceptHeader.includes('text/html');

    if ((!isApiRoute && !isMasterLoginPath) || isMasterPortalHtmlGet) {
      return env.ASSETS.fetch(request);
    }

    // Handle CORS preflight cleanly for API requests
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...getCorsHeaders(request, env),
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    // Mode 1: Proxy ALL /api/* & master-login API calls to the configured Node.js/Express backend
    if ((env.API_BACKEND_URL || '').trim()) {
      const backendBase = parseBackendBaseUrl(env.API_BACKEND_URL, url, env);
      if (!backendBase) {
        return sendError(
          request,
          env,
          'CONFIGURATION_ERROR',
          'API_BACKEND_URL is invalid or points to a disallowed host.',
          500
        );
      }
      return proxyToBackend(request, backendBase, env);
    }

    // Mode 2: Direct Cloudflare Worker auth & health routes backed by MongoDB Atlas
    if (pathname === '/api/health') {
      return handleDirectHealth(request, env);
    }
    if (pathname === '/api/auth/login') {
      return handleDirectLogin(request, env, false);
    }
    if (API_MASTER_LOGIN_PATHS.has(pathname) || isMasterLoginPath) {
      return handleDirectLogin(request, env, true);
    }
    if (pathname === '/api/auth/refresh') {
      return handleDirectRefresh(request, env);
    }
    if (pathname === '/api/auth/logout') {
      return handleDirectLogout(request, env);
    }
    if (pathname === '/api/auth/me') {
      return handleDirectMe(request, env);
    }
    if (pathname === '/api/auth/register') {
      return sendError(
        request,
        env,
        'FORBIDDEN',
        'Public registration is disabled. All Admin and Viewer accounts must be provisioned exclusively by the Master Admin.',
        403
      );
    }
    if (pathname === '/api/auth/demo-session') {
      return sendError(
        request,
        env,
        'FORBIDDEN',
        'Demo sessions are disabled in production. Please sign in with valid credentials.',
        403
      );
    }

    return sendError(
      request,
      env,
      'SERVICE_UNAVAILABLE',
      `Endpoint ${request.method} ${pathname} requires the Node.js API server. Configure the API_BACKEND_URL secret in Cloudflare Workers to proxy all /api/* requests.`,
      503
    );
  },
};
