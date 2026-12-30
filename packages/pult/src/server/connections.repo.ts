/**
 * Подключения сервисов в базе пространства (PULT-61). Ключ лежит только
 * шифртекстом; в представлении для API его нет.
 */
import type { PultDb } from "./db.js";
import { seal, unseal } from "./sealed-box.js";
import type { ServiceId } from "./services.js";

export type ConnectionView = {
  service: ServiceId;
  resourceId: string;
  updatedAt: string;
  /** Время и исход последнего опроса; null — ещё не опрашивали. */
  polledAt: string | null;
  pollResult: string | null;
};

type ConnectionRow = {
  service: string;
  resource_id: string;
  updated_at: string;
  polled_at: string | null;
  poll_result: string | null;
};

const VIEW_COLUMNS = "service, resource_id, updated_at, polled_at, poll_result";

function toView(row: ConnectionRow): ConnectionView {
  return {
    service: row.service as ServiceId,
    resourceId: row.resource_id,
    updatedAt: row.updated_at,
    polledAt: row.polled_at,
    pollResult: row.poll_result,
  };
}

export function listConnections(db: PultDb): ConnectionView[] {
  const rows = db.raw
    .prepare(`SELECT ${VIEW_COLUMNS} FROM connections ORDER BY service`)
    .all() as ConnectionRow[];
  return rows.map(toView);
}

/**
 * Сохранить или заменить ключ. Замена сбрасывает итог прошлого опроса.
 * "resource_taken" — баланс уже заполняет другой сервис.
 */
export function saveConnection(
  db: PultDb,
  input: {
    secretsKey: Buffer;
    spaceId: string;
    service: ServiceId;
    resourceId: string;
    key: string;
    now: Date;
  },
): ConnectionView | "resource_taken" {
  const taken = db.raw
    .prepare("SELECT 1 AS found FROM connections WHERE resource_id = ? AND service <> ?")
    .get(input.resourceId, input.service);
  if (taken) return "resource_taken";
  const sealed = seal(
    input.secretsKey,
    { spaceId: input.spaceId, service: input.service },
    input.key,
  );
  const row = db.raw
    .prepare(
      `INSERT INTO connections (service, resource_id, secret, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(service) DO UPDATE SET
         resource_id = excluded.resource_id,
         secret = excluded.secret,
         updated_at = excluded.updated_at,
         polled_at = NULL,
         poll_result = NULL
       RETURNING ${VIEW_COLUMNS}`,
    )
    .get(input.service, input.resourceId, sealed, input.now.toISOString()) as ConnectionRow;
  return toView(row);
}

export function deleteConnection(db: PultDb, service: ServiceId): boolean {
  const result = db.raw.prepare("DELETE FROM connections WHERE service = ?").run(service);
  return Number(result.changes) > 0;
}

/** Записать время и исход последнего опроса; ключ и тело ответа сюда не идут. */
export function recordConnectionPoll(
  db: PultDb,
  service: ServiceId,
  input: { polledAt: string; pollResult: string },
): void {
  db.raw
    .prepare("UPDATE connections SET polled_at = ?, poll_result = ? WHERE service = ?")
    .run(input.polledAt, input.pollResult, service);
}

/**
 * Расшифрованный ключ — только для опроса на сервере; в ответы API и MCP его
 * не отдавать. null — подключения нет или ключ не расшифровывается.
 */
export function readConnectionKey(
  db: PultDb,
  secretsKey: Buffer,
  spaceId: string,
  service: ServiceId,
): string | null {
  const row = db.raw.prepare("SELECT secret FROM connections WHERE service = ?").get(service) as
    | { secret: string }
    | undefined;
  return row ? unseal(secretsKey, { spaceId, service }, row.secret) : null;
}
