(() => {
  const lang = document.documentElement.lang === "uk" ? "ua" : "en";
  const cookieOptions = "; path=/; max-age=31536000; SameSite=Lax" + (location.protocol === "https:" ? "; Secure" : "");

  const syncThemeControls = () => {
    const dark = document.documentElement.dataset.theme === "dark";
    const label = lang === "ua"
      ? (dark ? "Увімкнути світлу тему" : "Увімкнути темну тему")
      : (dark ? "Switch to light theme" : "Switch to dark theme");
    const icon = dark ? "solar:sun-bold" : "solar:moon-bold";

    document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
      btn.setAttribute("aria-label", label);
      btn.setAttribute("aria-pressed", String(dark));
      btn.querySelector(".iconify")?.setAttribute("data-icon", icon);
    });

    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#0c0c0e" : "#f7f6f3");
  };

  const toggleTheme = () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    document.cookie = "theme=" + next + cookieOptions;
    try { localStorage.setItem("theme", next); } catch { /* Stored in cookie as fallback. */ }
    syncThemeControls();
  };

  document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
    btn.addEventListener("click", toggleTheme);
  });

  document.querySelectorAll(".lang-btn").forEach((button) => button.addEventListener("click", () => {
    const next = button.dataset.lang;
    if (next === lang || (next !== "ua" && next !== "en")) return;
    document.cookie = "lang=" + next + cookieOptions;
    location.reload();
  }));

  syncThemeControls();
})();
