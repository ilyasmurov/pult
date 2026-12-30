export type ParsedOpenRouterCredits = {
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
 * Разбор записанного ответа `GET /api/v1/credits` OpenRouter:
 * `data.total_credits` и `data.total_usage` в USD, остаток — разница
 * (не меньше нуля). Булево, NaN/бесконечность, отрицательное и мусор в полях —
 * ошибка источника; тело ответа в текст ошибки не попадает.
 */
export function parseOpenRouterCredits(body: unknown): ParsedOpenRouterCredits {
  const root = asRecord(body);
  const data = asRecord(root?.data);
  if (!data) throw new Error("OpenRouter: в ответе нет data");
  const totalCredits = finiteNonNegative(data.total_credits);
  const totalUsage = finiteNonNegative(data.total_usage);
  if (totalCredits === null || totalUsage === null) {
    throw new Error("OpenRouter: в ответе нет total_credits или total_usage");
  }
  return {
    amount: Math.max(0, totalCredits - totalUsage),
    currency: "USD",
  };
}
