import mongoose from 'mongoose';

export class DbConnectError extends Error {
  constructor(reason, cause) {
    super(`could not connect to MongoDB: ${reason}`, { cause });
    this.name = 'DbConnectError';
  }
}

export function hideCredentials(text) {
  return String(text).replace(/\/\/[^@/\s]+@/g, '//***@');
}

export async function connectDb(uri, { serverSelectionTimeoutMS = 10_000 } = {}) {
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS });
    await Promise.all(mongoose.modelNames().map((name) => mongoose.model(name).init()));
  } catch (err) {
    await mongoose.disconnect().catch(() => {});
    throw new DbConnectError(hideCredentials(err.message), err);
  }
}

export async function disconnectDb() {
  await mongoose.disconnect();
}
