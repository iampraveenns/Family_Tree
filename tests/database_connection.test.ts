import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { createApp } from '../server/src/app.ts';
import { database, redactMongoUris } from '../server/src/config/database.ts';
import { parseEnv, validateMongoUri } from '../server/src/config/index.ts';
import { logger } from '../server/src/utils/logger.ts';
import { startServer } from '../server/src/server.ts';

const app = createApp();

describe('MongoDB Connection Behavior & Startup Safeguards', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalMongoUri = process.env.MONGODB_URI;

  beforeEach(async () => {
    await database.disconnect();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    if (originalMongoUri === undefined) {
      delete process.env.MONGODB_URI;
    } else {
      process.env.MONGODB_URI = originalMongoUri;
    }
    await database.disconnect();
  });

  it('connects to the external MongoDB cluster when MONGODB_URI is configured and never logs credentials or URI', async () => {
    const fakeAtlasUri = 'mongodb+srv://testuser:SuperSecretPass99@cluster0.example.mongodb.net/familyroots?retryWrites=true&w=majority';
    process.env.NODE_ENV = 'production';
    process.env.MONGODB_URI = fakeAtlasUri;

    const connectSpy = vi.spyOn(mongoose, 'connect').mockResolvedValueOnce(mongoose);
    const infoSpy = vi.spyOn(logger, 'info');
    const errorSpy = vi.spyOn(logger, 'error');

    const connected = await database.connect();

    expect(connected).toBe(true);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(connectSpy).toHaveBeenCalledWith(fakeAtlasUri, {
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
    });

    const allLoggedText = JSON.stringify([
      ...infoSpy.mock.calls,
      ...errorSpy.mock.calls,
    ]);
    expect(allLoggedText).not.toContain('SuperSecretPass99');
    expect(allLoggedText).not.toContain('testuser');
    expect(allLoggedText).not.toContain('cluster0.example.mongodb.net');
    expect(allLoggedText).not.toContain('mongodb+srv://');
  });

  it('reports the actual connection error, never falls back to MongoMemoryServer, and stops startup when external MongoDB fails', async () => {
    const fakeAtlasUri = 'mongodb+srv://testuser:SuperSecretPass99@unreachable.example.mongodb.net/familyroots';
    process.env.NODE_ENV = 'development';
    process.env.MONGODB_URI = fakeAtlasUri;

    const driverError = new Error(
      `bad auth : authentication failed for ${fakeAtlasUri}`
    );
    driverError.name = 'MongoServerError';

    const connectSpy = vi.spyOn(mongoose, 'connect').mockRejectedValueOnce(driverError);
    const errorSpy = vi.spyOn(logger, 'error');
    const infoSpy = vi.spyOn(logger, 'info');

    await expect(database.connect()).rejects.toThrow(/bad auth : authentication failed/);

    // Must not silently fall back to MongoMemoryServer (only 1 connect attempt to external URI)
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(connectSpy).toHaveBeenCalledWith(fakeAtlasUri, {
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
    });

    // Startup via startServer() must also fail and not swallow the error
    vi.spyOn(mongoose, 'connect').mockRejectedValueOnce(new Error('querySrv ENOTFOUND cluster0.example.mongodb.net'));
    await expect(startServer()).rejects.toThrow(/querySrv ENOTFOUND/);

    // Logs must report the error without exposing credentials or connection string
    const errorLogs = JSON.stringify(errorSpy.mock.calls);
    const infoLogs = JSON.stringify(infoSpy.mock.calls);
    expect(errorLogs).toContain('MongoServerError');
    expect(errorLogs).toContain('bad auth : authentication failed');
    expect(errorLogs).not.toContain('SuperSecretPass99');
    expect(errorLogs).not.toContain('testuser');
    expect(errorLogs).not.toContain('unreachable.example.mongodb.net');
    expect(infoLogs).not.toContain('Embedded MongoDB Memory Server active');
  });

  it('requires MONGODB_URI in production and fails startup if it is missing', async () => {
    const strongSecret = 'c9f4a8b2e7d1035f6a8c4e9b2d1f7a3c5e8b0d2f4a6c8e0b2d4f6a8c0e2b4d6f';

    expect(() => validateMongoUri('', 'production')).toThrow(/MONGODB_URI environment variable is required in production/);
    expect(() => validateMongoUri(undefined, 'production')).toThrow(/MONGODB_URI environment variable is required in production/);
    expect(() =>
      parseEnv({
        NODE_ENV: 'production',
        JWT_SECRET: strongSecret,
        MONGODB_URI: '',
      })
    ).toThrow(/FATAL DATABASE ERROR: MONGODB_URI/);

    process.env.NODE_ENV = 'production';
    delete process.env.MONGODB_URI;

    const connectSpy = vi.spyOn(mongoose, 'connect');

    await expect(database.connect()).rejects.toThrow(/MONGODB_URI environment variable is required in production/);
    await expect(startServer()).rejects.toThrow(/MONGODB_URI environment variable is required in production/);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it('allows MongoMemoryServer when MONGODB_URI is intentionally absent in local development or tests', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.MONGODB_URI;

    const infoSpy = vi.spyOn(logger, 'info');
    const connected = await database.connect();

    expect(connected).toBe(true);
    expect(database.getStatus().isConnected).toBe(true);

    const infoLogs = JSON.stringify(infoSpy.mock.calls);
    expect(infoLogs).toContain('Embedded MongoDB Memory Server active');
    expect(infoLogs).not.toContain('mongodb://');
  }, 20000);

  it('redacts mongodb and mongodb+srv URIs from arbitrary error strings', () => {
    const raw = 'connect ECONNREFUSED mongodb+srv://user:secret@cluster0.mongodb.net/db and mongodb://admin:pw@127.0.0.1:27017/test';
    const redacted = redactMongoUris(raw);
    expect(redacted).toBe('connect ECONNREFUSED [REDACTED_MONGODB_URI] and [REDACTED_MONGODB_URI]');
    expect(redacted).not.toContain('secret');
    expect(redacted).not.toContain('pw');
  });

  it('/api/health reports disconnected status when Mongoose is not connected', async () => {
    const res = await request(app).get('/api/health');

    expect(res.status).toBe(200);
    expect(res.body.database).toEqual({
      connected: false,
      status: 'offline_fallback',
      provider: 'disconnected',
      name: null,
    });
  });

  it('/api/health reports provider from active in-memory connection even if MONGODB_URI is set afterward', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.MONGODB_URI;
    await database.connect();

    // Even if MONGODB_URI is set in env after connecting to MongoMemoryServer,
    // /api/health must reflect the actual active connection, not the env var.
    process.env.MONGODB_URI = 'mongodb+srv://secretuser:secretpass@cluster0.e2ufmpu.mongodb.net/familyroots';

    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.database.connected).toBe(true);
    expect(res.body.database.provider).toBe('in-memory');
    expect(res.body.database.name).toBe('test');

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('secretuser');
    expect(serialized).not.toContain('secretpass');
    expect(serialized).not.toContain('mongodb+srv://');
    expect(serialized).not.toContain('e2ufmpu.mongodb.net');
  }, 20000);

  it('/api/health reports provider as atlas and database name without leaking URI or host when connected to Atlas', async () => {
    const conn = mongoose.connection as unknown as {
      readyState: number;
      host: string;
      name: string;
      db: { databaseName: string };
      getClient: () => unknown;
    };

    const readyStateSpy = vi.spyOn(conn, 'readyState', 'get').mockReturnValue(1);
    const hostSpy = vi.spyOn(conn, 'host', 'get').mockReturnValue('ac-xyz123-shard-00-00.e2ufmpu.mongodb.net');
    const prevNameDesc = Object.getOwnPropertyDescriptor(conn, 'name');
    Object.defineProperty(conn, 'name', { configurable: true, get: () => 'familyroots' });
    const dbSpy = vi.spyOn(conn, 'db', 'get').mockReturnValue({ databaseName: 'familyroots' });
    const getClientSpy = vi.spyOn(mongoose.connection, 'getClient').mockReturnValue({
      options: { srvHost: 'cluster0.e2ufmpu.mongodb.net' },
      topology: { description: { servers: new Map([['ac-xyz123-shard-00-00.e2ufmpu.mongodb.net:27017', {}]]) } },
    } as never);

    try {
      const res = await request(app).get('/api/health');

      expect(res.status).toBe(200);
      expect(res.body.database).toEqual({
        connected: true,
        status: 'connected',
        provider: 'atlas',
        name: 'familyroots',
      });

      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('mongodb+srv://');
      expect(serialized).not.toContain('e2ufmpu.mongodb.net');
    } finally {
      readyStateSpy.mockRestore();
      hostSpy.mockRestore();
      if (prevNameDesc) {
        Object.defineProperty(conn, 'name', prevNameDesc);
      } else {
        delete (conn as unknown as Record<string, unknown>).name;
      }
      dbSpy.mockRestore();
      getClientSpy.mockRestore();
    }
  });
});
