import { createHash } from "node:crypto";
import { isLocalRequest, validUserId, verifyInitData, type WebAppUser } from "./auth";
import { readBotConfig, readBotEnv } from "./config";
import { createTursoDb, type SqlValue, type TursoDb } from "./turso";
import { canDeclineReview, createSupporterApi, parseCents, parseCopy, reservedBadge } from "./supporter";
import {
  cleanPluginTags,
  compareVersion,
  MAX_PLUGIN_BYTES,
  parsePluginManifest,
  PLUGIN_ID_RE,
  PLUGIN_TAGS,
  RESERVED_PLUGIN_PREFIX,
} from "./plugin";
import { baseEmoji, emojiImages, ownIcon, parseIconPng, sendIconForReview } from "./icons";

type BotLanguage = "en" | "uk" | "ru";
type TaskType = "todo" | "idea" | "bug";
type TaskStatus = "pending" | "done" | "archive";
const DEFAULT_MODELS = ["gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.8-flash"];
const NOTE_NAME_RE = /^[\p{L}\p{N}_]{1,32}$/u;
const MAX_BODY_BYTES = 64 * 1024;
const DONATE_URL = "https://entinygram.exp.dog/donate";

const API_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: API_HEADERS });
const err = (error: string, status = 400) => json({ ok: false, error }, status);
const escHtml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const normalizeEntityId = (raw: number) => (Math.abs(raw) > 1e12 ? Math.abs(raw) - 1e12 : Math.abs(raw));

async function readJson(req: Request, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown> | null> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > maxBytes) return null;
  let text: string;
  try {
    text = await req.text();
  } catch {
    return null;
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) return null;
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isCleanProofText(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 1000) return false;
  return !/(?:[a-z][a-z0-9+.-]*:\/\/|www\.|[\p{L}\p{N}_-]+[.\u3002\uff0e][\p{L}]{2,}|(?:\d[ -]?){13,19})/iu.test(t);
}

const NOTIFY_COPY = {
  en: {
    approved: "Your supporter review was approved. Open the entinyBot app or /badge to customize your badge.",
    declined: "The owner declined your supporter review.",
    reason: "Reason",
    manualApproved: "You received supporter badge access! Open the entinyBot app or /badge to set it up.",
  },
  uk: {
    approved: "Твою заявку на бейдж підтримки схвалено. Відкрий застосунок entinyBot або /badge, щоб налаштувати бейдж.",
    declined: "Власник відхилив твою заявку на бейдж підтримки.",
    reason: "Причина",
    manualApproved: "Тобі видано доступ до бейджа підтримки! Відкрий застосунок entinyBot або /badge.",
  },
  ru: {
    approved: "Поддержка подтверждена ♡ Открой приложение entinyBot или /badge, чтобы настроить бейдж.",
    declined: "Владелец отклонил заявку на бейдж поддержки.",
    reason: "Причина",
    manualApproved: "Тебе выдан доступ к бейджу поддержки! Открой приложение entinyBot или /badge.",
  },
} as const;

async function tgSendMessage(token: string, chatId: number, text: string, parseMode?: "HTML"): Promise<{ ok: boolean; status: number; messageId?: number }> {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    signal: AbortSignal.timeout(12_000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      ...(parseMode ? { parse_mode: parseMode } : {}),
      link_preview_options: { is_disabled: true },
    }),
  });
  const body = (await res.json().catch(() => null)) as { ok?: boolean; result?: { message_id?: number } } | null;
  return { ok: res.ok && Boolean(body?.ok), status: res.status, messageId: body?.result?.message_id };
}

function listValue(value: string | null): string[] {
  try {
    const items: unknown = JSON.parse(value ?? "[]");
    return Array.isArray(items) ? items.filter((i): i is string => typeof i === "string") : [];
  } catch {
    return [];
  }
}

async function bumpSync(db: TursoDb, scope: string) {
  await db(
    "INSERT INTO bot_sync_meta(scope,rev,updated_at) VALUES (?,1,strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(scope) DO UPDATE SET rev=rev+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
    [scope],
  );
}

async function getUserLang(db: TursoDb, userId: number, detectCode?: string): Promise<BotLanguage> {
  const row = (await db<{ lang: string }>("SELECT lang FROM bot_user_settings WHERE user_id=?", [userId])).rows[0];
  if (row?.lang === "uk" || row?.lang === "ru" || row?.lang === "en") return row.lang;
  if (detectCode) {
    const key = detectCode.toLowerCase().split("-")[0];
    const detected: BotLanguage = key === "ru" || key === "uk" ? key : "en";
    await db("INSERT INTO bot_user_settings(user_id,lang) VALUES (?,?) ON CONFLICT(user_id) DO NOTHING", [userId, detected]);
    return detected;
  }
  return "en";
}

async function taskCounts(db: TursoDb, userId: number) {
  const out = { all: 0, bug: 0, idea: 0, todo: 0, done: 0, archive: 0 };
  const { rows } = await db<{ category: string; status: string; n: number }>(
    "SELECT category,status,COUNT(*) AS n FROM bot_todos WHERE user_id=? GROUP BY category,status",
    [userId],
  );
  for (const r of rows) {
    const n = Number(r.n);
    if (r.status === "done") out.done += n;
    else if (r.status === "archive") out.archive += n;
    else {
      out.all += n;
      if (r.category === "bug") out.bug += n;
      else if (r.category === "idea") out.idea += n;
      else out.todo += n;
    }
  }
  return out;
}

const GUARDED_HOLDER =
  "NOT EXISTS (SELECT 1 FROM inu_badge_holders AS protected WHERE protected.entity_id=?1 AND (protected.badge_slug IN ('supporter','entiny-maintainer') OR protected.badge_slug GLOB 'supporter-*'))";

export async function handleBotApi(req: Request, rawSubPath: string): Promise<Response> {
  const env = readBotEnv();
  const config = readBotConfig(env);
  const db = createTursoDb(env);
  const supporter = createSupporterApi(db, config.icons);
  const url = new URL(req.url);
  const path = "/" + rawSubPath.replace(/^\/+/, "");
  const method = req.method.toUpperCase();

  if (method === "GET" && path === "/health") {
    return json({ ok: true, configured: db.configured, hasToken: Boolean(config.token) });
  }

  // Authenticate Telegram initData (or localhost dev override)
  const initData = req.headers.get("x-telegram-init-data")?.trim() ?? "";
  let user: WebAppUser;
  let isDev = false;
  if (initData) {
    if (!config.token) return err("bot_token_missing", 503);
    const verified = verifyInitData(initData, config.token);
    if (!verified.ok) return err(verified.error, 401);
    user = verified.user;
  } else if (config.webAppDevUserId && isLocalRequest(req)) {
    isDev = true;
    user = { id: config.webAppDevUserId, first_name: "Local Dev", username: "dev" };
  } else {
    return err("unauthorized", 401);
  }

  const roles = {
    team: config.isAllowed(user.id),
    catalog: config.isBadgeAdmin(user.id),
    review: config.badgeOwnerId === user.id,
    plugins: user.id === config.pluginOwner || config.isPublisher(user.id),
    pluginOwner: user.id === config.pluginOwner,
    publisher: config.isPublisher(user.id),
    notes: user.id === config.ownerId,
    models: config.isModelAdmin(user.id),
  };

  if (!db.configured) return err("turso_not_configured", 503);

  try {
    // --- Profile ---
    if (method === "GET" && path === "/me") {
      const lang = await getUserLang(db, user.id, user.language_code);
      return json({
        ok: true,
        user,
        dev: isDev,
        lang,
        roles,
        badgeConfigured: true,
        donateUrl: DONATE_URL,
        icons: config.icons,
      });
    }

    // --- Settings ---
    if (method === "PUT" && path === "/settings/lang") {
      const body = await readJson(req);
      const lang = body?.lang;
      if (lang !== "en" && lang !== "uk" && lang !== "ru") return err("invalid_lang", 400);
      await db("INSERT INTO bot_user_settings(user_id,lang) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET lang=excluded.lang", [user.id, lang]);
      await bumpSync(db, "settings");
      return json({ ok: true, lang });
    }

    if (path === "/settings/models") {
      if (!roles.models) return err("forbidden", 403);
      if (method === "GET") {
        const row = (await db<{ value: string }>("SELECT value FROM bot_settings WHERE key='models_csv'")).rows[0];
        const models = (row?.value ?? "").split(",").map(s => s.replaceAll("`", "").trim()).filter(Boolean);
        return json({ ok: true, models: models.length ? models : DEFAULT_MODELS });
      }
      if (method === "PUT") {
        const body = await readJson(req);
        const raw = Array.isArray(body?.models)
          ? body.models.filter((m): m is string => typeof m === "string")
          : typeof body?.models === "string"
            ? body.models.split(",")
            : [];
        const clean = raw.map(m => m.replaceAll("`", "").trim()).filter(m => m.length > 0 && m.length <= 120).slice(0, 32);
        if (!clean.length) return err("models_empty", 400);
        await db("INSERT INTO bot_settings(key,value) VALUES ('models_csv',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [clean.join(", ")]);
        await bumpSync(db, "settings");
        return json({ ok: true, models: clean });
      }
    }

    // --- My Supporter Badge ---
    if (method === "GET" && path === "/badge/me") {
      await supporter.expireOne(user.id);
      const [state, review, entitlement] = await Promise.all([
        supporter.state(user.id),
        supporter.getReview(user.id),
        supporter.entitlement(user.id),
      ]);
      const [own, base] = await Promise.all([ownIcon(db, user.id), baseEmoji(db)]);
      const icons = own ? [...config.icons, own] : config.icons;
      return json({
        ok: true,
        configured: true,
        state,
        review,
        entitlement,
        icons,
        ownIcon: own ?? null,
        baseEmoji: base ?? null,
        iconImages: await emojiImages(config.token, [...new Set([...icons, ...(base ? [base] : [])])]),
        canUpload: Boolean(config.badgeOwnerId && config.token),
        donateUrl: DONATE_URL,
        canApply: Boolean(config.badgeOwnerId && config.token),
      });
    }

    if (method === "POST" && path === "/badge/publish-basic") {
      const body = await readJson(req);
      const revision = typeof body?.revision === "string" ? body.revision.trim() : "";
      if (!revision) return err("missing_revision", 400);
      if (!(await supporter.publishBasic(user.id, revision))) return err("stale_or_ineligible", 409);
      return json({ ok: true, state: await supporter.state(user.id) });
    }

    if (method === "POST" && path === "/badge/publish") {
      const body = await readJson(req);
      const revision = typeof body?.revision === "string" ? body.revision.trim() : "";
      const title = typeof body?.title === "string" ? body.title : "";
      const description = typeof body?.description === "string" ? body.description : "";
      const icon = typeof body?.icon === "string" && body.icon.trim() ? body.icon.trim() : undefined;
      if (!revision) return err("missing_revision", 400);
      const copy = parseCopy(title, description);
      if (!copy) return err("invalid_badge_copy", 400);
      const own = icon === undefined ? undefined : await ownIcon(db, user.id);
      const allowed = own ? [...config.icons, own] : config.icons;
      if (icon !== undefined && !allowed.includes(icon)) return err("invalid_icon", 400);
      if (!(await createSupporterApi(db, allowed).publish(user.id, revision, copy, icon))) return err("stale_or_ineligible", 409);
      return json({ ok: true, state: await supporter.state(user.id) });
    }

    if (method === "POST" && path === "/badge/icon") {
      if (!config.badgeOwnerId || !config.token) return err("review_unavailable", 503);
      const png = parseIconPng((await readJson(req, 128 * 1024))?.image);
      if (!png) return err("invalid_image", 400);
      const state = await supporter.state(user.id);
      if (!state?.clear || !state.ready || (state.cents != null && state.cents < 100)) return err("stale_or_ineligible", 409);
      const lang = await getUserLang(db, config.badgeOwnerId);
      if (!(await sendIconForReview(config.token, config.badgeOwnerId, user.id, lang, png))) return err("delivery_failed", 502);
      return json({ ok: true });
    }

    if (method === "POST" && path === "/badge/hide") {
      const body = await readJson(req);
      const revision = typeof body?.revision === "string" ? body.revision.trim() : "";
      if (!revision) return err("missing_revision", 400);
      const outcome = await supporter.hide(user.id, revision);
      if (outcome === "stale") return err("stale_revision", 409);
      return json({ ok: true, outcome, state: await supporter.state(user.id) });
    }

    if (method === "POST" && path === "/badge/apply") {
      if (!config.badgeOwnerId || !config.token) return err("review_unavailable", 503);
      const body = await readJson(req);
      if (body?.consent !== true) return err("consent_required", 400);
      const message = typeof body?.message === "string" ? body.message.trim() : "";
      if (!isCleanProofText(message)) return err("invalid_proof_text", 400);
      const lang = await getUserLang(db, user.id, user.language_code);
      const reserved = await supporter.reserve(user.id, lang);
      if (reserved.kind !== "created" || !reserved.review) {
        return json({ ok: false, error: reserved.kind, review: reserved.review }, 409);
      }
      const handleStr = user.username ? ` (@${escHtml(user.username)})` : "";
      const dm = [
        `<b>supporter review · entinygram.exp.dog/bot</b>`,
        `id: <code>${user.id}</code>${handleStr}`,
        `review: <code>${escHtml(reserved.review.id)}</code>`,
        ``,
        escHtml(message),
      ].join("\n");
      const sent = await tgSendMessage(config.token, config.badgeOwnerId, dm, "HTML").catch(() => ({ ok: false, status: 0 }));
      if (sent.ok) {
        await supporter.markDelivery(reserved.review.id, "delivered");
        return json({ ok: true, review: await supporter.getReview(user.id) });
      }
      await supporter.markDelivery(reserved.review.id, sent.status >= 400 && sent.status < 500 ? "failed" : "uncertain");
      return err(sent.status >= 400 && sent.status < 500 ? "delivery_failed" : "delivery_uncertain", 502);
    }

    // --- Pending Supporter Queue (Owner) ---
    if (method === "GET" && path === "/badges/pending") {
      if (!roles.review) return err("forbidden", 403);
      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? "0") || 0);
      const items = (await supporter.pending(30, offset)).map(r => ({ ...r, canDecline: canDeclineReview(r) }));
      return json({ ok: true, items });
    }

    const pendingMatch = /^\/badges\/pending\/([1-9]\d{0,12}-[1-9]\d{0,9})\/(approve|decline)$/.exec(path);
    if (pendingMatch && method === "POST") {
      if (!roles.review) return err("forbidden", 403);
      const reviewId = pendingMatch[1]!;
      const action = pendingMatch[2]!;
      const body = await readJson(req);
      if (action === "approve") {
        const cents =
          typeof body?.cents === "number" && Number.isSafeInteger(body.cents)
            ? body.cents
            : typeof body?.amount === "string"
              ? parseCents(body.amount)
              : 0;
        if (!Number.isSafeInteger(cents) || cents < 1 || cents > 99_999_999) return err("invalid_amount", 400);
        const res = await supporter.decide(reviewId, "approved", cents);
        if (res.kind !== "applied") return err(res.kind, 409);
        if (res.review && config.token) {
          await tgSendMessage(config.token, res.review.userId, NOTIFY_COPY[res.review.locale].approved).catch(() => {});
        }
        return json({ ok: true, review: res.review });
      } else {
        const reason = typeof body?.reason === "string" ? body.reason.trim().slice(0, 200) : "";
        const res = await supporter.decide(reviewId, "declined");
        if (res.kind !== "applied") return err(res.kind, 409);
        if (res.review && config.token) {
          const c = NOTIFY_COPY[res.review.locale];
          await tgSendMessage(config.token, res.review.userId, reason ? `${c.declined}\n${c.reason}: ${reason}` : c.declined).catch(() => {});
        }
        return json({ ok: true, review: res.review });
      }
    }

    if (method === "POST" && path === "/badges/manual-approve") {
      if (!roles.review) return err("forbidden", 403);
      const body = await readJson(req);
      const target = Number(body?.userId);
      if (!validUserId(target)) return err("invalid_user_id", 400);
      if (!(await supporter.manualApprove(target))) return err("conflict_or_held", 409);
      if (config.token) {
        const tLang = await getUserLang(db, target);
        await tgSendMessage(config.token, target, NOTIFY_COPY[tLang].manualApproved).catch(() => {});
      }
      return json({ ok: true, granted: true });
    }

    if (method === "POST" && path === "/badges/manual-revoke") {
      if (!roles.review) return err("forbidden", 403);
      const body = await readJson(req);
      const target = Number(body?.userId);
      if (!validUserId(target)) return err("invalid_user_id", 400);
      await supporter.revoke(target);
      return json({ ok: true });
    }

    // --- Badge Catalog & Holders (Badge Admin) ---
    if (method === "GET" && path === "/badges/catalog") {
      if (!roles.catalog) return err("forbidden", 403);
      const l = await getUserLang(db, user.id);
      const title = `coalesce(nullif(b.title_${l},''),nullif(b.title_en,''),b.slug)`;
      const { rows } = await db<{ slug: string; title: string; enabled: number; emoji_id: string | null; count: number }>(
        `SELECT b.slug,${title} AS title,b.enabled,b.emoji_id,count(h.entity_id) AS count ` +
          `FROM inu_badges b LEFT JOIN inu_badge_holders h ON h.badge_slug=b.slug OR (b.slug='supporter' AND h.badge_slug GLOB 'supporter-*') ` +
          `WHERE b.slug NOT GLOB 'supporter-*' GROUP BY b.slug ORDER BY b.slug`,
      );
      return json({ ok: true, items: rows });
    }

    if (method === "GET" && path === "/badges/holders") {
      if (!roles.catalog) return err("forbidden", 403);
      const l = await getUserLang(db, user.id);
      const title = `coalesce(nullif(b.title_${l},''),nullif(b.title_en,''),b.slug)`;
      const slug = url.searchParams.get("slug")?.trim() || undefined;
      const kind = url.searchParams.get("kind")?.trim() || undefined;
      const rawId = url.searchParams.get("id")?.trim();
      const page = Math.max(0, Number(url.searchParams.get("page") ?? "0") || 0);
      const conds: string[] = [];
      const args: SqlValue[] = [];
      if (rawId) {
        const parsed = Number(rawId);
        if (!Number.isSafeInteger(parsed) || !normalizeEntityId(parsed) || normalizeEntityId(parsed) > 1e12) {
          return err("invalid_entity_id", 400);
        }
        conds.push("h.entity_id=?");
        args.push(normalizeEntityId(parsed));
      }
      if (kind === "user" || kind === "chat") {
        conds.push("h.kind=?");
        args.push(kind);
      }
      if (slug) {
        conds.push(slug === "supporter" ? "(h.badge_slug='supporter' OR h.badge_slug GLOB 'supporter-*')" : "h.badge_slug=?");
        if (slug !== "supporter") args.push(slug);
      }
      const { rows } = await db(
        `SELECT h.entity_id,h.kind,h.badge_slug,h.note,${title} AS title,s.expires_at_ms AS expires ` +
          `FROM inu_badge_holders h JOIN inu_badges b ON b.slug=h.badge_slug ` +
          `LEFT JOIN inu_supporter_terms s ON s.entity_id=h.entity_id AND h.kind='user' AND (h.badge_slug='supporter' OR h.badge_slug='supporter-'||h.entity_id) ` +
          (conds.length ? `WHERE ${conds.join(" AND ")} ` : "") +
          `ORDER BY h.entity_id,h.kind LIMIT 21 OFFSET ?`,
        [...args, page * 20],
      );
      return json({ ok: true, items: rows.slice(0, 20), hasMore: rows.length > 20, page });
    }

    if (path === "/badges/assign") {
      if (!roles.catalog) return err("forbidden", 403);
      const body = await readJson(req);
      const rawId = Number(body?.entityId);
      if (!rawId || !Number.isSafeInteger(rawId)) return err("invalid_entity_id", 400);
      const id = normalizeEntityId(rawId);
      if (!id || id > 1e12) return err("invalid_entity_id", 400);
      const kind = body?.kind === "chat" ? "chat" : body?.kind === "user" ? "user" : rawId < 0 || rawId > 1e12 ? "chat" : "user";
      if (method === "POST") {
        const slug = typeof body?.slug === "string" ? body.slug.trim() : "";
        const note =
          typeof body?.note === "string" && body.note.trim()
            ? body.note.trim().slice(0, 200)
            : `Assigned via WebApp by ${user.username ? "@" + user.username : user.id}`;
        if (!slug || reservedBadge(slug)) return err("protected_or_invalid_badge", 400);
        const r = await db(
          `INSERT INTO inu_badge_holders(entity_id,kind,badge_slug,note,updated_at) SELECT ?1,?2,?3,?4,strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE ${GUARDED_HOLDER} AND EXISTS (SELECT 1 FROM inu_badges WHERE slug=?3 AND enabled=1) ON CONFLICT(entity_id,kind) DO UPDATE SET badge_slug=excluded.badge_slug,note=excluded.note,updated_at=excluded.updated_at`,
          [id, kind, slug, note],
        );
        if (r.changes !== 1) return err("protected_or_unknown_badge", 409);
        return json({ ok: true });
      }
      if (method === "DELETE") {
        const r = await db(`DELETE FROM inu_badge_holders WHERE entity_id=?1 AND ${GUARDED_HOLDER} AND kind=?2`, [id, kind]);
        if (!r.changes) return err("not_found_or_protected", 404);
        return json({ ok: true });
      }
    }

    // --- Tasks (Turso bot_todos) ---
    if (path === "/tasks") {
      if (!roles.team) return err("forbidden", 403);
      if (method === "GET") {
        const rawFilter = url.searchParams.get("filter") ?? "all";
        const page = Math.max(0, Number(url.searchParams.get("page") ?? "0") || 0);
        let where = "user_id=? AND status='pending'";
        const args: SqlValue[] = [user.id];
        if (rawFilter === "done" || rawFilter === "archive") {
          where = "user_id=? AND status=?";
          args.push(rawFilter);
        } else if (rawFilter === "bug" || rawFilter === "idea" || rawFilter === "todo") {
          where = "user_id=? AND status='pending' AND category=?";
          args.push(rawFilter);
        }
        const [{ rows: all }, counts] = await Promise.all([
          db(`SELECT id,text,category,status,source_url,source_label,quote,created_at FROM bot_todos WHERE ${where} ORDER BY id DESC LIMIT 300`, args),
          taskCounts(db, user.id),
        ]);
        const pageSize = 10;
        const pages = Math.max(1, Math.ceil(all.length / pageSize));
        const safePage = Math.max(0, Math.min(page, pages - 1));
        return json({
          ok: true,
          items: all.slice(safePage * pageSize, safePage * pageSize + pageSize),
          total: all.length,
          page: safePage,
          pages,
          counts,
        });
      }
      if (method === "POST") {
        const body = await readJson(req);
        const text = typeof body?.text === "string" ? body.text.trim() : "";
        const category: TaskType = body?.category === "bug" || body?.category === "idea" || body?.category === "todo" ? body.category : "todo";
        if (!text || text.length > 500) return err("invalid_task_text", 400);
        const sourceUrl = typeof body?.sourceUrl === "string" && /^https?:\/\/\S+$/i.test(body.sourceUrl.trim()) ? body.sourceUrl.trim().slice(0, 512) : null;
        const sourceLabel = typeof body?.sourceLabel === "string" && body.sourceLabel.trim() ? body.sourceLabel.trim().slice(0, 120) : null;
        const quote = typeof body?.quote === "string" && body.quote.trim() ? body.quote.trim().slice(0, 400) : null;
        const inserted = await db(
          "INSERT INTO bot_todos(user_id,text,category,status,source_url,source_label,quote) VALUES (?,?,?,'pending',?,?,?) RETURNING id,text,category,status,source_url,source_label,quote,created_at",
          [user.id, text, category, sourceUrl, sourceLabel, quote],
        );
        await bumpSync(db, "todos");
        return json({ ok: true, item: inserted.rows[0] ?? null, counts: await taskCounts(db, user.id) }, 201);
      }
    }

    const taskMatch = /^\/tasks\/(\d+)$/.exec(path);
    if (taskMatch) {
      if (!roles.team) return err("forbidden", 403);
      const id = Number(taskMatch[1]);
      if (method === "PATCH") {
        const body = await readJson(req);
        const sets: string[] = [];
        const args: SqlValue[] = [];
        if (body?.status !== undefined) {
          if (body.status !== "pending" && body.status !== "done" && body.status !== "archive") return err("invalid_status", 400);
          sets.push("status=?");
          args.push(body.status as TaskStatus);
        }
        if (body?.category !== undefined) {
          if (body.category !== "todo" && body.category !== "idea" && body.category !== "bug") return err("invalid_category", 400);
          sets.push("category=?");
          args.push(body.category as TaskType);
        }
        if (!sets.length) return err("nothing_to_update", 400);
        const updated = await db(
          `UPDATE bot_todos SET ${sets.join(",")} WHERE user_id=? AND id=? RETURNING id,text,category,status,source_url,source_label,quote,created_at`,
          [...args, user.id, id],
        );
        if (!updated.rows.length) return err("not_found", 404);
        await bumpSync(db, "todos");
        return json({ ok: true, item: updated.rows[0], counts: await taskCounts(db, user.id) });
      }
      if (method === "DELETE") {
        const res = await db("DELETE FROM bot_todos WHERE user_id=? AND id=?", [user.id, id]);
        if (!res.changes) return err("not_found", 404);
        await bumpSync(db, "todos");
        return json({ ok: true, counts: await taskCounts(db, user.id) });
      }
    }

    // --- Notes (Turso bot_notes) ---
    if (method === "GET" && path === "/notes") {
      if (!roles.notes) return err("forbidden", 403);
      const [nRes, pRes] = await Promise.all([
        db<{ name: string }>("SELECT name FROM bot_notes WHERE owner_id=? ORDER BY name", [config.ownerId]),
        db<{ name: string; action: string }>("SELECT name,action FROM bot_pending_notes WHERE owner_id=?", [config.ownerId]),
      ]);
      return json({ ok: true, items: nRes.rows.map(r => r.name), pending: pRes.rows[0] ?? null });
    }

    if (method === "POST" && path === "/notes/prepare") {
      if (!roles.notes) return err("forbidden", 403);
      const body = await readJson(req);
      const name = typeof body?.name === "string" ? body.name.trim().normalize("NFC").toLowerCase() : "";
      const action = body?.action === "edit" ? "edit" : "create";
      if (!NOTE_NAME_RE.test(name)) return err("invalid_note_name", 400);
      const exists = Boolean((await db("SELECT 1 FROM bot_notes WHERE owner_id=? AND name=?", [config.ownerId, name])).rows.length);
      if (action === "create" && exists) return err("note_exists", 409);
      if (action === "edit" && !exists) return err("not_found", 404);
      await db("INSERT INTO bot_pending_notes(owner_id,name,action) VALUES (?,?,?) ON CONFLICT(owner_id) DO UPDATE SET name=excluded.name,action=excluded.action", [config.ownerId, name, action]);
      await bumpSync(db, "notes");
      return json({ ok: true, pending: { name, action } });
    }

    if (method === "POST" && path === "/notes/text") {
      if (!roles.notes) return err("forbidden", 403);
      if (!config.token) return err("bot_token_missing", 503);
      const body = await readJson(req);
      const name = typeof body?.name === "string" ? body.name.trim().normalize("NFC").toLowerCase() : "";
      const text = typeof body?.text === "string" ? body.text.trim() : "";
      if (!NOTE_NAME_RE.test(name)) return err("invalid_note_name", 400);
      if (!text || text.length > 4000) return err("invalid_note_text", 400);
      const sent = await tgSendMessage(config.token, config.ownerId, text);
      if (!sent.ok || !sent.messageId) return err("telegram_send_failed", 502);
      await db.transaction([
        {
          sql: "INSERT INTO bot_notes(owner_id,name,chat_id,message_id) VALUES (?,?,?,?) ON CONFLICT(owner_id,name) DO UPDATE SET chat_id=excluded.chat_id,message_id=excluded.message_id",
          args: [config.ownerId, name, config.ownerId, sent.messageId],
        },
        { sql: "DELETE FROM bot_pending_notes WHERE owner_id=?", args: [config.ownerId] },
      ]);
      await bumpSync(db, "notes");
      const items = (await db<{ name: string }>("SELECT name FROM bot_notes WHERE owner_id=? ORDER BY name", [config.ownerId])).rows.map(r => r.name);
      return json({ ok: true, name, items }, 201);
    }

    if (method === "DELETE" && path === "/notes/pending") {
      if (!roles.notes) return err("forbidden", 403);
      await db("DELETE FROM bot_pending_notes WHERE owner_id=?", [config.ownerId]);
      await bumpSync(db, "notes");
      return json({ ok: true });
    }

    const noteDel = /^\/notes\/([^/]+)$/.exec(path);
    if (noteDel && method === "DELETE") {
      if (!roles.notes) return err("forbidden", 403);
      const name = decodeURIComponent(noteDel[1]!).normalize("NFC").toLowerCase();
      if (!NOTE_NAME_RE.test(name)) return err("invalid_note_name", 400);
      const r = await db("DELETE FROM bot_notes WHERE owner_id=? AND name=?", [config.ownerId, name]);
      if (!r.changes) return err("not_found", 404);
      await db("DELETE FROM bot_pending_notes WHERE owner_id=? AND name=?", [config.ownerId, name]);
      await bumpSync(db, "notes");
      const items = (await db<{ name: string }>("SELECT name FROM bot_notes WHERE owner_id=? ORDER BY name", [config.ownerId])).rows.map(r => r.name);
      return json({ ok: true, items });
    }

    // --- Plugins (public submission + published catalog + owner drafts) ---
    if (method === "GET" && path === "/plugins") {
      const [pRes, myRes, dRes] = await Promise.all([
        db("SELECT plugin_id,version,name,post_link,published_at FROM bot_plugin_posts ORDER BY id DESC LIMIT 30"),
        db<{
          id: number; plugin_id: string; name: string; version: string; author: string; description: string;
          grants: string | null; tags: string | null; size: number; sha256: string; status: string;
          draft_id: number | null; created_at: string;
        }>(
          "SELECT id,plugin_id,name,version,author,description,grants,tags,size,sha256,status,draft_id,created_at FROM bot_plugin_submissions WHERE submitter_id=? ORDER BY id DESC LIMIT 20",
          [user.id],
        ).catch(() => ({ rows: [], changes: 0 })),
        roles.plugins
          ? db<{
              id: number; plugin_id: string; name: string; version: string; author: string; description: string;
              notes: string | null; description_uk: string | null; notes_uk: string | null; link: string | null;
              requires: string | null; grants: string | null; plugin_api: string | null; attach_file: number | null;
              size: number; sha256: string; ai_risk: string | null; ai_review: string | null;
              status: string | null; submitter_id: number | null; submitter_name: string | null; file_name: string | null; tags: string | null;
            }>("SELECT id,plugin_id,name,version,author,description,notes,description_uk,notes_uk,link,requires,grants,plugin_api,attach_file,size,sha256,ai_risk,ai_review,status,submitter_id,submitter_name,file_name,tags FROM bot_plugin_drafts ORDER BY id DESC LIMIT 40")
          : Promise.resolve({ rows: [], changes: 0 }),
      ]);
      return json({
        ok: true,
        maxBytes: MAX_PLUGIN_BYTES,
        tags: [...PLUGIN_TAGS],
        drafts: dRes.rows.map(d => ({
          ...d,
          grants: listValue(d.grants),
          requires: listValue(d.requires),
          tags: listValue(d.tags),
          attach_file: d.attach_file == null ? 1 : Number(d.attach_file),
        })),
        posts: pRes.rows,
        mySubmissions: myRes.rows.map(s => ({ ...s, grants: listValue(s.grants), tags: listValue(s.tags) })),
      });
    }

    if (method === "POST" && path === "/plugins/submit") {
      const body = await readJson(req, MAX_PLUGIN_BYTES + 512 * 1024);
      if (!body) return err("payload_too_large_or_invalid", 413);
      const rawFileName = typeof body.fileName === "string" ? body.fileName.trim() : "";
      const fileName = rawFileName.replace(/^.*[\\/]/, "").replace(/[^\p{L}\p{N}._\-() ]/gu, "").slice(0, 120);
      if (!fileName || !fileName.toLowerCase().endsWith(".inu.js")) return err("only_inu_js", 400);

      const content = typeof body.content === "string" ? body.content : "";
      if (!content.trim() || content.includes("\0")) return err("invalid_plugin_file", 400);
      const size = Buffer.byteLength(content, "utf8");
      if (size > MAX_PLUGIN_BYTES) return err("file_too_large", 413);

      const data = parsePluginManifest(content);
      if (!data) return err("no_manifest", 400);
      const first = (key: string) => (data.get(key)?.[0] ?? "").trim();
      const pluginId = first("id");
      const version = first("version");
      const name = (first("name") || pluginId).slice(0, 120);
      const own = roles.plugins;

      if (!own) {
        if (!PLUGIN_ID_RE.test(pluginId)) return err("invalid_plugin_id", 400);
        if (pluginId.startsWith(RESERVED_PLUGIN_PREFIX)) return err("reserved_plugin_id", 400);
        if (!version || version.length > 48) return err("missing_version", 400);

        const [ownerRes, verRes, rateRes] = await Promise.all([
          db<{ owner_id: number }>("SELECT owner_id FROM bot_plugin_owners WHERE plugin_id=?", [pluginId]),
          db<{ version: string }>("SELECT DISTINCT version FROM bot_plugin_posts WHERE plugin_id=?", [pluginId]),
          db<{ n: number }>(
            "SELECT COUNT(*) AS n FROM bot_plugin_submissions WHERE submitter_id=? AND is_owner=0 AND created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')",
            [user.id],
          ),
        ]);
        const latest = verRes.rows.map(r => r.version).sort(compareVersion).at(-1);
        const assigned = ownerRes.rows[0]?.owner_id ?? (latest ? config.pluginOwner : undefined);
        if (assigned !== undefined && assigned !== user.id) return err("plugin_id_taken", 409);
        if (latest && compareVersion(version, latest) <= 0) return err("version_not_newer", 409);
        if (Number(rateRes.rows[0]?.n ?? 0) >= 5) return err("rate_limited", 429);
      }

      const rawNotes = typeof body.notes === "string" ? body.notes.trim().slice(0, 2000) : "";
      const rawLink = typeof body.link === "string" ? body.link.trim() : "";
      const link = rawLink && /^https?:\/\/\S+$/i.test(rawLink) ? rawLink.slice(0, 300) : "";
      const bodyTags = Array.isArray(body.tags) ? body.tags.filter((x): x is string => typeof x === "string") : [];
      const manifestTags = first("entiny-tags").split(/\s+/).filter(Boolean);
      const tags = cleanPluginTags(bodyTags.length ? bodyTags : manifestTags);
      const grants = (data.get("grant") ?? []).map(g => g.trim()).filter(Boolean).slice(0, 32);
      const requires = (data.get("requires") ?? []).map(r => r.trim()).filter(Boolean).slice(0, 16);
      const who = (user.username || [user.first_name, user.last_name].filter(Boolean).join(" ") || String(user.id)).slice(0, 80);
      const author = (own ? first("author") || "entinyGram" : who).slice(0, 80);
      const description = first("description").slice(0, 1000);
      const descriptionUk = first("description:uk").slice(0, 1000);
      const pluginApi = first("plugin-api").slice(0, 32);
      const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
      const lang = await getUserLang(db, user.id, user.language_code);

      const inserted = await db<{
        id: number; plugin_id: string; name: string; version: string; status: string; sha256: string; size: number; created_at: string;
      }>(
        "INSERT INTO bot_plugin_submissions(submitter_id,submitter_name,submitter_lang,is_owner,plugin_id,name,version,author,description,description_uk,notes,link,requires,grants,plugin_api,tags,file_name,sha256,size,content_text,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued') RETURNING id,plugin_id,name,version,status,sha256,size,created_at",
        [
          user.id,
          who,
          lang,
          own ? 1 : 0,
          pluginId,
          name,
          version,
          author,
          description,
          descriptionUk,
          rawNotes,
          link,
          JSON.stringify(requires),
          JSON.stringify(grants),
          pluginApi,
          JSON.stringify(tags),
          fileName,
          sha256,
          size,
          content,
        ],
      );
      return json({
        ok: true,
        submission: { ...(inserted.rows[0] ?? {}), grants, tags },
      }, 201);
    }

    const actionPoll = /^\/plugins\/actions\/(\d+)$/.exec(path);
    if (actionPoll && method === "GET") {
      if (!roles.plugins) return err("forbidden", 403);
      const row = (
        await db<{ id: number; draft_id: number; action: string; status: string; result: string; updated_at: string }>(
          "SELECT id,draft_id,action,status,result,updated_at FROM bot_plugin_actions WHERE id=?",
          [Number(actionPoll[1])],
        )
      ).rows[0];
      if (!row) return err("not_found", 404);
      return json({ ok: true, action: row });
    }

    const pluginAction = /^\/plugins\/(\d+)\/action$/.exec(path);
    if (pluginAction && method === "POST") {
      if (!roles.plugins) return err("forbidden", 403);
      const draftId = Number(pluginAction[1]);
      const body = await readJson(req);
      const action = typeof body?.action === "string" ? body.action.trim() : "";
      const allowed = new Set(["publish", "test", "aicheck", "llm", "changes", "reject"]);
      if (!allowed.has(action)) return err("invalid_action", 400);
      const exists = (await db<{ id: number; status: string | null }>("SELECT id,status FROM bot_plugin_drafts WHERE id=?", [draftId])).rows[0];
      if (!exists) return err("not_found", 404);
      if (action === "publish" && exists.status === "published") return err("already_published", 409);

      const payload: Record<string, unknown> = {};
      if (action === "changes" || action === "reject") {
        const reason = typeof body?.reason === "string" ? body.reason.trim().slice(0, 500) : "";
        if (!reason) return err("reason_required", 400);
        payload.reason = reason;
      }
      const pendingSame = (
        await db<{ id: number }>(
          "SELECT id FROM bot_plugin_actions WHERE draft_id=? AND action=? AND status IN ('queued','running') LIMIT 1",
          [draftId, action],
        )
      ).rows[0];
      if (pendingSame) return err("action_already_running", 409);

      const ins = await db<{ id: number }>(
        "INSERT INTO bot_plugin_actions(draft_id,actor_id,action,payload,status) VALUES (?,?,?,?,'queued') RETURNING id",
        [draftId, user.id, action, JSON.stringify(payload)],
      );
      return json({ ok: true, actionId: ins.rows[0]?.id ?? null, status: "queued" }, 202);
    }

    const pluginItem = /^\/plugins\/(\d+)$/.exec(path);
    if (pluginItem) {
      const draftId = Number(pluginItem[1]);
      if (method === "PATCH") {
        if (!roles.plugins) return err("forbidden", 403);
        const body = await readJson(req);
        if (!body) return err("invalid_body", 400);
        const exists = (await db<{ id: number }>("SELECT id FROM bot_plugin_drafts WHERE id=?", [draftId])).rows[0];
        if (!exists) return err("not_found", 404);

        const sets: string[] = [];
        const args: SqlValue[] = [];
        const patch: Record<string, unknown> = {};
        const textFields: [string, number][] = [
          ["name", 120],
          ["version", 48],
          ["author", 80],
          ["description", 1200],
          ["description_uk", 1200],
          ["notes", 2000],
          ["notes_uk", 2000],
        ];
        for (const [key, maxLen] of textFields) {
          if (typeof body[key] === "string") {
            const val = body[key].trim().slice(0, maxLen);
            sets.push(`${key}=?`);
            args.push(val);
            patch[key] = val;
          }
        }
        if (typeof body.link === "string") {
          const rawLink = body.link.trim();
          if (rawLink && !/^https?:\/\/\S+$/i.test(rawLink)) return err("invalid_link", 400);
          const val = rawLink.slice(0, 300);
          sets.push("link=?");
          args.push(val);
          patch.link = val;
        }
        if (Array.isArray(body.tags)) {
          const clean = cleanPluginTags(body.tags.filter((x): x is string => typeof x === "string"));
          const serialized = JSON.stringify(clean);
          sets.push("tags=?");
          args.push(serialized);
          patch.tags = serialized;
        }
        if (body.attach_file !== undefined) {
          const val = body.attach_file ? 1 : 0;
          sets.push("attach_file=?");
          args.push(val);
          patch.attach_file = val;
        }
        if (!sets.length) return err("nothing_to_update", 400);
        sets.push("updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')");

        await db.transaction([
          { sql: `UPDATE bot_plugin_drafts SET ${sets.join(",")} WHERE id=?`, args: [...args, draftId] },
          {
            sql: "INSERT INTO bot_plugin_actions(draft_id,actor_id,action,payload,status) VALUES (?,?,'edit',?,'queued')",
            args: [draftId, user.id, JSON.stringify(patch)],
          },
        ]);
        const updated = (
          await db<{
            id: number; plugin_id: string; name: string; version: string; author: string; description: string;
            notes: string | null; description_uk: string | null; notes_uk: string | null; link: string | null;
            requires: string | null; grants: string | null; plugin_api: string | null; attach_file: number | null;
            size: number; sha256: string; ai_risk: string | null; ai_review: string | null;
            status: string | null; submitter_id: number | null; submitter_name: string | null; file_name: string | null; tags: string | null;
          }>("SELECT id,plugin_id,name,version,author,description,notes,description_uk,notes_uk,link,requires,grants,plugin_api,attach_file,size,sha256,ai_risk,ai_review,status,submitter_id,submitter_name,file_name,tags FROM bot_plugin_drafts WHERE id=?", [draftId])
        ).rows[0];
        return json({
          ok: true,
          draft: updated
            ? {
                ...updated,
                grants: listValue(updated.grants),
                requires: listValue(updated.requires),
                tags: listValue(updated.tags),
                attach_file: updated.attach_file == null ? 1 : Number(updated.attach_file),
              }
            : null,
        });
      }
      if (method === "DELETE") {
        if (!roles.pluginOwner) return err("forbidden", 403);
        const r = await db("DELETE FROM bot_plugin_drafts WHERE id=?", [draftId]);
        if (!r.changes) return err("not_found", 404);
        await db(
          "INSERT INTO bot_plugin_actions(draft_id,actor_id,action,payload,status) VALUES (?,?,'delete','{}','queued')",
          [draftId, user.id],
        );
        return json({ ok: true });
      }
    }

    return err("not_found", 404);
  } catch {
    return err("internal_error", 500);
  }
}
