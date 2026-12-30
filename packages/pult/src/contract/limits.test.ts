import { describe, expect, it } from "vitest";
import {
  balanceDueDate,
  balanceTermDays,
  isBalanceFresh,
  isReadingFresh,
  modelLimitSchema,
  resourceDueDate,
  resourceSchema,
  resourceStatus,
  rows,
  settingsSchema,
  withBalanceDue,
  type Resource,
} from "./index.js";

const NOW = new Date("2026-11-18T10:00:00+03:00"); // 18 ноября 2026, 10:00 МСК

function makeResource(overrides: Partial<Record<string, unknown>> = {}): Resource {
  return resourceSchema.parse({
    id: "r-1",
    kind: "balance",
    name: "Баланс",
    price: null,
    currency: "RUB",
    period: null,
    paidUntil: null,
    payment: "manual",
    ownership: "own",
    ...overrides,
  });
}

function daysAgoIso(hours: number): string {
  return new Date(NOW.getTime() - hours * 3_600_000).toISOString();
}

describe("contract/limits: баланс", () => {
  it("срок баланса = floor(остаток / расход в день), ноль и неизвестный расход без срока и без деления на ноль", () => {
    expect(balanceTermDays(4450, 635.7)).toBe(7);
    expect(balanceTermDays(38, 2)).toBe(19);
    expect(balanceTermDays(0.3, 0.1)).toBe(3);
    expect(balanceTermDays(100, 0)).toBeNull();
    expect(balanceTermDays(100, null)).toBeNull();
    expect(balanceTermDays(100, undefined)).toBeNull();
    expect(balanceTermDays(100, Number.NaN)).toBeNull();
    expect(balanceTermDays(100, -1)).toBeNull();
  });

  it("срок считается от даты записи по Москве и переносится через месяц", () => {
    expect(
      balanceDueDate({
        amount: 4450,
        dailySpend: 635.7,
        recordedAt: "2026-11-18T10:00:00+03:00",
      }),
    ).toBe("2026-11-25");
    // 23:30 по UTC-2 — уже 19 ноября по Москве, + 1 полные сутки = 20 ноября.
    expect(
      balanceDueDate({
        amount: 2,
        dailySpend: 2,
        recordedAt: "2026-11-18T23:30:00-02:00",
      }),
    ).toBe("2026-11-20");
    expect(
      balanceDueDate({
        amount: 500,
        dailySpend: 0,
        recordedAt: "2026-11-18T10:00:00+03:00",
      }),
    ).toBeNull();
    expect(
      balanceDueDate({
        amount: 500,
        dailySpend: null,
        recordedAt: "2026-11-18T10:00:00+03:00",
      }),
    ).toBeNull();
  });

  it("ручной баланс не стареет и срок от даты записи красит строку; расход 0 — строка без срока", () => {
    const settings = settingsSchema.parse({});
    const manual = makeResource({
      id: "manual",
      name: "Anthropic",
      balance: {
        amount: 50,
        dailySpend: 10,
        recordedAt: "2026-11-13T10:00:00+03:00",
      },
    });
    const state = { resources: [manual], modelLimits: [], checks: [], measurements: [], incidents: [] };
    // Записано 5 дней назад, остатка на 5 дней: срок 18 ноября — сегодня.
    expect(resourceDueDate(manual, NOW)).toBe("2026-11-18");
    expect(resourceStatus(manual, state, settings, NOW)).toBe("yellow");
    const row = rows(state, settings, NOW).find((item) => item.id === "resource:manual");
    expect(row).toMatchObject({ due: "2026-11-18", status: "yellow", section: "pay" });

    const later = new Date("2026-11-20T10:00:00+03:00");
    expect(resourceStatus(manual, state, settings, later)).toBe("red");

    const zero = makeResource({
      id: "zero",
      name: "Zero",
      paidUntil: "2026-11-20",
      balance: {
        amount: 500,
        dailySpend: 0,
        recordedAt: "2026-11-18T10:00:00+03:00",
      },
    });
    const zeroState = { resources: [zero], modelLimits: [], checks: [], measurements: [], incidents: [] };
    expect(resourceDueDate(zero, NOW)).toBeNull();
    expect(resourceStatus(zero, zeroState, settings, NOW)).toBe("none");
    const zeroRow = rows(zeroState, settings, NOW).find((item) => item.id === "resource:zero");
    expect(zeroRow).toMatchObject({ due: null, status: "none", section: "none", label: "без срока" });
  });

  it("баланс Timeweb старше суток неизвестен, 23 часа — ещё свеж; withBalanceDue с now пишет действующий срок", () => {
    const fresh = makeResource({
      id: "tw-fresh",
      name: "Timeweb Cloud",
      balance: {
        amount: 2880,
        dailySpend: 288,
        recordedAt: daysAgoIso(23),
        source: "timeweb",
      },
    });
    const stale = makeResource({
      id: "tw-stale",
      name: "Timeweb Cloud",
      balance: {
        amount: 2880,
        dailySpend: 288,
        recordedAt: daysAgoIso(25),
        source: "timeweb",
      },
    });
    expect(isBalanceFresh(fresh.balance!, NOW)).toBe(true);
    expect(isBalanceFresh(stale.balance!, NOW)).toBe(false);
    expect(isReadingFresh(daysAgoIso(23), NOW)).toBe(true);
    expect(isReadingFresh(daysAgoIso(25), NOW)).toBe(false);
    expect(resourceDueDate(fresh, NOW)).toBe("2026-11-27");
    expect(resourceDueDate(stale, NOW)).toBeNull();
    expect(withBalanceDue(fresh, NOW).paidUntil).toBe("2026-11-27");
    expect(withBalanceDue(stale, NOW).paidUntil).toBeNull();
    expect(withBalanceDue(makeResource({ id: "legacy", paidUntil: "2026-11-21" })).paidUntil).toBe(
      "2026-11-21",
    );
  });

  it("балансы OpenRouter и DeepSeek из API старше суток тоже неизвестны, 23 часа — свежи", () => {
    for (const source of ["openrouter", "deepseek"] as const) {
      const fresh = makeResource({
        id: `${source}-fresh`,
        balance: {
          amount: 10,
          dailySpend: 2,
          recordedAt: daysAgoIso(23),
          source,
        },
      });
      const stale = makeResource({
        id: `${source}-stale`,
        balance: {
          amount: 10,
          dailySpend: 2,
          recordedAt: daysAgoIso(25),
          source,
        },
      });
      expect(isBalanceFresh(fresh.balance!, NOW)).toBe(true);
      expect(isBalanceFresh(stale.balance!, NOW)).toBe(false);
      expect(resourceDueDate(fresh, NOW)).toBe("2026-11-22");
      expect(resourceDueDate(stale, NOW)).toBeNull();
      expect(withBalanceDue(fresh, NOW).paidUntil).toBe("2026-11-22");
      expect(withBalanceDue(stale, NOW).paidUntil).toBeNull();
    }
  });
});

describe("contract/limits: свежесть лимита модели", () => {
  it("23 часа — прежний лимит красит строку, 25 часов — лимит неизвестен, строки нет", () => {
    const settings = settingsSchema.parse({});
    const sub = makeResource({
      id: "sub-1",
      kind: "subscription",
      name: "Claude Max 20x",
      paidUntil: "2026-12-24",
    });
    const makeLimit = (measuredAt: string) =>
      modelLimitSchema.parse({
        resourceId: "sub-1",
        window: "fiveHour",
        fraction: 0.95,
        resetsAt: "2026-11-25T10:00:00+03:00",
        measuredAt,
      });

    const state23 = { resources: [sub], modelLimits: [makeLimit(daysAgoIso(23))] };
    expect(resourceStatus(sub, state23, settings, NOW)).toBe("yellow");
    const list23 = rows(state23, settings, NOW);
    expect(list23.find((row) => row.kind === "limit")).toMatchObject({
      id: "limit:sub-1",
      status: "yellow",
      section: "bad",
    });

    const state25 = { resources: [sub], modelLimits: [makeLimit(daysAgoIso(25))] };
    expect(resourceStatus(sub, state25, settings, NOW)).toBe("green");
    expect(rows(state25, settings, NOW).some((row) => row.kind === "limit")).toBe(false);
  });
});
