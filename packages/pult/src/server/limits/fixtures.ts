// Записанные ответы источников для тестов и разбора.
// TeamClaude: GET /teamclaude/quota (utilization — доля 0..1, resetAt — epoch-мс).
export const RECORDED_TEAMCLAUDE = {
  accounts: [
    {
      name: "claude-max-20x",
      type: "oauth",
      disabled: false,
      status: "ok",
      tier: { rateLimitTier: "default_claude_max_20x", seatTier: null, weight: 20 },
      sessionWindow: true,
      buckets: {
        fiveHour: {
          utilization: 0.03,
          remaining: 0.97,
          resetAt: 1790239200000,
          source: "unified5h",
        },
        weeklyShared: {
          utilization: 0.01,
          remaining: 0.99,
          resetAt: 1790414400000,
          source: "unified7d",
        },
        weeklySonnet: {
          utilization: 0.27,
          remaining: 0.73,
          resetAt: 1790414400000,
          source: "unified7dSonnet",
        },
        weeklyFable: {
          utilization: 0.04,
          remaining: 0.96,
          resetAt: 1790414400000,
          source: "unified7dFable",
        },
      },
    },
    {
      name: "claude-max-5x",
      type: "oauth",
      buckets: {
        fiveHour: { utilization: 0.07, resetAt: 1790229840000, source: "unified5h" },
        weeklyShared: { utilization: 0.09, resetAt: 1790366400000, source: "unified7d" },
        weeklySonnet: null,
        weeklyFable: null,
      },
    },
    {
      name: "only-fable",
      type: "oauth",
      buckets: {
        weeklyFable: { utilization: 0.5, resetAt: null, source: "unified7dFable" },
      },
    },
  ],
  aggregate: {},
  unknownTiers: [],
};

// OpenRouter: GET /api/v1/credits (выдуманные числа для тестов).
export const RECORDED_OPENROUTER = {
  data: {
    total_credits: 10,
    total_usage: 3.25,
  },
};

// DeepSeek: GET /user/balance (выдуманные числа для тестов).
export const RECORDED_DEEPSEEK = {
  is_available: true,
  balance_infos: [
    {
      currency: "CNY",
      total_balance: "0.00",
      granted_balance: "0.00",
      topped_up_balance: "0.00",
    },
    {
      currency: "USD",
      total_balance: "8.00",
      granted_balance: "0.00",
      topped_up_balance: "8.00",
    },
  ],
};

// Timeweb Cloud: GET /api/v1/account/finances.
export const RECORDED_TIMEWEB = {
  finances: {
    balance: 4450,
    currency: "RUB",
    discount_end_date_at: null,
    discount_percent: 0,
    hourly_cost: 12,
    hourly_fee: 12,
    monthly_cost: 8760,
    monthly_fee: 8760,
    total_paid: 12000,
    hours_left: 370.833333,
    autopay_card_info: null,
  },
  response_id: "94608d15-8672-4eed-8ab6-28bd6fa3cdf7",
};
