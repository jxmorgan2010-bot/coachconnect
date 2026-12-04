/**
 * Test-only. Import it FIRST in a *.db-test.ts file, before anything that imports ./prisma: it
 * installs the app's shared Prisma client (the slot src/lib/prisma.ts reuses), pointed at the
 * scratch database but reporting errors the way production's database does.
 *
 * Why: production runs on Turso over the network, and Turso's driver doesn't pass on SQLite's
 * error number. A duplicate (unique constraint) then can't be recognised, so Prisma reports it as
 * P2010/P2039 instead of P2002. A local database file always says P2002, so local tests can't
 * see the difference without this.
 *
 * It also has a starting line (`startingLine`) to make racing callers collide every time.
 */
import { PrismaClient } from "../generated/prisma/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";

const url = process.env.DATABASE_URL ?? "";
if (!url.startsWith("file:") || /(^|[\\/:])dev\.db$/.test(url)) {
  throw new Error("Refusing to run: point DATABASE_URL at a scratch copy (not dev.db).");
}

type Query = { sql: string; args?: unknown[] };
type Line = { matches: (sql: string) => boolean; waiting: number; release: () => void; released: Promise<void> };
const lines: Line[] = [];
const GIVE_UP_MS = 5000;

/**
 * The next `racers` reads whose SQL `matches` wait for each other after reading, so every racer
 * sees the database as it was before any of them writes. `crossed()` says whether they all did:
 * assert it, so a matcher that never matches fails the test instead of passing by luck. A racer
 * left waiting alone gives up after a few seconds rather than hang the test.
 * Start the racers a few milliseconds apart (`soon`): Prisma merges lookups made in the same
 * instant into one query, which separate requests in production never are.
 */
export function startingLine(racers: number, matches: (sql: string) => boolean): { crossed: () => boolean } {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const line: Line = { matches, waiting: racers, release, released };
  lines.push(line);
  return { crossed: () => line.waiting === 0 };
}

/** Runs `f` a few milliseconds from now, so its first lookup is a query of its own. */
export function soon<T>(f: () => Promise<T>): Promise<T> {
  return new Promise((resolve) => setTimeout(resolve, 20)).then(f);
}

async function afterRead(sql: string) {
  if (!/^\s*SELECT/i.test(sql)) return;
  const line = lines.find((l) => l.waiting > 0 && l.matches(sql));
  if (!line) return;
  if (/\bIN \(/.test(sql)) {
    // Prisma merges lookups made in the same instant into one query, which separate requests in
    // production never are. Start the racers a moment apart.
    throw new Error("startingLine: the racers' reads were merged into one query; start them a few ms apart.");
  }
  if (--line.waiting === 0) {
    lines.splice(lines.indexOf(line), 1);
    line.release();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([line.released, new Promise((resolve) => (timer = setTimeout(resolve, GIVE_UP_MS)))]);
  clearTimeout(timer);
}

/**
 * What the libSQL adapter makes of a constraint error from Turso: no SQLite code (rawCode), so
 * it falls back to code 1 and a plain "sqlite" error (node_modules/@prisma/adapter-libsql,
 * mapDriverError; node_modules/@libsql/client/lib-cjs/hrana.js, mapHranaError).
 */
function asTurso(err: unknown): unknown {
  const e = err as { name?: string; cause?: { kind?: string; originalMessage?: string } };
  if (e?.name === "DriverAdapterError" && e.cause?.kind === "UniqueConstraintViolation") {
    const message = e.cause.originalMessage ?? "UNIQUE constraint failed";
    e.cause = { kind: "sqlite", extendedCode: 1, message, originalMessage: message, originalCode: undefined } as typeof e.cause;
  }
  return err;
}

function tursoLike<T extends object>(target: T): T {
  return new Proxy(target, {
    get(t, prop) {
      const value = Reflect.get(t, prop, t);
      if (typeof value !== "function") return value;
      if (prop === "queryRaw" || prop === "executeRaw") {
        return async (q: Query) => {
          let result;
          try {
            result = await value.call(t, q);
          } catch (err) {
            throw asTurso(err);
          }
          await afterRead(q.sql);
          return result;
        };
      }
      if (prop === "startTransaction") return async (...args: unknown[]) => tursoLike(await value.apply(t, args));
      return value.bind(t);
    },
  });
}

const factory = new PrismaLibSql({ url });
const adapter = new Proxy(factory, {
  get(t, prop) {
    const value = Reflect.get(t, prop, t);
    if (prop === "connect") return async () => tursoLike(await factory.connect());
    return typeof value === "function" ? value.bind(t) : value;
  },
});

(globalThis as unknown as { prisma?: PrismaClient }).prisma = new PrismaClient({ adapter });
