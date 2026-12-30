/**
 * Окружение источников лимитов и балансов владельца. Ключ пустой или
 * отсутствует — этот источник из окружения молча выключен. Ключи сервисов
 * OpenRouter/DeepSeek хранятся в пространствах и в окружении не читаются.
 */
export type TeamClaudeEnv = {
  url: string;
  apiKey: string;
};

export type TimewebEnv = {
  url: string;
  token: string;
};

export type LimitsEnv = {
  teamclaude: TeamClaudeEnv | null;
  timeweb: TimewebEnv | null;
};

const DEFAULT_TEAMCLAUDE_URL = "http://127.0.0.1:3456/teamclaude/quota";
const DEFAULT_TIMEWEB_URL = "https://api.timeweb.cloud/api/v1/account/finances";

function pick(env: NodeJS.ProcessEnv, ...names: string[]): string | null {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return null;
}

function teamClaudeUrl(raw: string | null): string {
  const value = raw ?? DEFAULT_TEAMCLAUDE_URL;
  try {
    const url = new URL(value);
    if (url.pathname === "/" || url.pathname === "") url.pathname = "/teamclaude/quota";
    return url.toString();
  } catch {
    return value;
  }
}

function timewebUrl(raw: string | null): string {
  const value = raw ?? DEFAULT_TIMEWEB_URL;
  try {
    const url = new URL(value);
    if (url.pathname === "/" || url.pathname === "") {
      url.pathname = "/api/v1/account/finances";
    } else if (url.pathname.replace(/\/+$/, "") === "/api/v1") {
      url.pathname = "/api/v1/account/finances";
    }
    return url.toString();
  } catch {
    return value;
  }
}

export function readLimitsEnv(env: NodeJS.ProcessEnv = process.env): LimitsEnv {
  const teamApiKey = pick(env, "PULT_TEAMCLAUDE_API_KEY", "TEAMCLAUDE_API_KEY");
  const teamUrl = pick(env, "PULT_TEAMCLAUDE_URL", "TEAMCLAUDE_URL");
  const timewebToken = pick(env, "TIMEWEB_CLOUD_TOKEN", "PULT_TIMEWEB_TOKEN");
  const timewebUrlRaw = pick(env, "PULT_TIMEWEB_URL", "TIMEWEB_API_URL");
  return {
    teamclaude: teamApiKey
      ? { url: teamClaudeUrl(teamUrl), apiKey: teamApiKey }
      : null,
    timeweb: timewebToken
      ? { url: timewebUrl(timewebUrlRaw), token: timewebToken }
      : null,
  };
}
