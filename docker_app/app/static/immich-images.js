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
  const managed = url => typeof url === "string" && /^\/api\/gallery\/immich\/[0-9]+(?:\?size=preview)?$/.test(url);
  const small = url => managed(url) ? url.split("?")[0] : url;
  const large = url => managed(url) ? small(url) + "?size=preview" : url;
  const economical = () => mode === "save" || (mode === "auto" && navigator.connection?.saveData);
  const cards = new Map();
  const inView = new Set();
  let timer = 0;
  let moving = false;
  function settle() {
    moving = false;
    if (!document.hidden) for (const item of inView) item.update();
  }
  function scrolling() {
    if (!inView.size) return;
    moving = true;
    clearTimeout(timer);
    timer = setTimeout(settle, 200);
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
    const detail = img.classList.contains("detail-preview-image");
    const item = { update };
    function update() {
      if (!base || !inView.has(item) || document.hidden) return;
      if (!img.dataset.progressiveReady && img.dataset.thumbhash && !img.style.backgroundImage) {
        try {
          const bytes = Uint8Array.from(atob(img.dataset.thumbhash), ch => ch.charCodeAt(0));
          if (bytes.length >= 5 && bytes.length <= 72) {
            img.style.backgroundImage = 'url("' + window.decodeGalleryThumbHash(bytes) + '")';
          }
        } catch {} // Malformed or missing hashes never block the real image.
      }
      if (moving || detail || current === large(base) || economical()) return;
      const dpr = window.devicePixelRatio || 1;
      if (mode === "sharp" || mode === "original" || (thumbWidth && thumbHeight &&
          Math.max(img.clientWidth * dpr / thumbWidth, img.clientHeight * dpr / thumbHeight) > 1.08)) {
        current = large(base);
        controller.setSource(current);
      }
    }
    function loaded() {
      if (!base) return;
      img.style.removeProperty("background-image");
      if (img.getAttribute("src") === base) {
        thumbWidth = img.naturalWidth;
        thumbHeight = img.naturalHeight;
        update();
      }
    }
    function start() {
      current = detail && !economical() ? large(base) : base;
      controller.setSource(current);
      update();
    }
    function detach() {
      if (!base) return;
      exposure?.unobserve?.(img);
      sizing?.unobserve?.(img);
      cards.delete(img);
      inView.delete(item);
      img.removeEventListener("progressive-ready", loaded);
      img.style.removeProperty("background-image");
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
