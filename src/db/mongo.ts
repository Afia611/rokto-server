import { MongoClient, type Db } from "mongodb";
import { getEnv } from "../config/env.js";

let client: MongoClient | null = null;
let connecting: Promise<MongoClient> | null = null;


export async function connectToDatabase(): Promise<Db> {
  const env = getEnv();
  if (client) return client.db(env.mongodbDbName);

  if (!connecting) {
    const nextClient = new MongoClient(env.mongodbUri, {
      appName: "blood-donation-server",
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 10_000,
    });
    connecting = nextClient
      .connect()
      .then((connected) => {
        client = connected;
        return connected;
      })
      .catch((error: unknown) => {
        connecting = null;
        void nextClient.close().catch(() => undefined);
        throw error;
      });
  }

  const connected = await connecting;
  return connected.db(env.mongodbDbName);
}

export function getDb(): Db {
  if (!client) {
    throw new Error("Database is not connected. Call connectToDatabase() first.");
  }
  return client.db(getEnv().mongodbDbName);
}

export async function closeDatabase(): Promise<void> {
  const current = client;
  client = null;
  connecting = null;
  if (current) {
    await current.close();
  }
}
