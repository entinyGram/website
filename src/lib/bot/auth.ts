import { createHmac, timingSafeEqual } from "node:crypto";

export const validUserId = (id: number) => Number.isSafeInteger(id) && id > 0 && id <= 1_000_000_000_000;

export type WebAppUser = {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
  photo_url?: string;
};

export type VerifyResult =
  | { ok: true; user: WebAppUser; authDate: number; dev?: boolean }
  | { ok: false; error: string };

const MAX_AUTH_AGE_SEC = 24 * 60 * 60;
const MAX_CLOCK_SKEW_SEC = 5 * 60;

export function verifyInitData(initData: string, botToken: string, nowMs = Date.now()): VerifyResult {
  if (!initData || initData.length > 8192 || !botToken) return { ok: false, error: "missing_init_data" };
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return { ok: false, error: "invalid_hash" };

  const pairs: [string, string][] = [];
  for (const [k, v] of params.entries()) if (k !== "hash") pairs.push([k, v]);
  pairs.sort(([a], [b]) => a.localeCompare(b));
  const checkString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");

  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(checkString).digest();
  const provided = Buffer.from(hash, "hex");
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    return { ok: false, error: "bad_signature" };
  }

  const authDate = Number(params.get("auth_date"));
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(authDate) || authDate <= 0) return { ok: false, error: "invalid_auth_date" };
  if (nowSec - authDate > MAX_AUTH_AGE_SEC || authDate - nowSec > MAX_CLOCK_SKEW_SEC) {
    return { ok: false, error: "expired_init_data" };
  }

  const rawUser = params.get("user");
  if (!rawUser) return { ok: false, error: "missing_user" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawUser);
  } catch {
    return { ok: false, error: "invalid_user" };
  }
  if (!parsed || typeof parsed !== "object") return { ok: false, error: "invalid_user" };
  const u = parsed as Record<string, unknown>;
  const id = Number(u.id);
  if (!validUserId(id)) return { ok: false, error: "invalid_user_id" };
  return {
    ok: true,
    authDate,
    user: {
      id,
      first_name: typeof u.first_name === "string" && u.first_name.trim() ? u.first_name.slice(0, 64) : `User ${id}`,
      last_name: typeof u.last_name === "string" && u.last_name.trim() ? u.last_name.slice(0, 64) : undefined,
      username: typeof u.username === "string" && u.username.trim() ? u.username.slice(0, 64) : undefined,
      language_code: typeof u.language_code === "string" ? u.language_code.slice(0, 16) : undefined,
      photo_url: typeof u.photo_url === "string" && u.photo_url.startsWith("https://") ? u.photo_url.slice(0, 512) : undefined,
    },
  };
}

export function isLocalRequest(req: Request): boolean {
  const host = (req.headers.get("host") ?? "").split(":")[0]?.toLowerCase() ?? "";
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}
