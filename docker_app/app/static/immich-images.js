// Tier selection is local to the device. Keep ordinary ZZS images on their native path.
(() => {
  "use strict";
  const modes = ["auto", "save", "sharp", "original"];
  const key = "zzs.immich.quality";
  let mode = "auto";
  try {
    const value = localStorage.getItem(key);
    if (modes.includes(value)) mode = value;
  } catch {}
  const managed = url => typeof url === "string" && /^\/api\/gallery\/immich\/[0-9]+(?:\?size=preview(?:&retry=[12])?)?$/.test(url);
  const small = url => managed(url) ? url.split("?")[0] : url;
  const large = url => managed(url) ? small(url) + "?size=preview" : url;
  const economical = () => mode === "save" || (mode === "auto" && navigator.connection?.saveData);
  const cards = new Map();
  const inView = new Set();
  let timer = 0;
  let moving = false;
  let promotionTimer = 0;
  function settle() {
    moving = false;
    clearTimeout(promotionTimer);
    promotionTimer = 0;
    if (!document.hidden) for (const item of inView) item.update();
  }
  function scrolling() {
    if (!inView.size) return;
    moving = true;
    clearTimeout(timer);
    timer = setTimeout(settle, 110);
    // During long, slow scrolls the trailing timer never runs. Re-evaluate
    // only tiles still visible after half a second, not each transient tile.
    if (!promotionTimer) promotionTimer = setTimeout(settle, 500);
  }
  const exposure = typeof IntersectionObserver === "function" && new IntersectionObserver(entries => {
    for (const entry of entries) {
      const item = cards.get(entry.target);
      if (!item) continue;
      if (entry.isIntersecting) {
        inView.add(item);
        item.update();
      } else inView.delete(item);
    }
  });
  const sizing = typeof ResizeObserver === "function" && new ResizeObserver(entries => {
    for (const entry of entries) {
      const item = cards.get(entry.target);
      if (item && inView.has(item)) item.update();
    }
  });
  function attach(img, controller) {
    let base = "", current = "", thumbWidth = 0, thumbHeight = 0;
    let retryAt = 0, retryTimer = 0, retries = 0;
    const detail = img.classList.contains("detail-preview-image");
    const item = { update };
    function update() {
      // Spend the switch budget on real first-tier thumbnails. ThumbHash
      // and quality upgrades can resume as soon as the cover is lifted.
      if (!base || !inView.has(item) || document.hidden || window.RCSweep?.covers(img)) return;
      if (!img.dataset.progressiveReady && img.dataset.thumbhash && !controller.hasPlaceholder) {
        try {
          const bytes = Uint8Array.from(atob(img.dataset.thumbhash), ch => ch.charCodeAt(0));
          if (bytes.length >= 5 && bytes.length <= 72) {
            controller.setPlaceholder(window.decodeGalleryThumbHash(bytes));
          }
        } catch {} // Malformed or missing hashes never block the real image.
      }
      if (moving || economical()) return;
      // A successful HTTP response may be a temporary small fallback. Keep its
      // pixels visible and try preview again only after the server cooldown.
      if (retryAt && Date.now() >= retryAt && current === large(base)) {
        retryAt = 0;
        controller.setSource(current + "&retry=" + (++retries));
        return;
      }
      if (detail || current === large(base)) return;
      const dpr = window.devicePixelRatio || 1;
      if (mode === "sharp" || mode === "original" || (thumbWidth && thumbHeight &&
          Math.max(img.clientWidth * dpr / thumbWidth, img.clientHeight * dpr / thumbHeight) > 1.08)) {
        current = large(base);
        controller.setSource(current);
      }
    }
    function loaded() {
      if (!base) return;
      const src = img.getAttribute("src");
      if (current === large(base) && src?.startsWith(current) && retries < 2) {
        const entries = window.performance?.getEntriesByName?.(img.src, "resource") || [];
        if (entries.at(-1)?.serverTiming?.some(metric => metric.name === "zzs-preview-fallback")) {
          clearTimeout(retryTimer);
          retryAt = Date.now() + 21000;
          retryTimer = setTimeout(update, 21050);
        }
      }
      if (src === base) {
        thumbWidth = img.naturalWidth;
        thumbHeight = img.naturalHeight;
        update();
      }
    }
    function start() {
      clearTimeout(retryTimer);
      retryAt = retries = 0;
      current = detail && !economical() ? large(base) : base;
      controller.setSource(current);
      update();
    }
    function detach() {
      if (!base) return;
      clearTimeout(retryTimer);
      exposure?.unobserve?.(img);
      sizing?.unobserve?.(img);
      cards.delete(img);
      inView.delete(item);
      img.removeEventListener("progressive-ready", loaded);
      controller.setPlaceholder(null);
      base = current = "";
      thumbWidth = thumbHeight = 0;
    }
    item.restart = start;
    return {
      setSource(url) {
        if (base && base === small(url)) return;
        detach();
        if (!managed(url)) return controller.setSource(url);
        base = small(url);
        cards.set(img, item);
        img.addEventListener("progressive-ready", loaded);
        if (exposure) exposure.observe(img); else inView.add(item);
        if (sizing) sizing.observe(img);
        start();
      },
      dispose: detach,
    };
  }
  document.addEventListener("scroll", scrolling, {passive:true, capture:true});
  window.addEventListener("resize", scrolling, {passive:true});
  document.addEventListener("visibilitychange", settle);
  document.addEventListener("gallery-uncovered", settle);
  window.immichImages = {
    managed, large, small, attach, economical,
    get mode() { return mode; },
    setMode(value) {
      if (!modes.includes(value) || mode === value) return;
      mode = value;
      try { localStorage.setItem(key, value); } catch {}
      for (const item of cards.values()) item.restart();
    },
  };
})();
