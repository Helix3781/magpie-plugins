// 启动帧。magpie 的插件页面运行在 connect-src 'none' 的沙箱里，
// 不能 fetch 自己的服务；唯一可行的动作是把本帧导航到回环服务。
// 端口取插件 option（默认 3495），远程查看时用 bridge 提供的 magpie.service。
(() => {
  const status = document.getElementById("status");
  const setStatus = (text) => {
    if (status) status.textContent = text;
  };

  function isLocalHost(host) {
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  }

  (async () => {
    let port = 3495;
    let theme = "";

    try {
      const info = await window.magpie?.ready;
      if (info && typeof info === "object" && typeof info.dark === "boolean") {
        theme = info.dark ? "dark" : "light";
      }
    } catch {
      /* 没有 bridge 时保持默认 */
    }

    try {
      const options = await window.magpie?.options?.get?.();
      const value = Number(options?.port);
      if (Number.isInteger(value) && value > 0 && value <= 65535) port = value;
    } catch {
      /* 没有 options 时用默认端口 */
    }

    let service = "";
    try {
      const offered = window.magpie?.service;
      if (typeof offered === "string" && /^https?:\/\//.test(offered)) service = offered;
    } catch {
      /* 旧版 magpie 没有 magpie.service */
    }

    if (!service && !isLocalHost(location.hostname)) {
      setStatus("此页面的服务只在运行 magpie 的电脑上可用。");
      return;
    }

    const target = new URL(service || `http://127.0.0.1:${port}/`, location.href);
    if (theme) target.searchParams.set("theme", theme);

    let attempts = 0;
    const MAX_ATTEMPTS = 200; // 5 分钟：服务可能在等旧宿主释放端口
    const RETRY_MS = 1500;
    let interval = null;

    const stop = () => {
      if (interval !== null) window.clearInterval?.(interval);
      interval = null;
    };

    const navigate = () => {
      attempts += 1;
      const url = new URL(target.href);
      if (attempts > 1) url.searchParams.set("retry", String(attempts));
      location.replace(url.href);
      if (attempts >= MAX_ATTEMPTS) {
        stop();
        setStatus("本地服务没有响应。插件可能还在启动，稍后点“重试”。");
      }
    };

    setStatus("正在连接本地服务…");
    navigate();
    interval = window.setInterval(navigate, RETRY_MS);
    window.addEventListener?.("pagehide", stop, { once: true });
  })().catch((error) => {
    setStatus(`连接失败：${String(error?.message || error)}`);
  });
})();
