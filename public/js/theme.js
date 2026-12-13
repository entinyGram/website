(() => {
  try {
    const theme = new URLSearchParams(location.search).get("theme");
    const valid = theme === "dark" || theme === "light";

    if (valid) {
      const secure = location.protocol === "https:" ? "; Secure" : "";
      document.cookie = `theme=${theme}; path=/; max-age=31536000; SameSite=Lax${secure}`;
      localStorage.setItem("theme", theme);
    }

    document.documentElement.dataset.theme = valid ? theme : localStorage.getItem("theme") || document.documentElement.dataset.theme;
  } catch { /* Keep the theme rendered by the server. */ }
})();
