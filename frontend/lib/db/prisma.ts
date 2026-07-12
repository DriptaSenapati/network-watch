import { PrismaClient } from "@/generated/prisma/client";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";

// Prisma 7's generated client requires an explicit driver adapter (no more implicit
// datasource-url resolution at `new PrismaClient()` time). better-sqlite3 talks to the
// exact same local file backend/datastore/client.py owns — see DATABASE_URL in .env,
// which uses the same "file:../network_watch.db" value the schema was introspected from.
const dbPath = (process.env.DATABASE_URL ?? "file:../network_watch.db").replace(/^file:/, "");
const adapter = new PrismaBetterSqlite3({ url: dbPath });

// Lazy singleton, mirroring backend/datastore/client.py's own `get_connection()`
// pattern — one shared connection to network_watch.db, not one per import. Cached on
// `globalThis` so Next.js dev-mode hot reload doesn't open a new connection per edit.
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? new PrismaClient({ adapter });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
