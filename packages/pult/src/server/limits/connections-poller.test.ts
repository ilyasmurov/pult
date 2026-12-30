import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resourceSchema, type Resource } from "../../contract/index.js";
import { listConnections, saveConnection } from "../connections.repo.js";
import { openDb, type PultDb } from "../db.js";
import {
  bootstrapOwnerSpace,
  createPerson,
  hubDbPath,
  openHubDb,
  type HubDb,
} from "../hub.js";
import { getResource, upsertResource } from "../resources.repo.js";
import { parseMasterKey } from "../sealed-box.js";
import { Spaces } from "../spaces.js";
import { RECORDED_DEEPSEEK, RECORDED_OPENROUTER } from "./fixtures.js";
import { MAX_LIMITS_RESPONSE_BYTES, createLimitsPoller } from "./poller.js";

const OWNER = "owner-sub";
const FRIEND = "friend-sub";
const NOW = new Date("2026-11-18T07:00:00.000Z");

const closers: Array<() => void> = [];

afterEach(() => {
  for (const close of closers.splice(0).reverse()) close();
});

type World = {
  ownerDb: PultDb;
  friendDb: PultDb;
  hub: HubDb;
  spaces: Spaces;
  ownerSpaceId: string;
  friendSpaceId: string;
  master: Buffer;
};

function makeWorld(): World {
  const dir = mkdtempSync(join(tmpdir(), "pult-limits-conn-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const legacyPath = join(dir, "pult.sqlite");
  const ownerDb = openDb(legacyPath);
  const hub = openHubDb(hubDbPath(legacyPath));
  const boot = bootstrapOwnerSpace({ hub, legacyDb: ownerDb, ownerSub: OWNER, now: NOW });
  const friend = createPerson(hub, { sub: FRIEND, name: "Друг", createdAt: NOW.toISOString() });
  const spaces = new Spaces({
    baseDir: dir,
    legacy: { spaceId: boot.person.spaceId, dbPath: legacyPath, db: ownerDb },
  });
  const friendDb = spaces.open(friend.spaceId);
  closers.push(() => {
    spaces.closeAll();
    hub.close();
    ownerDb.close();
  });
  const master = parseMasterKey(randomBytes(32).toString("base64"));
  if (!master) throw new Error("не удалось разобрать главный ключ");
  return {
    ownerDb,
    friendDb,
    hub,
    spaces,
    ownerSpaceId: boot.person.spaceId,
    friendSpaceId: friend.spaceId,
    master,
  };
}

function randomKey(): string {
  return `test-${randomBytes(16).toString("hex")}`;
}

function balanceResource(
  id: string,
  name = id,
  overrides: Record<string, unknown> = {},
): Resource {
  return resourceSchema.parse({
    id,
    kind: "balance",
    name,
    price: null,
    currency: null,
    period: null,
    paidUntil: null,
    payment: "manual",
    ownership: "own",
    ...overrides,
  });
}

function connect(
  world: World,
  db: PultDb,
  spaceId: string,
  service: "openrouter" | "deepseek",
  resourceId: string,
  key: string,
  master: Buffer = world.master,
): void {
  saveConnection(db, {
    secretsKey: master,
    spaceId,
    service,
    resourceId,
    key,
    now: NOW,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createPoller(
  world: World,
  fetchImpl: typeof fetch,
  options: {
    secretsKey?: Buffer | null;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    intervalMs?: number;
    now?: () => Date;
  } = {},
) {
  const warn = vi.fn();
  const poller = createLimitsPoller({
    hub: world.hub,
    spaces: world.spaces,
    ownerSub: OWNER,
    secretsKey: options.secretsKey === undefined ? world.master : options.secretsKey,
    env: options.env ?? {},
    fetch: fetchImpl,
    now: options.now ?? (() => NOW),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
    logger: { warn },
  });
  return { poller, warn };
}

function logText(warn: ReturnType<typeof vi.fn>): string {
  return warn.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
}

function connectionOf(world: World, db: PultDb, service: "openrouter" | "deepseek") {
  return listConnections(db).find((connection) => connection.service === service);
}

describe("server/limits: балансы OpenRouter и DeepSeek по подключениям", () => {
  it("два пространства: каждый ключ меняет только баланс своего пространства, таймер идёт без ключей окружения", async () => {
    const world = makeWorld();
    upsertResource(world.ownerDb, balanceResource("owner-bal", "OpenRouter"));
    upsertResource(world.friendDb, balanceResource("friend-bal", "OpenRouter"));
    const ownerKey = randomKey();
    const friendKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-bal", ownerKey);
    connect(world, world.friendDb, world.friendSpaceId, "openrouter", "friend-bal", friendKey);

    const seen: Array<{ url: string; authorization: string | null; redirect: RequestRedirect | undefined }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const authorization = headers.get("authorization");
      seen.push({ url, authorization, redirect: init?.redirect });
      if (authorization === `Bearer ${ownerKey}`) return jsonResponse(RECORDED_OPENROUTER);
      if (authorization === `Bearer ${friendKey}`) {
        return jsonResponse({ data: { total_credits: 20, total_usage: 5 } });
      }
      throw new Error(`неожиданный ключ ${authorization}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, {
      env: {},
      intervalMs: 60_000,
    });

    poller.start();
    await vi.waitFor(() => {
      expect(getResource(world.ownerDb, "owner-bal")?.balance?.amount).toBe(6.75);
      expect(getResource(world.friendDb, "friend-bal")?.balance?.amount).toBe(15);
    });
    await poller.stop();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(seen).toEqual(
      expect.arrayContaining([
        {
          url: "https://openrouter.ai/api/v1/credits",
          authorization: `Bearer ${ownerKey}`,
          redirect: "error",
        },
        {
          url: "https://openrouter.ai/api/v1/credits",
          authorization: `Bearer ${friendKey}`,
          redirect: "error",
        },
      ]),
    );
    expect(getResource(world.ownerDb, "owner-bal")?.balance).toEqual({
      amount: 6.75,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "openrouter",
    });
    expect(getResource(world.ownerDb, "owner-bal")?.currency).toBe("USD");
    expect(getResource(world.friendDb, "friend-bal")?.balance).toEqual({
      amount: 15,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "openrouter",
    });
    expect(connectionOf(world, world.ownerDb, "openrouter")).toMatchObject({
      polledAt: NOW.toISOString(),
      pollResult: "ok",
    });
    expect(connectionOf(world, world.friendDb, "openrouter")).toMatchObject({
      polledAt: NOW.toISOString(),
      pollResult: "ok",
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("пишет остаток в выбранный ресурс по id, а не в первый ресурс с тем же названием", async () => {
    const world = makeWorld();
    upsertResource(world.ownerDb, balanceResource("first", "OpenRouter"));
    upsertResource(world.ownerDb, balanceResource("second", "OpenRouter"));
    const key = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "second", key);

    const fetchMock = vi.fn(async () => jsonResponse(RECORDED_OPENROUTER));
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "second")?.balance?.amount).toBe(6.75);
    expect(getResource(world.ownerDb, "first")?.balance).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("401: прошлый баланс сохраняется, причина в pollResult, другой сервис опрашивается, ключа и тела нет в журнале", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual",
    };
    upsertResource(
      world.ownerDb,
      balanceResource("owner-or", "OpenRouter", { currency: "USD", balance: previous }),
    );
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek", { currency: "USD" }));
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", dsKey);

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const authorization = new Headers(init?.headers).get("authorization");
      if (url === "https://openrouter.ai/api/v1/credits" && authorization === `Bearer ${orKey}`) {
        return jsonResponse(
          { error: `denied ${orKey} body-secret-marker` },
          401,
        );
      }
      if (url === "https://api.deepseek.com/user/balance" && authorization === `Bearer ${dsKey}`) {
        return jsonResponse(RECORDED_DEEPSEEK);
      }
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
    expect(getResource(world.ownerDb, "owner-ds")?.balance).toEqual({
      amount: 8,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "deepseek",
    });
    const failed = connectionOf(world, world.ownerDb, "openrouter");
    expect(failed).toMatchObject({ polledAt: NOW.toISOString() });
    expect(failed?.pollResult).toContain("401");
    expect(failed?.pollResult).not.toContain(orKey);
    expect(failed?.pollResult).not.toContain("body-secret-marker");
    const log = logText(warn);
    expect(log).toContain("401");
    expect(log).not.toContain(orKey);
    expect(log).not.toContain(dsKey);
    expect(log).not.toContain("body-secret-marker");
  });

  it("таймаут: прошлый баланс сохраняется, причина таймаут, другой сервис опрашивается, ключа нет в журнале", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual",
    };
    upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", dsKey);

    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        });
      }
      if (url === "https://api.deepseek.com/user/balance") {
        return Promise.resolve(jsonResponse(RECORDED_DEEPSEEK));
      }
      return Promise.reject(new Error(`неожиданный запрос ${url}`));
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch, {
      timeoutMs: 20,
    });
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
    expect(getResource(world.ownerDb, "owner-ds")?.balance?.amount).toBe(8);
    const failed = connectionOf(world, world.ownerDb, "openrouter");
    expect(failed?.pollResult).toContain("таймаут");
    expect(failed?.pollResult).not.toContain(orKey);
    const log = logText(warn);
    expect(log).toContain("таймаут");
    expect(log).not.toContain(orKey);
    expect(log).not.toContain(dsKey);
  });

  it("переход на другой адрес запрещён: 3xx не принимается, redirect: error, прошлый баланс цел, другой сервис опрашивается", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual",
    };
    upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", dsKey);

    let redirectOption: RequestRedirect | undefined;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") {
        redirectOption = init?.redirect;
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/steal" },
        });
      }
      if (url === "https://api.deepseek.com/user/balance") return jsonResponse(RECORDED_DEEPSEEK);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(redirectOption).toBe("error");
    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
    expect(getResource(world.ownerDb, "owner-ds")?.balance?.amount).toBe(8);
    const failed = connectionOf(world, world.ownerDb, "openrouter");
    expect(failed?.pollResult).toContain("переход на другой адрес запрещён");
    expect(failed?.pollResult).not.toContain(orKey);
    const log = logText(warn);
    expect(log).toContain("переход на другой адрес запрещён");
    expect(log).not.toContain(orKey);
    expect(log).not.toContain(dsKey);
  });

  it("непонятный ответ: прошлый баланс сохраняется, причина понятная, другой сервис опрашивается, тела и ключа нет в журнале", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual",
    };
    upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", dsKey);

    let phase = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") {
        if (phase === 0) {
          return new Response(`not-json ${orKey} body-secret-marker`, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return jsonResponse({
          data: { total_credits: "bad", total_usage: 0, echo: `${orKey} body-secret-marker` },
        });
      }
      if (url === "https://api.deepseek.com/user/balance") return jsonResponse(RECORDED_DEEPSEEK);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);

    await poller.pollOnce();
    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
    expect(getResource(world.ownerDb, "owner-ds")?.balance?.amount).toBe(8);
    expect(connectionOf(world, world.ownerDb, "openrouter")?.pollResult).toContain(
      "непонятный ответ",
    );

    phase = 1;
    await poller.pollOnce();
    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
    const failed = connectionOf(world, world.ownerDb, "openrouter");
    expect(failed?.pollResult).toContain("OpenRouter");
    expect(failed?.pollResult).not.toContain(orKey);
    expect(failed?.pollResult).not.toContain("body-secret-marker");
    const log = logText(warn);
    expect(log).not.toContain(orKey);
    expect(log).not.toContain(dsKey);
    expect(log).not.toContain("body-secret-marker");
  });

  it("слишком большой ответ: прошлый баланс цел, причина в pollResult, другой сервис опрашивается", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual",
    };
    upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", dsKey);

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") {
        return new Response(`"${"x".repeat(MAX_LIMITS_RESPONSE_BYTES + 10)}"`, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://api.deepseek.com/user/balance") return jsonResponse(RECORDED_DEEPSEEK);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual(previous);
    expect(getResource(world.ownerDb, "owner-ds")?.balance?.amount).toBe(8);
    const failed = connectionOf(world, world.ownerDb, "openrouter");
    expect(failed?.pollResult).toContain("слишком большой");
    expect(logText(warn)).not.toContain(orKey);
  });

  it("ресурс перестал быть балансом до опроса и во время запроса: не опрашиваем/не пишем, причина в pollResult", async () => {
    const world = makeWorld();
    const beforeBalance = {
      amount: 10,
      dailySpend: null,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual" as const,
    };
    const raceBalance = {
      amount: 11,
      dailySpend: null,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual" as const,
    };
    upsertResource(
      world.ownerDb,
      balanceResource("not-balance", "OpenRouter", { balance: beforeBalance }),
    );
    upsertResource(
      world.ownerDb,
      balanceResource("race", "DeepSeek", { balance: raceBalance }),
    );
    const orKey = randomKey();
    const dsKey = randomKey();
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "not-balance", orKey);
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "race", dsKey);

    // PATCH сменил вид на server, а подключение осталось.
    upsertResource(world.ownerDb, {
      ...getResource(world.ownerDb, "not-balance")!,
      kind: "server",
    });

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const authorization = new Headers(init?.headers).get("authorization");
      if (url === "https://api.deepseek.com/user/balance" && authorization === `Bearer ${dsKey}`) {
        // Вид ресурса меняется, пока идёт запрос к сервису.
        upsertResource(world.ownerDb, {
          ...getResource(world.ownerDb, "race")!,
          kind: "server",
        });
        return jsonResponse(RECORDED_DEEPSEEK);
      }
      throw new Error(`неожиданный запрос ${url} ${authorization}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getResource(world.ownerDb, "not-balance")?.balance).toEqual(beforeBalance);
    expect(getResource(world.ownerDb, "race")?.balance).toEqual(raceBalance);
    expect(connectionOf(world, world.ownerDb, "openrouter")?.pollResult).toContain(
      "больше не является балансом",
    );
    expect(connectionOf(world, world.ownerDb, "deepseek")?.pollResult).toContain(
      "больше не является балансом",
    );
    expect(logText(warn)).toContain("больше не является балансом");
  });

  it("чужой главный ключ не расшифровывает одно подключение: причина в pollResult, остаток цел, остальные опрашиваются", async () => {
    const world = makeWorld();
    const previous = {
      amount: 42,
      dailySpend: 7,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "manual",
    };
    upsertResource(world.ownerDb, balanceResource("owner-or", "OpenRouter", { balance: previous }));
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    const orKey = randomKey();
    const dsKey = randomKey();
    // OpenRouter сохранён под текущим главным ключом, DeepSeek — под старым.
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", orKey);
    const oldMaster = parseMasterKey(randomBytes(32).toString("base64"))!;
    connect(
      world,
      world.ownerDb,
      world.ownerSpaceId,
      "deepseek",
      "owner-ds",
      dsKey,
      oldMaster,
    );

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const authorization = new Headers(init?.headers).get("authorization");
      if (url === "https://openrouter.ai/api/v1/credits" && authorization === `Bearer ${orKey}`) {
        return jsonResponse(RECORDED_OPENROUTER);
      }
      throw new Error(`неожиданный запрос ${url} ${authorization}`);
    });
    const { poller, warn } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getResource(world.ownerDb, "owner-or")?.balance?.amount).toBe(6.75);
    expect(getResource(world.ownerDb, "owner-ds")?.balance).toBeUndefined();
    const failed = connectionOf(world, world.ownerDb, "deepseek");
    expect(failed?.pollResult).toContain("расшифровать");
    expect(failed?.pollResult).not.toContain(dsKey);
    expect(logText(warn)).toContain("расшифровать");
    expect(logText(warn)).not.toContain(dsKey);
  });

  it("сохранённый dailySpend в USD не затирается опросом, а новый баланс получает null", async () => {
    const world = makeWorld();
    upsertResource(
      world.ownerDb,
      balanceResource("owner-or", "OpenRouter", {
        currency: "USD",
        balance: {
          amount: 5,
          dailySpend: 2,
          recordedAt: "2026-11-18T06:00:00.000Z",
          source: "manual",
        },
      }),
    );
    upsertResource(world.ownerDb, balanceResource("owner-ds", "DeepSeek"));
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", randomKey());
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", randomKey());

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") return jsonResponse(RECORDED_OPENROUTER);
      if (url === "https://api.deepseek.com/user/balance") return jsonResponse(RECORDED_DEEPSEEK);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "owner-or")?.balance).toEqual({
      amount: 6.75,
      dailySpend: 2,
      recordedAt: NOW.toISOString(),
      source: "openrouter",
    });
    expect(getResource(world.ownerDb, "owner-ds")?.balance).toEqual({
      amount: 8,
      dailySpend: null,
      recordedAt: NOW.toISOString(),
      source: "deepseek",
    });
  });

  it("при смене валюты на USD прежний dailySpend сбрасывается (рубли и пустая валюта)", async () => {
    const world = makeWorld();
    upsertResource(
      world.ownerDb,
      balanceResource("owner-or", "OpenRouter", {
        currency: "RUB",
        balance: {
          amount: 500,
          dailySpend: 100,
          recordedAt: "2026-11-18T06:00:00.000Z",
          source: "manual",
        },
      }),
    );
    upsertResource(
      world.ownerDb,
      balanceResource("owner-ds", "DeepSeek", {
        balance: {
          amount: 100,
          dailySpend: 50,
          recordedAt: "2026-11-18T06:00:00.000Z",
          source: "manual",
        },
      }),
    );
    connect(world, world.ownerDb, world.ownerSpaceId, "openrouter", "owner-or", randomKey());
    connect(world, world.ownerDb, world.ownerSpaceId, "deepseek", "owner-ds", randomKey());

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/credits") return jsonResponse(RECORDED_OPENROUTER);
      if (url === "https://api.deepseek.com/user/balance") return jsonResponse(RECORDED_DEEPSEEK);
      throw new Error(`неожиданный запрос ${url}`);
    });
    const { poller } = createPoller(world, fetchMock as unknown as typeof fetch);
    await poller.pollOnce();

    expect(getResource(world.ownerDb, "owner-or")).toMatchObject({
      currency: "USD",
      balance: {
        amount: 6.75,
        dailySpend: null,
        recordedAt: NOW.toISOString(),
        source: "openrouter",
      },
    });
    expect(getResource(world.ownerDb, "owner-ds")).toMatchObject({
      currency: "USD",
      balance: {
        amount: 8,
        dailySpend: null,
        recordedAt: NOW.toISOString(),
        source: "deepseek",
      },
    });
  });
});
