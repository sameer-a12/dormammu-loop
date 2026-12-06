import { beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDb, disconnectDb } from '../../server/db.js';
export function useMemoryMongo() {
  let server;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await connectDb(server.getUri('dormammu-test'));
  });

  afterEach(async () => {
    const collections = Object.values(mongoose.connection.collections);
    await Promise.all(collections.map((collection) => collection.deleteMany({})));
  });

  afterAll(async () => {
    await disconnectDb();
    await server?.stop();
  });
}
