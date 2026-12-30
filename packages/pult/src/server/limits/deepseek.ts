export type ParsedDeepSeekBalance = {
  amount: number;
  currency: "USD";
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNonNegative(value: unknown): number | null {
  if (typeof value === "boolean") return null;
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Разбор записанного ответа `GET /user/balance` DeepSeek: строка
 * `balance_infos[]` с `currency: "USD"` и `total_balance`. Чужую валюту в
 * доллары не переводим; нет USD или число битое — ошибка источника.
 */
export function parseDeepSeekBalance(body: unknown): ParsedDeepSeekBalance {
  const root = asRecord(body);
  if (!root || !Array.isArray(root.balance_infos)) {
    throw new Error("DeepSeek: в ответе нет balance_infos");
  }
  let usd: Record<string, unknown> | null = null;
  for (const raw of root.balance_infos) {
    const row = asRecord(raw);
    if (!row) continue;
    if (typeof row.currency === "string" && row.currency.trim().toUpperCase() === "USD") {
      usd = row;
      break;
    }
  }
  if (!usd) throw new Error("DeepSeek: в ответе нет баланса USD");
  const amount = finiteNonNegative(usd.total_balance);
  if (amount === null) throw new Error("DeepSeek: в балансе USD нет числа total_balance");
  return { amount, currency: "USD" };
}
