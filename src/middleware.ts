import { defineMiddleware, sequence } from "astro:middleware";
import { cachedPage } from "./lib/edge-cache";

type Language = App.Locals["language"];

function parsePreference(value: string | undefined | null): Language | undefined {
  if (value === "uk" || value === "ua") return "uk";
  if (value === "en") return "en";
}

function browserLanguage(header: string | null): Language {
  let language: Language = "en";
  let bestWeight = 0;

  for (const entry of header?.split(",") ?? []) {
    const [tag, ...parameters] = entry.trim().toLowerCase().split(";");
    const base = tag.trim().split("-")[0];
    if (base !== "uk" && base !== "en") continue;

    const quality = parameters.find((parameter) => parameter.trim().startsWith("q="));
    const weight = quality === undefined ? 1 : Number(quality.trim().slice(2));
    if (weight > bestWeight && weight <= 1) {
      language = base;
      bestWeight = weight;
    }
  }

  return language;
}

const localize = defineMiddleware(async (context, next) => {
  const { request, url, cookies, locals } = context;
  if (url.pathname === "/bot" || url.pathname.startsWith("/bot/") || url.pathname.startsWith("/api/bot/")) {
    return next();
  }
  locals.language = parsePreference(cookies.get("lang")?.value) ?? browserLanguage(request.headers.get("Accept-Language"));

  if (request.method === "GET" && !url.pathname.startsWith("/api/") && url.searchParams.has("lang")) {
    const language = parsePreference(url.searchParams.get("lang"));
    if (language) {
      cookies.set("lang", language === "uk" ? "ua" : "en", {
        path: "/", maxAge: 365 * 24 * 60 * 60, sameSite: "lax", secure: url.protocol === "https:",
      });
    }

    const clean = new URL(url);
    clean.searchParams.delete("lang");
    const response = context.redirect(clean.href, 302);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }

  const response = await next();
  if (!response.headers.get("Content-Type")?.includes("text/html")) return response;

  const localized = new Response(response.body, response);
  localized.headers.set("Cache-Control", "private, no-cache");
  localized.headers.set("Content-Language", locals.language);
  localized.headers.append("Vary", "Accept-Language, Cookie");
  return localized;
});

// public/_headers only covers static files, so rendered responses get these here
const secure = defineMiddleware(async (_, next) => {
  const original = await next();
  const response = new Response(original.body, original);
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("X-XSS-Protection", "1; mode=block");
  return response;
});

const cache = defineMiddleware(async (context, next) => {
  const { request, url, cookies } = context;
  if (/^\/(bot|api)(\/|$)/.test(url.pathname) || url.searchParams.has("lang")) return next();
  const language = parsePreference(cookies.get("lang")?.value) ?? browserLanguage(request.headers.get("Accept-Language"));
  const theme = cookies.get("theme")?.value === "light" ? "light" : "dark";
  return cachedPage(request, `${language}-${theme}`, () => next());
});

export const onRequest = sequence(secure, cache, localize);
