import { fromDayNumber, toDayNumber } from "./dates.js";
import type { Balance, Resource } from "./schema.js";

/** Замер источника старше суток считается неизвестным. */
export const READINGS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function readingAgeMs(measuredAt: string, now: Date): number | null {
  const time = Date.parse(measuredAt);
  if (!Number.isFinite(time)) return null;
  return now.getTime() - time;
}

/** Свеж ли замер: не старше суток. */
export function isReadingFresh(measuredAt: string, now: Date): boolean {
  const age = readingAgeMs(measuredAt, now);
  return age !== null && age <= READINGS_MAX_AGE_MS;
}

function finiteNonNegative(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Сколько полных суток хватит остатка: floor(amount / dailySpend).
 * Расход ноль или неизвестен — срока нет (`null`), деления на ноль нет.
 */
export function balanceTermDays(
  amount: number,
  dailySpend: number | null | undefined,
): number | null {
  if (!finiteNonNegative(amount) || !finiteNonNegative(dailySpend) || dailySpend <= 0) {
    return null;
  }
  // 0.3 / 0.1 в двоичной арифметике даёт 2.9999999999999996 — крошечная
  // поправка не даёт округлить вниз лишний день, не меняя настоящий floor.
  return Math.floor(amount / dailySpend + 1e-9);
}

/** Срок баланса от даты записи (день по Москве) + полные сутки остатка. */
export function balanceDueDate(balance: Balance): string | null {
  const days = balanceTermDays(balance.amount, balance.dailySpend);
  if (days === null) return null;
  return fromDayNumber(toDayNumber(balance.recordedAt) + days);
}

/**
 * Свеж ли баланс: ручной не стареет, полученный опросом по API (Timeweb,
 * OpenRouter, DeepSeek) — старше суток неизвестен.
 */
export function isBalanceFresh(balance: Balance, now: Date): boolean {
  if (balance.source === undefined || balance.source === "manual") return true;
  return isReadingFresh(balance.recordedAt, now);
}

/**
 * Действующий срок ресурса с учётом правил баланса. Для баланса с записью
 * срок считается от даты записи и остатка; нулевой/неизвестный расход и
 * устаревший источник срока не дают. Старые ресурсы без `balance` работают
 * по сохранённому `paidUntil`.
 */
export function resourceDueDate(resource: Resource, now: Date): string | null {
  if (resource.kind === "balance" && resource.balance !== null && resource.balance !== undefined) {
    if (!isBalanceFresh(resource.balance, now)) return null;
    return balanceDueDate(resource.balance);
  }
  return resource.paidUntil ?? null;
}

/**
 * Записать действующий срок баланса в `paidUntil` (для хранения и ответа API).
 * С `now` учитывает свежесть источника тем же правилом, что `resourceDueDate`:
 * устаревший API-баланс срока не имеет. Без `now` — только арифметика.
 */
export function withBalanceDue(resource: Resource, now?: Date): Resource {
  if (resource.kind !== "balance" || resource.balance === null || resource.balance === undefined) {
    return resource;
  }
  const due = now === undefined ? balanceDueDate(resource.balance) : resourceDueDate(resource, now);
  return { ...resource, paidUntil: due };
}
