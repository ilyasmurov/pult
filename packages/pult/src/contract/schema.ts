import { z } from "zod";

/**
 * Поле, для которого «неизвестно» — законное значение (нет данных о цене,
 * сроке или периоде). Единственное обозначение — `null`; строки `"unknown"`
 * нет, чтобы суммы и статусы не считали одно и то же двумя разными способами.
 */
export const unknownable = <T extends z.ZodTypeAny>(schema: T) =>
  z.union([schema, z.null()]);

function isCalendarDate(value: string): boolean {
  const [year = 0, month = 0, day = 0] = value.split("-").map(Number);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  return day <= daysInMonth;
}

export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "ожидается дата YYYY-MM-DD")
  .refine(isCalendarDate, "такой даты нет в календаре");
export const isoDateTime = z
  .string()
  .datetime({ offset: true })
  .refine(
    (value) => Number.isFinite(Date.parse(value)),
    "некорректное смещение времени",
  );

export const localeSchema = z.enum(["ru", "en"]);
export type Locale = z.infer<typeof localeSchema>;

export const resourceKindSchema = z.enum(["server", "domain", "subscription", "balance", "other"]);
export const resourcePeriodSchema = unknownable(z.enum(["month", "year", "none"]));
export const resourcePaymentSchema = z.enum(["auto", "manual"]);
export const resourceOwnershipSchema = z.enum(["own", "other"]);
export const currencySchema = z.enum(["RUB", "USD", "EUR"]);

export const balanceSourceSchema = z.enum([
  "manual",
  "timeweb",
  "openrouter",
  "deepseek",
]);
export type BalanceSource = z.infer<typeof balanceSourceSchema>;

/**
 * Остаток и скорость расхода для баланса сервиса. Баланс — прогноз:
 * `amount` денег хватает на `amount / dailySpend` дней от `recordedAt`.
 */
export const balanceSchema = z.object({
  amount: z.number().finite().nonnegative(),
  // `null` — расход неизвестен; ноль — тоже «срока нет» (деления на ноль нет).
  dailySpend: z.number().finite().nonnegative().nullable(),
  recordedAt: isoDateTime,
  // `timeweb`, `openrouter`, `deepseek` — число пришло опросом API и стареет
  // за сутки; ручное/старое без поля не стареет, срок считается от даты записи.
  source: balanceSourceSchema.optional(),
});

export const resourceSchema = z.object({
  id: z.string().min(1),
  kind: resourceKindSchema,
  name: z.string().min(1),
  hoster: z.string().nullable().optional(),
  location: z.string().nullable().optional(),
  consoleUrl: z.union([z.string().url(), z.literal("")]).nullable().optional(),
  // Адрес сайта ресурса: по нему проверка `kind: "site"` находит ресурс.
  siteUrl: z.union([z.string().url(), z.literal("")]).nullable().optional(),
  // Обязательный ресурс: если сборщик молчит, строка красная; необязательный — жёлтая.
  required: z.boolean().default(true),
  price: unknownable(z.number().finite().nonnegative()),
  currency: unknownable(currencySchema),
  period: resourcePeriodSchema,
  paidUntil: unknownable(isoDate),
  // День оплаты хранится отдельно от даты, чтобы 31-е возвращалось после
  // короткого месяца (спека «Сроки и деньги»).
  paymentDay: z.number().int().min(1).max(31).nullable().optional(),
  payment: resourcePaymentSchema,
  ownership: resourceOwnershipSchema,
  projectIds: z.array(z.string().min(1)).default([]),
  breaksWithout: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  balance: balanceSchema.nullable().optional(),
  quotaAccount: z.string().min(1).nullable().optional(),
  // TAS-1406: подписка на ИИ. null — не выбирали, вид решает название;
  // true/false — явный выбор человека главнее названия. Старые записи без
  // поля читаются как null.
  isAi: z.boolean().nullable().default(null),
});

/**
 * Слова в названии подписки, по которым она считается ИИ, если `isAi` не
 * выбран (null). Без учёта регистра; достаточно вхождения слова в название.
 */
export const AI_SUBSCRIPTION_WORDS: readonly string[] = [
  "claude",
  "chatgpt",
  "openai",
  "gemini",
  "grok",
  "supergrok",
  "kimi",
  "glm",
  "copilot",
  "cursor",
  "midjourney",
];

/** Итоговое «подписка на ИИ»: явный isAi главнее названия. */
export function isAiSubscription(
  resource: Pick<Resource, "kind" | "name" | "isAi">,
): boolean {
  if (resource.kind !== "subscription") return false;
  if (resource.isAi === true) return true;
  if (resource.isAi === false) return false;
  const name = resource.name.toLowerCase();
  return AI_SUBSCRIPTION_WORDS.some((word) => name.includes(word));
}

export const projectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  order: z.number().int().nonnegative(),
});

/**
 * Занятость одного настоящего файлового дерева. `mount` — точка монтирования
 * (`/` — корневой диск, старые поля замера относятся именно к нему).
 * `percent: null` (и пустые объёмы) — диск известен, но не опросился:
 * это «неизвестно» именно про него, а не повод снять его тревогу.
 */
export const diskSchema = z.object({
  mount: z.string().min(1),
  totalGb: z.number().finite().nonnegative().nullable(),
  freeGb: z.number().finite().nonnegative().nullable(),
  percent: z.number().finite().min(0).max(100).nullable(),
});

export const measurementSchema = z.object({
  id: z.string().min(1),
  resourceId: z.string().min(1),
  measuredAt: isoDateTime,
  cpuPercent: z.number().finite().min(0).max(100),
  memoryUsedGb: z.number().finite().nonnegative(),
  memoryTotalGb: z.number().finite().positive(),
  diskPercent: z.number().finite().min(0).max(100),
  // Ядра и объём/остаток диска; старые замеры и сборщики без них — null/нет поля.
  cpuCount: z.number().int().positive().nullable().optional(),
  diskTotalGb: z.number().finite().positive().nullable().optional(),
  diskFreeGb: z.number().finite().nonnegative().nullable().optional(),
  // Все настоящие диски сервера; замер старого сборщика поля не имеет.
  // null — сборщик не смог получить данные о дисках (df упал/завис):
  // это «неизвестно», а не пустой список и не корень с 0 %.
  disks: z.array(diskSchema).max(16).nullable().optional(),
  containers: z.number().int().nonnegative().nullable().optional(),
  startedAt: isoDateTime.nullable(),
  rebootPending: z.boolean(),
  // Упавшие службы systemd на момент замера; старые замеры поля не имеют.
  failedServices: z.array(z.string().min(1)).max(200).optional(),
});

export const checkKindSchema = z.enum(["site", "backup", "connection", "domain", "unit"]);

export const checkSchema = z.object({
  id: z.string().min(1),
  kind: checkKindSchema,
  target: z.string().min(1),
  resourceId: z.string().min(1).nullable().optional(),
  lastSuccessAt: isoDateTime.nullable(),
  lastErrorAt: isoDateTime.nullable(),
  lastError: z.string().nullable().optional(),
  // Копия базы, которая делается вручную: расписания нет, поэтому строка жёлтая.
  manual: z.boolean().default(false),
  // Срок сертификата берётся из того же TLS-соединения, что и проверка сайта.
  certificateExpiresAt: isoDateTime.nullable().optional(),
  // Сколько раз подряд проверка сайта не прошла (происшествие — с третьей).
  consecutiveFailures: z.number().int().nonnegative().optional(),
  // Когда проверка фактически выполнялась (для суточного домена и истории).
  checkedAt: isoDateTime.nullable().optional(),
});

/**
 * Замер лимита модели. `fraction` — доля израсходованного окна от 0 до 1
 * (0.9 = 90 %). `resetsAt` — когда окно сбросится, `measuredAt` — когда снят замер.
 */
export const modelLimitSchema = z.object({
  resourceId: z.string().min(1),
  window: z.string().min(1),
  fraction: z.number().finite().min(0).max(1),
  resetsAt: isoDateTime.nullable(),
  measuredAt: isoDateTime,
});

export const incidentKindSchema = z.enum(["server", "site", "backup", "connection"]);

export const incidentSchema = z.object({
  id: z.string().min(1),
  kind: incidentKindSchema,
  title: z.string().min(1),
  resourceId: z.string().min(1).nullable().optional(),
  startedAt: isoDateTime,
  endedAt: isoDateTime.nullable(),
});

export const alertSettingsSchema = z.object({
  payment: z.boolean().default(true),
  server: z.boolean().default(true),
  site: z.boolean().default(true),
  backup: z.boolean().default(true),
  disk: z.boolean().default(true),
  modelLimit: z.boolean().default(true),
  // Память тревожит по умолчанию; процессор — нет: сборочные машины
  // работают на полную, и это норма.
  memory: z.boolean().default(true),
  cpu: z.boolean().default(false),
});

export const thresholdsSchema = z.object({
  serverDays: z.number().int().min(1).default(7),
  domainDays: z.number().int().min(1).default(30),
  otherDays: z.number().int().min(1).default(3),
});

export const settingsSchema = z.object({
  thresholds: thresholdsSchema.default({}),
  alerts: alertSettingsSchema.default({}),
  showForeign: z.boolean().default(true),
  // Явный выбор языка; null — по списку языков браузера/Accept-Language.
  locale: localeSchema.nullable().default(null),
});

export type ResourceKind = z.infer<typeof resourceKindSchema>;
export type ResourcePeriod = z.infer<typeof resourcePeriodSchema>;
export type ResourceOwnership = z.infer<typeof resourceOwnershipSchema>;
export type Currency = z.infer<typeof currencySchema>;
export type Balance = z.infer<typeof balanceSchema>;
export type Resource = z.infer<typeof resourceSchema>;
export type Project = z.infer<typeof projectSchema>;
export type Measurement = z.infer<typeof measurementSchema>;
export type DiskUsage = z.infer<typeof diskSchema>;

/**
 * Диски замера с корнем на месте: новый сборщик присылает список `disks`,
 * старый — только `diskPercent/diskTotalGb/diskFreeGb` корня.
 */
export function measurementDisks(
  measurement: Pick<Measurement, "disks" | "diskPercent" | "diskTotalGb" | "diskFreeGb">,
): DiskUsage[] {
  if (measurement.disks === null) return [];
  const disks = measurement.disks ?? [];
  if (disks.some((disk) => disk.mount === "/")) return disks;
  return [
    {
      mount: "/",
      totalGb: measurement.diskTotalGb ?? 0,
      freeGb: measurement.diskFreeGb ?? 0,
      percent: measurement.diskPercent,
    },
    ...disks,
  ];
}
export type CheckKind = z.infer<typeof checkKindSchema>;
export type Check = z.infer<typeof checkSchema>;
export type ModelLimit = z.infer<typeof modelLimitSchema>;
export type IncidentKind = z.infer<typeof incidentKindSchema>;
export type Incident = z.infer<typeof incidentSchema>;
/**
 * Новые виды тревог необязательны в типе, чтобы старые литералы настроек
 * (в т.ч. в вебе) не ломались типизацией; `settingsSchema.parse` всегда
 * возвращает их заполненными значениями по умолчанию.
 */
export type AlertSettings = {
  payment: boolean;
  server: boolean;
  site: boolean;
  backup: boolean;
  disk: boolean;
  modelLimit: boolean;
  memory?: boolean;
  cpu?: boolean;
};
export type Thresholds = z.infer<typeof thresholdsSchema>;
export type Settings = {
  thresholds: Thresholds;
  alerts: AlertSettings;
  showForeign: boolean;
  locale: Locale | null;
};
