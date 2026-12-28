import { randomUUID } from "node:crypto";
import type { SqlStmt, SqlValue, TursoDb } from "./turso";
import { validUserId } from "./auth";

export type Copy = { title: string; description: string };
export type Review = {
  id: string;
  userId: number;
  locale: "en" | "uk" | "ru";
  status: "pending" | "approved" | "declined";
  delivery: "reserved" | "delivered" | "failed" | "uncertain";
  createdAt: number;
  decidedAt: number | null;
  retryAt: number | null;
  expiresAt: number | null;
  active: boolean;
};

export const reservedBadge = (s: string) => s === "supporter" || s.startsWith("supporter-") || s === "entiny-maintainer";
export const reviewReservationTimeoutMs = 15 * 60_000;

export function canDeclineReview(review: Review, at = Date.now()) {
  return (
    review.status === "pending" &&
    (review.delivery === "delivered" ||
      review.delivery === "uncertain" ||
      (review.delivery === "reserved" && at - review.createdAt >= reviewReservationTimeoutMs))
  );
}

export function parseCents(input: string) {
  const parts = /^(\d{1,6})(?:[.,](\d{1,2}))?$/.exec(input.trim());
  return parts ? Number(parts[1]) * 100 + Number((parts[2] ?? "").padEnd(2, "0")) : 0;
}

const locales = ["en", "uk", "ru", "tr", "ja", "zh", "ar", "fa"];
const fields = [...locales.map(l => "title_" + l), ...locales.map(l => "description_" + l)];
const personal = "('supporter-' || CAST(?1 AS TEXT))";
const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const ourRole = "kind='user' AND badge_slug IN ('supporter'," + personal + ")";
const existing = "EXISTS (SELECT 1 FROM inu_badge_holders WHERE entity_id=?1 AND " + ourRole + ")";
const hasPublic = "EXISTS (SELECT 1 FROM inu_badge_holders WHERE entity_id=?1 AND kind='user' AND badge_slug=" + personal + ")";
const owned = "(" + hasPublic + " OR EXISTS (SELECT 1 FROM inu_supporter_approvals WHERE entity_id=?1 AND owns_personal=1))";
const clear =
  "NOT EXISTS (SELECT 1 FROM inu_badge_holders WHERE (entity_id=?1 AND NOT (" +
  ourRole +
  ")) OR (badge_slug=" +
  personal +
  " AND (entity_id<>?1 OR kind<>'user'))) AND NOT EXISTS (SELECT 1 FROM inu_badges WHERE slug=" +
  personal +
  " AND (enabled<>1 OR NOT " +
  owned +
  "))";
const catalog =
  "b.slug='supporter' AND b.enabled=1 AND typeof(b.emoji_id)='text' AND length(b.emoji_id) BETWEEN 1 AND 19 " +
  "AND b.emoji_id NOT GLOB '*[^0-9]*' AND substr(b.emoji_id,1,1)<>'0' AND (length(b.emoji_id)<19 OR b.emoji_id<='9223372036854775807')";
const ready = "EXISTS (SELECT 1 FROM inu_badges b WHERE " + catalog + ")";
const approval = "EXISTS (SELECT 1 FROM inu_supporter_approvals WHERE entity_id=?1 AND revision=?2)";
const removeOwned =
  "DELETE FROM inu_badges WHERE slug=" +
  personal +
  " AND " +
  owned +
  " AND NOT EXISTS (SELECT 1 FROM inu_badge_holders WHERE badge_slug=" +
  personal +
  " AND (entity_id<>?1 OR kind<>'user'))";
const publishCopy =
  "INSERT INTO inu_badges (slug," +
  fields.join(",") +
  ",icon,emoji_id,enabled,updated_at) SELECT " +
  personal +
  "," +
  [
    ...locales.map(l => "COALESCE(NULLIF(b.title_" + l + ",''),NULLIF(b.title_en,''),'Supporter') || ': ' || ?3"),
    ...locales.map(() => "?4"),
  ].join(",") +
  ",b.icon,COALESCE(?5,b.emoji_id),1," +
  stamp +
  " FROM inu_badges b WHERE " +
  catalog +
  " AND " +
  clear +
  " AND " +
  approval +
  " ON CONFLICT(slug) DO UPDATE SET " +
  [...fields, "icon", "emoji_id", "enabled", "updated_at"].map(f => f + "=excluded." + f).join(",");
const putHolder =
  "INSERT INTO inu_badge_holders (entity_id,kind,badge_slug,updated_at) SELECT ?1,'user'," +
  personal +
  "," +
  stamp +
  " WHERE changes()=1 AND " +
  clear +
  " AND " +
  approval +
  " ON CONFLICT(entity_id,kind) DO UPDATE SET badge_slug=excluded.badge_slug,updated_at=excluded.updated_at WHERE " +
  ourRole;
const total = "(SELECT SUM(cents) FROM inu_supporter_contributions WHERE entity_id=?1)";
const active =
  "NOT EXISTS (SELECT 1 FROM inu_supporter_terms WHERE entity_id=?1 AND expires_at_ms<=CAST(strftime('%s','now') AS INTEGER)*1000)";
const newRevision = "UPDATE inu_supporter_approvals SET revision=?3 WHERE entity_id=?1 AND revision=?2";

const day = 24 * 60 * 60_000;
const maxAttempt = 2_147_483_647;
const due = "EXISTS (SELECT 1 FROM inu_supporter_terms WHERE entity_id=?1 AND expires_at_ms<=?2)";
const privateGrant = "EXISTS (SELECT 1 FROM inu_supporter_approvals WHERE entity_id=?1)";
const eligible = "(" + privateGrant + " OR (" + existing + " AND " + clear + "))";
const authorized = eligible + " AND NOT " + due;
const visibleTerm = "(SELECT expires_at_ms FROM inu_supporter_terms WHERE entity_id=?1)";
const lookup = "SELECT " + authorized + " AS active, " + visibleTerm + " AS expires_at_ms";
const columns =
  "SELECT r.*,t.expires_at_ms,(" +
  eligible.replaceAll("?1", "r.entity_id") +
  " AND (t.expires_at_ms IS NULL OR t.expires_at_ms>?1)) AS active FROM inu_supporter_reviews r LEFT JOIN inu_supporter_terms t USING(entity_id)";

function permittedText(s: string, max: number) {
  if (/(?:[a-z][a-z0-9+.-]*:\/\/|www\.|[\p{L}\p{N}_-]+[.\u3002\uff0e][\p{L}]{2,}|@\S+|(?:\d[ -]?){13,19}|\b[a-f\d]{40,}\b)/iu.test(s)) {
    return false;
  }
  return s.length > 0 && [...s].length <= max && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>|]/u.test(s);
}

export function parseCopy(title: string, description: string): Copy | undefined {
  const t = title.trim();
  const d = description.trim();
  if (!permittedText(t, 32) || !permittedText(d, 160)) return;
  return { title: t, description: d };
}

function termAfter(ms: number) {
  const d = new Date(ms);
  const month = d.getUTCMonth();
  d.setUTCFullYear(d.getUTCFullYear() + 50);
  if (d.getUTCMonth() !== month) d.setUTCDate(0);
  return d.getTime();
}

function parseReviewId(id: string): [number, number] | undefined {
  const m = /^([1-9]\d{0,12})-([1-9]\d{0,9})$/.exec(id);
  if (m && validUserId(Number(m[1])) && Number(m[2]) <= maxAttempt) return [Number(m[1]), Number(m[2])];
}

function mapped(r?: Record<string, unknown>): Review | null {
  if (!r) return null;
  return {
    id: `${r.entity_id}-${r.attempt}`,
    userId: Number(r.entity_id),
    locale: (r.locale === "uk" || r.locale === "ru" ? r.locale : "en") as Review["locale"],
    status: r.status as Review["status"],
    delivery: r.delivery as Review["delivery"],
    createdAt: Number(r.created_at_ms),
    decidedAt: r.decided_at_ms == null ? null : Number(r.decided_at_ms),
    retryAt: r.retry_at_ms == null ? null : Number(r.retry_at_ms),
    expiresAt: r.expires_at_ms == null ? null : Number(r.expires_at_ms),
    active: Boolean(r.active),
  };
}

function expiration(id: number, now: number): SqlStmt[] {
  const args: SqlValue[] = [id, now];
  const ownEx =
    "(EXISTS (SELECT 1 FROM inu_supporter_approvals WHERE entity_id=?1 AND owns_personal=1) OR " +
    "EXISTS (SELECT 1 FROM inu_badge_holders WHERE entity_id=?1 AND kind='user' AND badge_slug=" +
    personal +
    "))";
  const exclusive =
    "NOT EXISTS (SELECT 1 FROM inu_badge_holders WHERE badge_slug=" + personal + " AND (entity_id<>?1 OR kind<>'user'))";
  return [
    { sql: "DELETE FROM inu_badges WHERE slug=" + personal + " AND " + ownEx + " AND " + exclusive + " AND " + due, args },
    { sql: "DELETE FROM inu_badge_holders WHERE entity_id=?1 AND " + ourRole + " AND " + due, args },
    {
      sql:
        "UPDATE inu_supporter_approvals SET revision=NULL WHERE entity_id=?1 AND " +
        due +
        " AND (" +
        existing +
        " OR (" +
        ownEx +
        " AND " +
        exclusive +
        " AND EXISTS (SELECT 1 FROM inu_badges WHERE slug=" +
        personal +
        ")))",
      args,
    },
    { sql: "DELETE FROM inu_supporter_approvals WHERE entity_id=?1 AND " + due + " RETURNING entity_id", args },
  ];
}

export function createSupporterApi(db: TursoDb, icons: readonly string[]) {
  const readReview = (id: number, ms: number): SqlStmt => ({ sql: columns + " WHERE r.entity_id=?2", args: [ms, id] });

  async function expireOne(id: number, asOf = Date.now()) {
    const r = await db.transaction(expiration(id, asOf));
    return r.at(-1)!.rows.length === 1;
  }

  async function grant(id: number, at: number, attempt?: number, cents?: number) {
    const revision = randomUUID();
    const until = termAfter(at);
    const reviewed = attempt !== undefined;
    const awaiting = "SELECT 1 FROM inu_supporter_reviews WHERE entity_id=?1 AND status='pending' AND delivery='delivered' AND attempt=?3";
    const req = reviewed ? " AND EXISTS (" + awaiting + ")" : "";
    const insertArgs: SqlValue[] = reviewed ? [id, revision, attempt] : [id, revision];
    const mark = reviewed ? " AND attempt=?4 AND delivery='delivered'" : "";
    const markArgs: SqlValue[] = reviewed ? [id, at, at + day, attempt] : [id, at, at + day];
    const approved = reviewed
      ? " AND EXISTS (SELECT 1 FROM inu_supporter_reviews WHERE entity_id=?1 AND status='approved' AND attempt=?4)"
      : "";
    const assertArgs: SqlValue[] = reviewed ? [id, revision, until, attempt] : [id, revision, until];
    const expiry = expiration(id, at);
    const r = await db.transaction([
      ...expiry,
      {
        sql: "INSERT INTO inu_supporter_approvals(entity_id,revision) SELECT ?1,?2 WHERE " + clear + req + " ON CONFLICT(entity_id) DO NOTHING",
        args: insertArgs,
      },
      {
        sql: "INSERT INTO inu_supporter_terms(entity_id,expires_at_ms) SELECT ?1,?3 WHERE EXISTS (SELECT 1 FROM inu_supporter_approvals WHERE entity_id=?1 AND revision=?2) AND NOT " + existing,
        args: [id, revision, until],
      },
      {
        sql:
          "UPDATE inu_supporter_reviews SET status='approved',decided_at_ms=?2,retry_at_ms=?3 WHERE entity_id=?1 AND status='pending'" +
          mark +
          " AND " +
          privateGrant +
          " AND NOT " +
          due +
          " AND " +
          clear +
          " RETURNING entity_id",
        args: markArgs,
      },
      ...(reviewed
        ? [
            {
              sql: "INSERT INTO inu_supporter_contributions(entity_id,attempt,cents,confirmed_at_ms) SELECT ?1,?2,?3,?4 WHERE changes()=1",
              args: [id, attempt, cents!, at] as SqlValue[],
            },
            {
              sql: "UPDATE inu_supporter_terms SET expires_at_ms=?2 WHERE entity_id=?1 AND changes()=1 AND (SELECT SUM(cents) FROM inu_supporter_contributions WHERE entity_id=?1) BETWEEN 100 AND 99+?3",
              args: [id, until, cents!] as SqlValue[],
            },
          ]
        : []),
      {
        sql:
          "UPDATE inu_supporter_approvals SET revision=CASE WHEN (" +
          existing +
          " OR EXISTS (SELECT 1 FROM inu_supporter_terms WHERE entity_id=?1 AND expires_at_ms=?3))" +
          approved +
          " THEN revision ELSE NULL END WHERE entity_id=?1 AND revision=?2",
        args: assertArgs,
      },
      { sql: "SELECT " + privateGrant + " AND NOT " + due + " AND " + clear + " AS granted", args: [id, at] },
      readReview(id, at),
    ]);
    return {
      applied: !!r[expiry.length + 2]!.rows.length,
      granted: Boolean(r.at(-2)!.rows[0]?.granted),
      review: mapped(r.at(-1)!.rows[0]),
    };
  }

  return {
    expireOne,
    async state(id: number) {
      const result = await db.transaction([
        {
          sql:
            "INSERT INTO inu_supporter_approvals(entity_id,revision,owns_personal) SELECT ?1,?2," +
            hasPublic +
            " WHERE " +
            existing +
            " AND " +
            clear +
            " AND " +
            ready +
            " ON CONFLICT(entity_id) DO NOTHING",
          args: [id, randomUUID()],
        },
        {
          sql:
            "SELECT a.revision," +
            total +
            " AS cents,(SELECT expires_at_ms FROM inu_supporter_terms WHERE entity_id=?1) AS expires," +
            existing +
            " AS visible, " +
            ready +
            " AS ready, " +
            clear +
            " AS clear, " +
            "(SELECT emoji_id FROM inu_badges WHERE slug=" +
            personal +
            " AND " +
            hasPublic +
            ") AS emoji, (SELECT title_en FROM inu_badges WHERE slug=" +
            personal +
            " AND " +
            hasPublic +
            ") AS title, (SELECT description_en FROM inu_badges WHERE slug=" +
            personal +
            " AND " +
            hasPublic +
            ") AS description FROM inu_supporter_approvals a WHERE a.entity_id=?1",
          args: [id],
        },
      ]);
      const r = result[1]!.rows[0];
      if (!r) return null;
      return {
        emoji: typeof r.emoji === "string" ? r.emoji : undefined,
        cents: r.cents == null ? null : Number(r.cents),
        expires: r.expires == null ? null : Number(r.expires),
        revision: String(r.revision),
        clear: Boolean(r.clear),
        ready: Boolean(r.ready),
        visible: Boolean(r.visible),
        title: r.clear && r.visible && typeof r.title === "string" ? r.title : "",
        description: r.clear && r.visible && typeof r.description === "string" ? r.description : "",
      };
    },
    async publishBasic(id: number, revision: string) {
      const token = randomUUID();
      const r = await db.transaction([
        { sql: newRevision + " AND " + total + " BETWEEN 1 AND 99 AND " + active + " AND " + ready + " AND " + clear, args: [id, revision, token] },
        {
          sql:
            "INSERT INTO inu_badge_holders(entity_id,kind,badge_slug,updated_at) SELECT ?1,'user','supporter'," +
            stamp +
            " WHERE " +
            approval +
            " ON CONFLICT(entity_id,kind) DO UPDATE SET updated_at=excluded.updated_at WHERE badge_slug='supporter'",
          args: [id, token],
        },
        {
          sql: "UPDATE inu_supporter_approvals SET revision=CASE WHEN changes()=1 THEN ?3 ELSE NULL END WHERE entity_id=?1 AND revision=?2",
          args: [id, token, randomUUID()],
        },
      ]);
      return r[2]!.changes === 1;
    },
    async publish(id: number, revision: string, copy: Copy, icon?: string) {
      if (icon !== undefined && !icons.includes(icon)) return false;
      const reserved = randomUUID();
      const r = await db.transaction([
        {
          sql:
            "UPDATE inu_supporter_approvals SET revision=?3,owns_personal=1 WHERE entity_id=?1 AND revision=?2 AND COALESCE(" +
            total +
            ",100)>=100 AND " +
            active +
            " AND " +
            clear +
            " AND " +
            ready,
          args: [id, revision, reserved],
        },
        { sql: publishCopy, args: [id, reserved, copy.title, copy.description, icon ?? null] },
        { sql: putHolder, args: [id, reserved] },
        {
          sql: "UPDATE inu_supporter_approvals SET revision=CASE WHEN changes()=1 AND " + hasPublic + " THEN ?3 ELSE NULL END WHERE entity_id=?1 AND revision=?2",
          args: [id, reserved, randomUUID()],
        },
      ]);
      return r[3]!.changes === 1;
    },
    async hide(id: number, revision: string) {
      const next = randomUUID();
      const r = await db.transaction([
        { sql: newRevision, args: [id, revision, next] },
        { sql: removeOwned + " AND " + approval, args: [id, next] },
        { sql: "DELETE FROM inu_badge_holders WHERE entity_id=?1 AND " + ourRole + " AND " + approval, args: [id, next] },
        { sql: "UPDATE inu_supporter_approvals SET owns_personal=0 WHERE entity_id=?1 AND revision=?2 AND NOT EXISTS(SELECT 1 FROM inu_badges WHERE slug=" + personal + ")", args: [id, next] },
        { sql: "SELECT 1 FROM inu_badges WHERE slug=" + personal + " AND " + owned, args: [id] },
      ]);
      return r[0]!.changes !== 1 ? "stale" : r[4]!.rows.length ? "review" : "hidden";
    },
    async revoke(id: number) {
      await db.transaction([
        { sql: removeOwned, args: [id] },
        { sql: "DELETE FROM inu_badge_holders WHERE entity_id=?1 AND " + ourRole, args: [id] },
        { sql: "DELETE FROM inu_supporter_approvals WHERE entity_id=?1", args: [id] },
      ]);
    },
    async getReview(id: number) {
      const s = readReview(id, Date.now());
      return mapped((await db(s.sql, s.args)).rows[0]);
    },
    async entitlement(id: number) {
      const r = (await db(lookup, [id, Date.now()])).rows[0];
      return { active: Boolean(r?.active), expiresAt: r?.expires_at_ms == null ? null : Number(r.expires_at_ms) };
    },
    async reserve(id: number, locale: string) {
      const at = Date.now();
      const lang = locale === "uk" || locale === "ru" ? locale : "en";
      const r = await db.transaction([
        {
          sql:
            "INSERT INTO inu_supporter_reviews(entity_id,attempt,locale,status,delivery,created_at_ms) SELECT ?1,1,?3,'pending','reserved',?2 WHERE NOT (" +
            authorized +
            " AND NOT EXISTS (SELECT 1 FROM inu_supporter_contributions WHERE entity_id=?1 GROUP BY entity_id HAVING SUM(cents)<100)) ON CONFLICT(entity_id) DO UPDATE SET attempt=attempt+1,locale=excluded.locale,status='pending',delivery='reserved',created_at_ms=excluded.created_at_ms,decided_at_ms=NULL,retry_at_ms=NULL " +
            "WHERE retry_at_ms IS NOT NULL AND (retry_at_ms<=?2 OR status='approved') AND (status<>'pending' OR delivery='failed') AND attempt<2147483647 RETURNING entity_id",
          args: [id, at, lang],
        },
        readReview(id, at),
        { sql: lookup, args: [id, at] },
      ]);
      const review = mapped(r[1]!.rows[0]);
      const kind = r[0]!.rows.length
        ? "created"
        : review?.status === "pending" && review.delivery !== "failed"
          ? "pending"
          : r[2]!.rows[0]?.active
            ? "active"
            : "cooldown";
      return { kind, review };
    },
    async markDelivery(id: string, outcome: "delivered" | "failed" | "uncertain") {
      const parsed = parseReviewId(id);
      if (!parsed) return false;
      const r = await db(
        "UPDATE inu_supporter_reviews SET delivery=?3,retry_at_ms=?4 WHERE entity_id=?1 AND attempt=?2 AND status='pending' AND delivery='reserved' RETURNING entity_id",
        [...parsed, outcome, outcome === "failed" ? Date.now() + 5 * 60_000 : null],
      );
      return !!r.rows.length;
    },
    async pending(limit = 30, offset = 0) {
      return (
        await db(
          columns + " WHERE r.status='pending' AND r.delivery<>'failed' ORDER BY r.created_at_ms,r.entity_id LIMIT ?2 OFFSET ?3",
          [Date.now(), limit, offset],
        )
      ).rows.map(r => mapped(r)!);
    },
    async decide(id: string, decision: "approved" | "declined", cents?: number) {
      const p = parseReviewId(id);
      if (!p) return { kind: "stale" as const, review: null };
      const [user, attempt] = p;
      const at = Date.now();
      if (decision === "approved") {
        const res = await grant(user, at, attempt, cents);
        const review = res.review?.id === id ? res.review : null;
        return {
          kind: res.applied ? ("applied" as const) : review?.status === "pending" && review.delivery === "delivered" ? ("conflict" as const) : ("stale" as const),
          review,
        };
      }
      const r = await db.transaction([
        {
          sql: "UPDATE inu_supporter_reviews SET status='declined',decided_at_ms=?3,retry_at_ms=?4 WHERE entity_id=?1 AND attempt=?2 AND status='pending' AND (delivery IN ('delivered','uncertain') OR (delivery='reserved' AND created_at_ms<=?5)) RETURNING entity_id",
          args: [user, attempt, at, at + day, at - reviewReservationTimeoutMs],
        },
        readReview(user, at),
      ]);
      const review = mapped(r[1]!.rows[0]);
      return { kind: r[0]!.rows.length ? ("applied" as const) : ("stale" as const), review: review?.id === id ? review : null };
    },
    async manualApprove(id: number) {
      return (await grant(id, Date.now())).granted;
    },
  };
}
