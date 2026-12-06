import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDb, disconnectDb, DbConnectError, hideCredentials } from '../server/db.js';

let server;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
});

afterAll(async () => {
  await disconnectDb();
  await server?.stop();
});

afterEach(async () => {
  await disconnectDb();
  if (mongoose.modelNames().includes('DbTestThing')) mongoose.deleteModel('DbTestThing');
});

describe('hideCredentials', () => {
  it('replaces "//user:password@" with "//***@"', () => {
    expect(hideCredentials('failed for mongodb+srv://alice:s3cret@host/db')).toBe(
      'failed for mongodb+srv://***@host/db',
    );
    expect(hideCredentials('no credentials here')).toBe('no credentials here');
  });
});

describe('connectDb / disconnectDb', () => {
  it('connects and disconnects', async () => {
    await connectDb(server.getUri('dbtest'));
    expect(mongoose.connection.readyState).toBe(1);
    await disconnectDb();
    expect(mongoose.connection.readyState).toBe(0); 
  });

  it('waits until model indexes are built (Model.init)', async () => {
    const schema = new mongoose.Schema({ key: String });
    schema.index({ key: 1 }, { unique: true });
    const Thing = mongoose.model('DbTestThing', schema);

    await connectDb(server.getUri('dbtest'));
    const indexes = await Thing.collection.indexes();
    expect(indexes).toContainEqual(expect.objectContaining({ key: { key: 1 }, unique: true }));
  });

  it('fails with DbConnectError and never shows the password', async () => {
    const uri = 'mongodb://alice:s3cret@127.0.0.1:1/x';
    const err = await connectDb(uri, { serverSelectionTimeoutMS: 500 }).catch((e) => e);

    expect(err).toBeInstanceOf(DbConnectError);
    expect(err.message).toMatch(/^could not connect to MongoDB: /);
    expect(err.message).not.toContain('s3cret');
    expect(err.cause).toBeInstanceOf(Error);
    expect(mongoose.connection.readyState).toBe(0);
  });
});
