export type BotEnv = Record<string, string | undefined>;

export function readBotEnv(): BotEnv {
  const meta = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  return { ...meta, ...process.env };
}

export function readBotConfig(env: BotEnv = readBotEnv()) {
  const ownerId = Number(env.TRIGGER_OWNER_ID ?? env.PLUGIN_OWNER_ID ?? "650849996");
  const pluginOwner = Number(env.PLUGIN_OWNER_ID ?? "650849996");
  const allowedIds = (env.ALLOWED_USER_IDS ?? "650849996")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean)
    .map(Number)
    .filter(n => Number.isSafeInteger(n) && n > 0);

  const roleIds = (key: string, fallback: number[]) => {
    const raw = env[key];
    if (raw === undefined) return new Set(fallback);
    return new Set(
      raw
        .split(",")
        .map(s => s.trim())
        .filter(Boolean)
        .map(Number)
        .filter(n => Number.isSafeInteger(n) && allowedIds.includes(n)),
    );
  };

  const publishers = roleIds("PLUGIN_PUBLISHER_IDS", [ownerId]);
  const modelAdmins = roleIds("MODEL_ADMIN_IDS", [ownerId]);
  const badgeAdmins = roleIds("BADGE_ADMIN_IDS", env.ALLOWED_USER_IDS !== undefined ? allowedIds : [ownerId]);
  const badgeOwnerRaw = env.BADGE_OWNER_ID ?? env.TRIGGER_OWNER_ID ?? env.PLUGIN_OWNER_ID ?? String(ownerId);
  const badgeOwnerId = /^\d+$/.test(badgeOwnerRaw) ? Number(badgeOwnerRaw) : undefined;
  const icons = (env.SUPPORTER_EMOJI_IDS ?? "")
    .split(",")
    .map(s => s.trim())
    .filter(id => /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n)
    .slice(0, 48);

  const devRaw = env.WEBAPP_DEV_USER_ID?.trim();
  const webAppDevUserId = !env.VERCEL && !import.meta.env?.PROD && devRaw && /^\d+$/.test(devRaw) ? Number(devRaw) : undefined;

  return {
    token: env.TG_BOT_TOKEN?.trim(),
    ownerId,
    pluginOwner,
    badgeOwnerId,
    icons,
    webAppDevUserId,
    isAllowed: (id: number) => allowedIds.includes(id),
    isBadgeAdmin: (id: number) => id === badgeOwnerId || badgeAdmins.has(id),
    isPublisher: (id: number) => publishers.has(id),
    isModelAdmin: (id: number) => id === ownerId || modelAdmins.has(id),
  };
}
