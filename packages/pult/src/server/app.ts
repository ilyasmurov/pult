import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import fastifyStatic from "@fastify/static";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { apiPlugin } from "./api.js";
import { buildAlertRuntime, type AlertRuntime, type AlertRuntimeOverrides } from "./alerts.js";
import { readAlertConfig } from "./alerts.config.js";
import { authPlugin } from "./auth.routes.js";
import { defaultSessionLookup, requireSameOrigin, type SessionLookup } from "./auth.js";
import { assertAuthConfig, defaultConfig, normalizeInviteContactUrl, type PultConfig } from "./config.js";
import { isPultDb, wrapDb, type PultDb } from "./db.js";
import { createPerson, getPersonBySpaceId, getPersonBySub, openHubDb, type HubDb } from "./hub.js";
import { createLimitsPoller, type LimitsPollerExtraOptions } from "./limits/index.js";
import { applyAutoPayments } from "./payments.repo.js";
import {
  authenticateBuilderKey,
  extractBuilderToken,
  hashBuilderToken,
  INGEST_BODY_LIMIT,
  ingestBodySchema,
  ingestMeasurement,
  resolveIngestTarget,
  sweepSilence,
} from "./ingest.js";
import { compactMeasurements } from "./telemetry.repo.js";
import { recordPultStart } from "./outages.js";
import { resolvePultLogger, type PultLoggerOption } from "./logger.js";
import { parseMasterKey } from "./sealed-box.js";
import { alertLocale } from "./localize.js";
import { mcpPlugin } from "./mcp/routes.js";
import { getSettings } from "./settings.repo.js";
import { Spaces } from "./spaces.js";
import { runForAllSpaces } from "./space-jobs.js";
import { createTelegramService, TELEGRAM_API_BASE } from "./telegram.js";

export { assertAuthConfig, defaultConfig, missingAuthConfig, type PultConfig } from "./config.js";
export { isPultDb, openDb, wrapDb, type PultDb } from "./db.js";
export { defaultSessionLookup, requireSameOrigin, requireSession, type SessionLookup } from "./auth.js";
export { getState, paymentOccurrences, twoMonthWindow, type PultStateResponse, type StatePayment } from "./state.js";
export { loadHistory } from "./load.js";
export { runImport, importFile, readImportFile, type ImportSummary } from "./import.js";
export { apiPlugin } from "./api.js";
export {
  authenticateBuilderKey,
  hashBuilderToken,
  ingestBodySchema,
  ingestMeasurement,
  issueBuilderKey,
  sweepSilence,
  INGEST_BODY_LIMIT,
  INGEST_MIN_INTERVAL_MS,
  SILENCE_TIMEOUT_MS,
} from "./ingest.js";
export { compactMeasurements, compactMeasurementsInBackground } from "./telemetry.repo.js";
export { createPultLoggerOptions, resolvePultLogger, stripQueryString } from "./logger.js";
export { startAlertScheduler, runAlertTick, applyAlertSettingsChange, sendTestAlert, retryDelayMs, buildAlertRuntime, buildSpaceAlertRuntime, sanitizeAlertError } from "./alerts.js";
export type { AlertRuntime, AlertPayload, AlertTickResult, AlertMailer, AlertDeliveryResult } from "./alerts.js";
export { readAlertConfig, type AlertConfig, type SmtpConfig } from "./alerts.config.js";
export {
  ChecksRunner,
  MAX_CONCURRENT_NETWORK_CHECKS,
  startChecks,
  type ChecksRunnerOptions,
  type ChecksScheduler,
  type ChecksSchedulerOptions,
} from "./checks/index.js";

export type Now = () => Date;

export type BuildAppOptions = {
  /**
   * База старого пространства владельца (для фоновых задач и совместимости
   * тестов). В маршрутах она не используется — база запроса берётся из сессии.
   */
  db?: PultDb | DatabaseSync;
  /** Общая база людей/входов/приглашений. Вместе с `spaces` — рабочий режим. */
  hub?: HubDb;
  /** Хранилище баз пространств. */
  spaces?: Spaces;
  config?: Partial<PultConfig>;
  now?: Now | Date;
  logger?: PultLoggerOption;
  /** Подмена проверки сессии для тестов (и точка подключения входа). */
  getSession?: SessionLookup;
  /** Подмена доставки тревог (вебхук, SMTP, адрес ссылки) для тестов и запуска. */
  alerts?: AlertRuntimeOverrides;
  /** Подмена окружения/сети/таймера опроса лимитов и балансов. */
  limits?: LimitsPollerExtraOptions;
};

function normalizeDb(db: PultDb | DatabaseSync): PultDb {
  return isPultDb(db) ? db : wrapDb(db);
}

function normalizeNow(now: Now | Date | undefined): Now {
  if (now === undefined) return () => new Date();
  return typeof now === "function" ? now : () => now;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderLanding(html: string, inviteContactUrl: string | null): string {
  if (inviteContactUrl) {
    // Функциональная замена: в строковой замене $& / $' / $` / $$ из URL
    // трактуются как спецпаттерны replaceAll и портят HTML.
    const href = `href="${escapeHtmlAttr(inviteContactUrl)}"`;
    return html.replaceAll('href="#invite"', () => href);
  }
  // Без настроенного контакта кнопок приглашения на странице нет.
  return html.replace(/<a\b[^>]*href="#invite"[^>]*>[\s\S]*?<\/a>/g, "");
}

/**
 * TAS-1397: HTML-шаблоны лендинга лежат в dist/web/landing ради сборки, но
 * статикой не отдаются — их рендерит renderLanding (подстановка или удаление
 * кнопок приглашения). Из /landing/* статикой отдаём только land.css/land.js.
 */
function isLandingTemplatePath(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  return (
    normalized === "/landing" ||
    (normalized.startsWith("/landing/") && normalized.endsWith(".html"))
  );
}

function readLandingHtml(webDir: string, lang: "ru" | "en"): string | null {
  try {
    return readFileSync(
      join(webDir, "landing", lang === "en" ? "en.html" : "index.html"),
      "utf8",
    );
  } catch {
    return null;
  }
}

/**
 * TAS-1397: на / русская страница, если русского нет в списке языков или он
 * выше английского; нет заголовка вовсе — тоже русская. Если русского в
 * заголовке нет — английская.
 */
function prefersRussian(header: string | undefined): boolean {
  if (!header || header.trim().length === 0) return true;
  let ru = -1;
  let en = -1;
  for (const part of header.split(",")) {
    const [rawTag, ...params] = part.trim().split(";");
    const tag = (rawTag ?? "").trim().toLowerCase();
    if (!tag) continue;
    let q = 1;
    for (const param of params) {
      const [key, value] = param.split("=");
      if ((key ?? "").trim().toLowerCase() === "q") {
        const parsed = Number.parseFloat((value ?? "").trim());
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (q <= 0) continue;
    if (tag === "ru" || tag.startsWith("ru-")) ru = Math.max(ru, q);
    if (tag === "en" || tag.startsWith("en-")) en = Math.max(en, q);
  }
  if (ru < 0) return false;
  if (en < 0) return true;
  return ru > en;
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const config: PultConfig = {
    ...defaultConfig(process.env, { requireAuth: false }),
    ...options.config,
  };
  // Даже если конфиг пришёл не через окружение (встраивание/тесты),
  // сервер без обязательных настроек входа не поднимаем.
  assertAuthConfig(config);
  const secretsKey = parseMasterKey(config.secretsKey);
  const now = normalizeNow(options.now);
  const hasHub = options.hub !== undefined;
  const hasSpaces = options.spaces !== undefined;
  if (hasHub !== hasSpaces) {
    throw new Error("buildApp: hub и spaces передаются только вместе");
  }

  let db: PultDb;
  let hub: HubDb;
  let spaces: Spaces;
  let ownHub = false;
  let ownSpaces = false;
  let syntheticDir: string | null = null;

  if (options.hub && options.spaces) {
    hub = options.hub;
    spaces = options.spaces;
    if (options.db) {
      db = normalizeDb(options.db);
    } else {
      const owner = getPersonBySub(hub, config.ownerSub);
      if (!owner) {
        throw new Error("Владелец не найден в hub — сначала bootstrapOwnerSpace");
      }
      db = spaces.open(owner.spaceId);
    }
  } else {
    // Совместимость со старыми тестами и встраиванием: одна база владельца
    // без файлов hub/spaces. Маршруты всё равно идут через сессию → person → space.
    if (!options.db) throw new Error("buildApp нужна база db или пара hub+spaces");
    db = normalizeDb(options.db);
    hub = openHubDb(":memory:");
    ownHub = true;
    const owner =
      getPersonBySub(hub, config.ownerSub) ??
      createPerson(hub, {
        sub: config.ownerSub,
        name: null,
        createdAt: now().toISOString(),
      });
    syntheticDir = mkdtempSync(join(tmpdir(), "pult-app-"));
    spaces = new Spaces({
      baseDir: syntheticDir,
      legacy: { spaceId: owner.spaceId, dbPath: ":memory:", db },
    });
    ownSpaces = true;
  }
  const getSession: SessionLookup = options.getSession ?? defaultSessionLookup;
  const alertConfig = readAlertConfig(process.env, { host: config.host, port: config.port });
  const alertRuntime: AlertRuntime = buildAlertRuntime(alertConfig, {
    outages: recordPultStart(hub, now()),
    ...options.alerts,
  });
  const limitsPoller =
    hasHub && hasSpaces
      ? createLimitsPoller({
          hub,
          spaces,
          ownerSub: config.ownerSub,
          secretsKey,
          now,
          ...(options.limits ?? {}),
        })
      : createLimitsPoller({ db, now, secretsKey, ...(options.limits ?? {}) });
  const logger = resolvePultLogger(options.logger, [
    alertRuntime.webhookUrl,
    alertConfig.smtp?.pass,
    config.oidcClientSecret,
    config.secretsKey,
    alertConfig.telegramBotToken ?? null,
    alertConfig.telegramBotToken ? TELEGRAM_API_BASE : null,
  ]);
  // Пульт в проде сидит за Caddy в приватной docker-сети и наружу не торчит.
  // Доверяем X-Forwarded-For только соединению из private-сети (Caddy
  // перезаписывает заголовок адресом клиента), а loopback/публичный адрес
  // заголовком управлять не может — иначе rate-limit /auth/login обходился бы
  // подменой X-Forwarded-For в обход Caddy.
  const app = Fastify({ logger, trustProxy: ["uniquelocal"] });

  app.decorate("pultHub", hub);
  app.decorate("pultSpaces", spaces);
  app.decorate("pultConfig", config);
  app.decorate("pultSecretsKey", secretsKey);
  app.decorate("pultNow", now);
  app.decorate("pultGetSession", getSession);
  app.decorate("pultAlerts", alertRuntime);
  app.decorate("pultAlertConfig", alertConfig);
  const telegram = createTelegramService({
    hub,
    token: alertConfig.telegramBotToken ?? null,
    fetchImpl: alertRuntime.telegramFetchImpl,
    now,
    localeForSpace: (spaceId) => {
      try {
        const person = getPersonBySpaceId(hub, spaceId);
        return alertLocale(getSettings(spaces.open(spaceId)).locale, person?.locale ?? null);
      } catch {
        return "ru";
      }
    },
    onError: (message) => app.log.error(message),
  });
  app.decorate("pultTelegram", telegram);
  app.decorateRequest("pultSession", null);
  app.decorateRequest("pultSpaceDb", null);

  // Раньше входа и разбора тела: чужой Origin на меняющем запросе — 403.
  app.addHook("onRequest", requireSameOrigin);

  app.get("/healthz", async (_request, reply) => {
    const ok = db.ping();
    if (!ok) return reply.code(503).send({ ok: false, version: config.version });
    return { ok: true, version: config.version };
  });

  await runForAllSpaces(
    {
      hub,
      spaces,
      ownerSub: config.ownerSub,
      onError: (error, spaceId) => {
        app.log.error({ err: error, spaceId }, "Пульт: ошибка стартовой задачи пространства");
      },
    },
    ({ db: spaceDb }) => {
      if (!spaceDb.ping()) return;
      const at = now();
      applyAutoPayments(spaceDb, at);
      sweepSilence(spaceDb, at, alertRuntime.outages);
      compactMeasurements(spaceDb, at);
    },
  );

  const probeDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../probe");
  const probeRoutes: Array<{ route: string; file: string; type: string }> = [
    {
      route: "/probe/pult-probe.sh",
      file: "pult-probe.sh",
      type: "text/x-shellscript; charset=utf-8",
    },
    {
      route: "/probe/pult-probe.service",
      file: "pult-probe.service",
      type: "text/plain; charset=utf-8",
    },
    {
      route: "/probe/pult-probe.timer",
      file: "pult-probe.timer",
      type: "text/plain; charset=utf-8",
    },
  ];
  for (const { route, file, type } of probeRoutes) {
    app.get(route, async (_request, reply) => {
      const filePath = resolve(probeDir, file);
      if (!existsSync(filePath)) {
        return reply.code(404).send({ error: "probe_not_found" });
      }
      return reply.type(type).send(readFileSync(filePath, "utf8"));
    });
  }

  // Приём замеров — вне входа по сессии: ключ сборщика привязан к ресурсу.
  app.post(
    "/ingest",
    { bodyLimit: INGEST_BODY_LIMIT },
    async (request, reply) => {
      const at = now();
      const token = extractBuilderToken(request.headers);
      // Указатель в hub ведёт ключ сборщика в пространство его человека;
      // старая база владельца остаётся запасным путём для ключей до переноса.
      const target = resolveIngestTarget({ hub, spaces, legacyDb: db, token });
      if (!target.ok) {
        request.log.error("Не удалось открыть пространство ключа сборщика");
        return reply.code(401).send({ error: "unauthorized" });
      }
      const ingestDb = target.db;
      let key;
      try {
        key = authenticateBuilderKey(ingestDb, token);
      } catch (error) {
        request.log.error({ err: error }, "Не удалось проверить ключ сборщика");
        return reply.code(401).send({ error: "unauthorized" });
      }
      if (!key) return reply.code(401).send({ error: "unauthorized" });
      const parsed = ingestBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "validation", details: parsed.error.flatten() });
      }
      let result;
      try {
        result = ingestMeasurement(ingestDb, key, parsed.data, at);
      } catch (error) {
        request.log.error({ err: error }, "Не удалось записать замер в пространство");
        return reply.code(503).send({ error: "space_unavailable" });
      }
      if (!result.ok) return reply.code(result.code).send({ error: result.error });
      return reply.code(200).send({ ok: true, measurement: result.measurement });
    },
  );

  await app.register(mcpPlugin);
  await app.register(authPlugin);
  await app.register(apiPlugin);

  if (existsSync(config.webDir)) {
    const inviteContactUrl = normalizeInviteContactUrl(config.inviteContactUrl);
    // TAS-1433: no-store на всех адресах приложения. Из кэша страница пришла бы
    // со ссылкой на бандл прошлого выпуска, которого на сервере уже нет.
    const sendAppIndex = (reply: FastifyReply) => {
      const html = readFileSync(join(config.webDir, "index.html"), "utf8");
      reply.header("Cache-Control", "no-store");
      reply.type("text/html; charset=utf-8");
      return reply.send(html);
    };
    const sendLanding = (reply: FastifyReply, lang: "ru" | "en") => {
      reply.header("Cache-Control", "no-store");
      reply.header("Vary", "Accept-Language, Cookie");
      reply.type("text/html; charset=utf-8");
      const html = readLandingHtml(config.webDir, lang);
      if (html === null) return sendAppIndex(reply);
      return reply.send(renderLanding(html, inviteContactUrl));
    };

    // TAS-1397: явные маршруты до fastifyStatic — иначе он сам отдаст
    // index.html приложения на / и лендинг не успеет решиться по сессии.
    app.get("/", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      reply.header("Vary", "Accept-Language, Cookie");
      const session = await getSession(request);
      const person = session ? getPersonBySub(hub, session.sub) : null;
      if (session && person) return sendAppIndex(reply);
      const lang = prefersRussian(request.headers["accept-language"]) ? "ru" : "en";
      return sendLanding(reply, lang);
    });
    app.get("/en", async (_request, reply) => sendLanding(reply, "en"));
    app.get("/ru", async (_request, reply) => sendLanding(reply, "ru"));

    await app.register(fastifyStatic, {
      root: config.webDir,
      prefix: "/",
      allowedPath: (pathname) => !isLandingTemplatePath(pathname),
      // TAS-1433: в /assets имена с хешем — содержимое по имени не меняется.
      // Долгий кэш даёт старой вкладке открыться и после нового выпуска.
      setHeaders: (reply, path) => {
        if (path.startsWith(join(config.webDir, "assets"))) {
          reply.header("Cache-Control", "public, max-age=31536000, immutable");
        }
      },
    });
    // TAS-1352: вид и вход живут в адресе — при перезагрузке/прямом переходе
    // отдаём index.html, а не 404. /api, /auth, /healthz и файлы не перехватываем.
    const spaRoutes = new Set(["/", "/links", "/calendar", "/load", "/resources", "/login"]);
    const calendarMonth = /^\/calendar\/\d{4}-(0[1-9]|1[0-2])$/;
    const invitePath = /^\/invite\/[^/]+$/;
    app.setNotFoundHandler(async (request, reply) => {
      const pathname = request.url.split("?")[0] ?? "/";
      if (request.method !== "GET" && request.method !== "HEAD") {
        return reply.code(404).send({ error: "not_found" });
      }
      if (invitePath.test(pathname)) {
        const session = await getSession(request);
        const person = session ? getPersonBySub(hub, session.sub) : null;
        if (session && person) return reply.code(302).redirect("/");
        return sendAppIndex(reply);
      }
      if (spaRoutes.has(pathname) || calendarMonth.test(pathname)) {
        return sendAppIndex(reply);
      }
      return reply.code(404).send({ error: "not_found" });
    });
  } else {
    app.get("/", async (_request, reply) =>
      reply
        .code(503)
        .type("text/plain; charset=utf-8")
        .send(`Веб ещё не собран: нет каталога ${config.webDir}`),
    );
  }

  app.addHook("onReady", async () => {
    limitsPoller.start();
    telegram.start();
  });

  app.addHook("onClose", async () => {
    await telegram.stop();
    await limitsPoller.stop();
    if (ownSpaces) spaces.closeAll();
    if (ownHub) hub.close();
    if (syntheticDir !== null) rmSync(syntheticDir, { recursive: true, force: true });
    db.close();
  });

  return app;
}
