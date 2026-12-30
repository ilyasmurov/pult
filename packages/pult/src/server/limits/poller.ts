import { withBalanceDue, type Currency, type Resource } from "../../contract/index.js";
import {
  listConnections,
  readConnectionKey,
  recordConnectionPoll,
  type ConnectionView,
} from "../connections.repo.js";
import { withTransaction, type PultDb } from "../db.js";
import type { HubDb } from "../hub.js";
import { getResource, listResources, upsertResource } from "../resources.repo.js";
import { balanceUrlFor, type ServiceId } from "../services.js";
import { openSpaceTargets } from "../space-jobs.js";
import type { Spaces } from "../spaces.js";
import { deleteModelLimitsExcept, upsertModelLimit } from "../telemetry.repo.js";
import { parseDeepSeekBalance } from "./deepseek.js";
import { readLimitsEnv, type LimitsEnv, type TeamClaudeEnv, type TimewebEnv } from "./env.js";
import { parseOpenRouterCredits } from "./openrouter.js";
import { parseTeamClaudeQuota } from "./teamclaude.js";
import { parseTimewebFinances } from "./timeweb.js";

export const LIMITS_POLL_INTERVAL_MS = 10 * 60 * 1000;
export const MAX_LIMITS_RESPONSE_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const CONNECTION_POLL_OK = "ok";

export type LimitsSourceState = "disabled" | "ok" | "error";

export type LimitsPollResult = {
  teamclaude: LimitsSourceState;
  timeweb: LimitsSourceState;
};

export type LimitsPollerOptions = {
  /** Одна база (совместимость и тесты). */
  db?: PultDb;
  /** Все пространства из hub; ключи окружения — только для владельца. */
  hub?: HubDb;
  spaces?: Spaces;
  ownerSub?: string;
  /** Главный ключ расшифровки ключей сервисов; null/undefined — не задан. */
  secretsKey?: Buffer | null;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => Date;
  intervalMs?: number;
  timeoutMs?: number;
  logger?: Pick<Console, "warn">;
};

export type LimitsPollerExtraOptions = Omit<
  LimitsPollerOptions,
  "db" | "now" | "hub" | "spaces" | "ownerSub" | "secretsKey"
>;

export type LimitsPoller = {
  pollOnce(): Promise<LimitsPollResult>;
  start(): void;
  stop(): Promise<void>;
  readonly intervalMs: number;
};

const CURRENCIES: readonly Currency[] = ["RUB", "USD", "EUR"];
const NO_LIMITS_ENV: LimitsEnv = { teamclaude: null, timeweb: null };

function intervalFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env.PULT_LIMITS_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return LIMITS_POLL_INTERVAL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : LIMITS_POLL_INTERVAL_MS;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

function isRedirectFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = (error as Error & { cause?: unknown }).cause;
  const text = `${error.name} ${error.message} ${String(cause ?? "")}`.toLowerCase();
  return text.includes("redirect");
}

function httpStatusReason(status: number): string {
  if (status === 401) return "HTTP 401: ключ не принят";
  if (status === 403) return "HTTP 403: доступ запрещён";
  return `HTTP ${status}`;
}

async function readBodyLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const size = Number(declared);
    if (Number.isFinite(size) && size > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // тело уже закрыто или недоступно
      }
      throw new Error("ответ сервиса слишком большой");
    }
  }
  if (response.body === null) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("ответ сервиса слишком большой");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // поток уже закрыт
        }
        throw new Error("ответ сервиса слишком большой");
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // замок уже снят
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  maxBytes = MAX_LIMITS_RESPONSE_BYTES,
): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("таймаут"));
    }, timeoutMs);
    timer.unref?.();
  });
  const operation = (async () => {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers,
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) throw new Error("таймаут");
      if (isRedirectFailure(error)) throw new Error("переход на другой адрес запрещён");
      throw new Error("ошибка сети");
    }
    if (
      response.type === "opaqueredirect" ||
      response.redirected ||
      (response.status >= 300 && response.status < 400) ||
      (response.url !== "" && response.url !== url)
    ) {
      throw new Error("переход на другой адрес запрещён");
    }
    if (!response.ok) throw new Error(httpStatusReason(response.status));
    let text: string;
    try {
      text = await readBodyLimited(response, maxBytes);
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) throw new Error("таймаут");
      if (error instanceof Error && error.message === "ответ сервиса слишком большой") {
        throw error;
      }
      throw new Error("непонятный ответ сервиса");
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("непонятный ответ сервиса");
    }
  })();
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function isTimewebBalanceResource(resource: Resource): boolean {
  if (resource.kind !== "balance") return false;
  const haystack = [
    resource.name,
    resource.hoster ?? "",
    resource.quotaAccount ?? "",
    resource.consoleUrl ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes("timeweb");
}

function asCurrency(value: string | null): Currency | null {
  return value !== null && (CURRENCIES as readonly string[]).includes(value)
    ? (value as Currency)
    : null;
}

function errorReason(error: unknown, secret?: string): string {
  let reason: string;
  if (error instanceof Error) {
    reason = error.name === "AbortError" ? "таймаут" : error.message;
  } else {
    reason = "неизвестная ошибка";
  }
  if (secret) reason = reason.split(secret).join("[скрыто]");
  return reason.trim() === "" ? "неизвестная ошибка" : reason;
}

function parseConnectionBalance(service: ServiceId, body: unknown): number {
  switch (service) {
    case "openrouter":
      return parseOpenRouterCredits(body).amount;
    case "deepseek":
      return parseDeepSeekBalance(body).amount;
    default: {
      const unknownService: never = service;
      throw new Error(`неизвестный сервис: ${String(unknownService)}`);
    }
  }
}

function markConnection(
  db: PultDb,
  service: ServiceId,
  polledAt: string,
  pollResult: string,
): void {
  try {
    recordConnectionPoll(db, service, { polledAt, pollResult });
  } catch {
    // Пространство могло закрыться или база недоступна — остальные подключения
    // всё равно должны опроситься.
  }
}

function mergeResults(results: readonly LimitsPollResult[]): LimitsPollResult {
  let teamclaude: LimitsSourceState = "disabled";
  let timeweb: LimitsSourceState = "disabled";
  for (const result of results) {
    if (result.teamclaude === "error") teamclaude = "error";
    else if (result.teamclaude === "ok" && teamclaude !== "error") teamclaude = "ok";
    if (result.timeweb === "error") timeweb = "error";
    else if (result.timeweb === "ok" && timeweb !== "error") timeweb = "ok";
  }
  return { teamclaude, timeweb };
}

export function createLimitsPoller(options: LimitsPollerOptions): LimitsPoller {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  const logger = options.logger ?? console;
  const intervalMs = options.intervalMs ?? intervalFromEnv(env);
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const secretsKey = options.secretsKey ?? null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<LimitsPollResult> | null = null;

  async function pollTeamClaude(
    db: PultDb,
    config: TeamClaudeEnv,
    nowDate: Date,
  ): Promise<void> {
    const body = await fetchJson(
      fetchImpl,
      config.url,
      { accept: "application/json", "x-api-key": config.apiKey },
      timeoutMs,
    );
    const accounts = parseTeamClaudeQuota(body);
    const measuredAt = nowDate.toISOString();
    withTransaction(db.raw, () => {
      const resources = listResources(db);
      for (const resource of resources) {
        if (resource.kind !== "subscription") continue;
        const windows =
          resource.quotaAccount === null || resource.quotaAccount === undefined
            ? []
            : accounts
                .filter((account) => account.name === resource.quotaAccount)
                .flatMap((account) => account.windows);
        // Успешный ответ — источник истины: окна и аккаунты, исчезнувшие из
        // него, сразу перестают считаться, а не живут до суток по старому замеру.
        deleteModelLimitsExcept(
          db,
          resource.id,
          windows.map((window) => window.window),
        );
        for (const window of windows) {
          upsertModelLimit(db, {
            resourceId: resource.id,
            window: window.window,
            fraction: window.utilization,
            resetsAt: window.resetAt,
            measuredAt,
          });
        }
      }
    });
  }

  async function pollTimeweb(db: PultDb, config: TimewebEnv, nowDate: Date): Promise<void> {
    const body = await fetchJson(
      fetchImpl,
      config.url,
      { accept: "application/json", authorization: `Bearer ${config.token}` },
      timeoutMs,
    );
    const finances = parseTimewebFinances(body);
    const recordedAt = nowDate.toISOString();
    const currency = asCurrency(finances.currency);
    withTransaction(db.raw, () => {
      const resources = listResources(db).filter(isTimewebBalanceResource);
      for (const resource of resources) {
        const next = withBalanceDue(
          {
            ...resource,
            ...(currency !== null ? { currency } : {}),
            balance: {
              amount: finances.balance,
              dailySpend: finances.dailySpend,
              recordedAt,
              source: "timeweb",
            },
          },
          nowDate,
        );
        upsertResource(db, next, nowDate);
      }
    });
  }

  async function pollConnection(
    db: PultDb,
    spaceId: string,
    connection: ConnectionView,
    nowDate: Date,
    prefix: string,
  ): Promise<void> {
    const service = connection.service;
    const polledAt = nowDate.toISOString();
    const fail = (reason: string): void => {
      markConnection(db, service, polledAt, reason);
      logger.warn(`${prefix}${service}: ${reason}; прежний остаток остаётся`);
    };

    // До запроса: ресурс могли перевести в server, а подключение осталось.
    const before = getResource(db, connection.resourceId);
    if (!before) {
      fail("ресурс не найден");
      return;
    }
    if (before.kind !== "balance") {
      fail("ресурс больше не является балансом");
      return;
    }
    if (secretsKey === null) {
      fail("не удалось расшифровать ключ: главный ключ не задан");
      return;
    }
    const key = readConnectionKey(db, secretsKey, spaceId, service);
    if (key === null) {
      fail("не удалось расшифровать ключ: главный ключ изменён или отсутствует");
      return;
    }

    let amount: number;
    try {
      const body = await fetchJson(
        fetchImpl,
        balanceUrlFor(service),
        { accept: "application/json", authorization: `Bearer ${key}` },
        timeoutMs,
      );
      amount = parseConnectionBalance(service, body);
    } catch (error) {
      fail(errorReason(error, key));
      return;
    }

    try {
      const skipReason = withTransaction(db.raw, (): string | null => {
        // Повторная проверка перед записью: вид ресурса мог смениться, пока
        // шёл запрос к сервису.
        const current = getResource(db, connection.resourceId);
        if (!current) {
          const reason = "ресурс не найден";
          markConnection(db, service, polledAt, reason);
          return reason;
        }
        if (current.kind !== "balance") {
          const reason = "ресурс больше не является балансом";
          markConnection(db, service, polledAt, reason);
          return reason;
        }
        const next = withBalanceDue(
          {
            ...current,
            currency: "USD",
            balance: {
              amount,
              dailySpend:
                current.currency === "USD" ? (current.balance?.dailySpend ?? null) : null,
              recordedAt: polledAt,
              source: service,
            },
          },
          nowDate,
        );
        upsertResource(db, next, nowDate);
        markConnection(db, service, polledAt, CONNECTION_POLL_OK);
        return null;
      });
      if (skipReason !== null) {
        logger.warn(`${prefix}${service}: ${skipReason}; прежний остаток остаётся`);
      }
    } catch (error) {
      fail(errorReason(error, key));
    }
  }

  async function pollConnectionsForSpace(
    db: PultDb,
    spaceId: string,
    nowDate: Date,
    prefix: string,
  ): Promise<void> {
    let connections: ConnectionView[];
    try {
      connections = listConnections(db);
    } catch (error) {
      logger.warn(`${prefix}${errorReason(error)}; подключения не прочитаны`);
      return;
    }
    try {
      await Promise.all(
        connections.map((connection) =>
          pollConnection(db, spaceId, connection, nowDate, prefix).catch((error: unknown) => {
            logger.warn(
              `${prefix}${connection.service}: ${errorReason(error)}; прежний остаток остаётся`,
            );
          }),
        ),
      );
    } catch (error) {
      logger.warn(`${prefix}${errorReason(error)}; подключения не опрошены`);
    }
  }

  async function pollDb(
    db: PultDb,
    config: LimitsEnv,
    nowDate: Date,
    context?: string,
  ): Promise<LimitsPollResult> {
    const prefix = context ? `[pult/limits] ${context}: ` : "[pult/limits] ";
    const result: LimitsPollResult = {
      teamclaude: config.teamclaude ? "ok" : "disabled",
      timeweb: config.timeweb ? "ok" : "disabled",
    };
    const tasks: Promise<void>[] = [];
    if (config.teamclaude) {
      const teamConfig = config.teamclaude;
      tasks.push(
        pollTeamClaude(db, teamConfig, nowDate).catch((error: unknown) => {
          result.teamclaude = "error";
          logger.warn(`${prefix}TeamClaude: ${errorReason(error)}; прежние данные остаются`);
        }),
      );
    }
    if (config.timeweb) {
      const timewebConfig = config.timeweb;
      tasks.push(
        pollTimeweb(db, timewebConfig, nowDate).catch((error: unknown) => {
          result.timeweb = "error";
          logger.warn(`${prefix}Timeweb: ${errorReason(error)}; прежние данные остаются`);
        }),
      );
    }
    await Promise.all(tasks);
    return result;
  }

  async function runPoll(): Promise<LimitsPollResult> {
    const nowDate = now();
    if (options.hub && options.spaces) {
      const { targets, failures } = openSpaceTargets({
        hub: options.hub,
        spaces: options.spaces,
        ownerSub: options.ownerSub ?? "",
      });
      for (const failure of failures) {
        logger.warn(`[pult/limits] пространство ${failure.spaceId}: база недоступна`);
      }
      const envConfig = readLimitsEnv(env);
      // Общие ключи TeamClaude/Timeweb действуют только в пространстве
      // владельца; подключения сервисов у каждого пространства свои.
      const results = await Promise.all(
        targets.map(async (target) => {
          const prefix = `[pult/limits] пространство ${target.spaceId}: `;
          const [envResult] = await Promise.all([
            pollDb(
              target.db,
              target.isOwner ? envConfig : NO_LIMITS_ENV,
              nowDate,
              `пространство ${target.spaceId}`,
            ).catch((error: unknown) => {
              logger.warn(
                `[pult/limits] пространство ${target.spaceId}: ${errorReason(error)}; прежние данные остаются`,
              );
              return { teamclaude: "error", timeweb: "error" } satisfies LimitsPollResult;
            }),
            pollConnectionsForSpace(target.db, target.spaceId, nowDate, prefix),
          ]);
          return envResult;
        }),
      );
      return mergeResults(results);
    }
    if (!options.db) {
      return { teamclaude: "disabled", timeweb: "disabled" };
    }
    return pollDb(options.db, readLimitsEnv(env), nowDate);
  }

  function pollOnce(): Promise<LimitsPollResult> {
    if (inFlight) return inFlight;
    inFlight = runPoll().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  function start(): void {
    if (timer !== null) return;
    const multiSpace = options.hub !== undefined && options.spaces !== undefined;
    if (!multiSpace) {
      const config = readLimitsEnv(env);
      // В режиме одной базы без ключей окружения источник молча выключен.
      if (!config.teamclaude && !config.timeweb) return;
    }
    // В режиме пространств таймер не зависит от ключей владельца: подключения
    // сервисов могут быть у любого человека (и появиться после старта).
    void pollOnce();
    timer = setInterval(() => {
      void pollOnce();
    }, intervalMs);
    timer.unref?.();
  }

  async function stop(): Promise<void> {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (inFlight) {
      await inFlight.catch(() => undefined);
    }
  }

  return { pollOnce, start, stop, intervalMs };
}
