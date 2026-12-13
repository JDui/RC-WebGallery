(function (root) {
  "use strict";
  function createManager(env) {
    const dirty = new Map();
    const active = new Set();
    let managerDisposed = false;
    let idle = null, sweepTimer = null;
    const clearImage = (image) => {
      image.onload = image.onerror = null;
      image.removeAttribute("src");
      image.removeAttribute("srcset");
    };
    function flush() {
      if (idle !== null) env.cancelIdleCallback?.(idle);
      if (sweepTimer !== null) env.clearTimeout(sweepTimer);
      idle = sweepTimer = null;
      for (const [node, dispose] of dirty) {
        dirty.delete(node);
        dispose();
        node.removeAttribute("data-image-dirty");
      }
    }
    function retire(node, dispose = () => clearImage(node)) {
      if (managerDisposed) {
        dispose();
        node.removeAttribute("data-image-dirty");
        return;
      }
      node.setAttribute("data-image-dirty", "1");
      dirty.set(node, dispose);
      if (sweepTimer === null) {
        sweepTimer = env.setTimeout(flush, 80);
        if (env.requestIdleCallback) idle = env.requestIdleCallback(flush, {timeout: 80});
      }
    }
    const waiting = [];
    const seenUrls = new Map();
    const jobs = new Set();
    const warmTasks = new Map();
    let inflight = 0, passiveInflight = 0;
    function pump() {
      if (managerDisposed) return;
      while (inflight < 6 && waiting.length) {
        // Gallery loading must not occupy the slot needed by an explicit open
        // or swipe. Keep the total decode budget at six, with five passive jobs.
        let index = waiting.findIndex(job => job.priority);
        if (index < 0 && passiveInflight < 5) {
          index = waiting.findIndex(job => job.visible);
          if (index < 0 && waiting.length) index = 0;
        }
        if (index < 0) break;
        const [job] = waiting.splice(index, 1);
        if (!job.cancelled) job.start();
      }
    }
    function remember(url) {
      seenUrls.delete(url);
      seenUrls.set(url, true);
      if (seenUrls.size > 512) seenUrls.delete(seenUrls.keys().next().value);
    }
    function preload(url, priority = false) {
      if (managerDisposed) return { promise: Promise.resolve(null), cancel() {} };
      const image = new env.Image();
      let resolve, settled = false, started = false, timer = null;
      const promise = new Promise((done) => { resolve = done; });
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (timer !== null) env.clearTimeout(timer);
        job.cancelled = true;
        jobs.delete(job);
        if (started) {
          inflight--;
          if (!priority) passiveInflight--;
        }
        else {
          const index = waiting.indexOf(job);
          if (index >= 0) waiting.splice(index, 1);
        }
        image.onload = image.onerror = null;
        resolve(ok ? image : null);
        // These Images are unmounted candidates. Abort their source immediately
        // so rapid cancellation cannot leave old transfers occupying the network.
        if (!ok) clearImage(image);
        pump();
      };
      const job = {cancelled: false, priority, cancel: () => finish(false), start() {
        started = true;
        inflight++;
        if (!priority) passiveInflight++;
        timer = env.setTimeout(() => finish(false), 8000);
        image.decoding = "async";
        image.onload = async () => {
          try { if (image.decode) await image.decode(); finish(image.naturalWidth > 0); }
          catch (_) { finish(false); }
        };
        image.onerror = () => finish(false);
        image.src = url;
        if (image.complete && image.naturalWidth > 0) image.onload();
      }};
      jobs.add(job);
      if (priority) waiting.unshift(job); else waiting.push(job);
      pump();
      return {promise, cancel: () => finish(false), setVisible(value) {
        job.visible = value;
        if (started && !settled && !priority) image.fetchPriority = value ? "high" : "auto";
      }};
    }
    const controllers = new Map();
    const viewport = env.IntersectionObserver ? new env.IntersectionObserver(entries => {
      for (const entry of entries) controllers.get(entry.target)?.prioritize(entry.isIntersecting);
    }) : null;
    const exposure = env.IntersectionObserver ? new env.IntersectionObserver(entries => {
      for (const entry of entries) controllers.get(entry.target)?.setVisible(entry.isIntersecting);
    }, {rootMargin: env.matchMedia?.("(max-width: 760px)").matches ? "60% 0px" : "100% 0px", threshold: 0}) : null;
    function attach(image, {transition = true} = {}) {
      let latest = "", committed = "", failed = "", epoch = 0, disposed = false, suspended = false, committing = false;
      let loading = false, pending = null, old = null, animation = null, finishTimer = null;
      let decodeCancel = null;
      let visible = true, pageHidden = false, onScreen = false;
      let retryTimer = null, attempts = 0;
      function clearRetry() {
        if (retryTimer !== null) env.clearTimeout(retryTimer);
        retryTimer = null;
      }
      function failedSource(url) {
        failed = url;
        if (url !== latest) { loadLatest(); return; }
        if (!env.immichImages?.managed?.(url) || attempts >= 2 || suspended || disposed) return;
        clearRetry();
        retryTimer = env.setTimeout(() => {
          retryTimer = null;
          if (url !== latest || suspended || disposed) return;
          failed = "";
          loadLatest();
        }, ++attempts === 1 ? 650 : 2500);
      }
      image.setAttribute("data-progressive-image", "1");
      function decodeForCommit(target) {
        if (typeof target.decode !== "function") return Promise.resolve();
        return new Promise((resolve, reject) => {
          let settled = false;
          const finish = error => {
            if (settled) return;
            settled = true;
            env.clearTimeout(timer);
            if (decodeCancel === cancel) decodeCancel = null;
            if (error) reject(error); else resolve();
          };
          const cancel = () => finish(new Error("Image decode cancelled"));
          const timer = env.setTimeout(() => finish(new Error("Image decode timed out")), 8000);
          decodeCancel = cancel;
          try { Promise.resolve(target.decode()).then(() => finish(), finish); }
          catch (error) { finish(error); }
        });
      }
      function finishFade() {
        if (finishTimer !== null) env.clearTimeout(finishTimer);
        finishTimer = null;
        committing = false;
        if (animation) {
          animation.onfinish = animation.oncancel = null;
          animation.cancel();
          animation = null;
        }
        if (old) { old.remove(); retire(old); old = null; }
        image.style.removeProperty("opacity");
        image.style.removeProperty("will-change");
        image.removeAttribute("data-image-transition");
        if (!disposed && !suspended && !loading && latest !== committed) loadLatest();
      }
      async function loadLatest() {
        if (disposed || suspended || loading || animation || latest === committed || latest === failed || !latest) return;
        loading = true;
        const token = ++epoch;
        const url = latest;
        const task = pending = preload(url);
        task.setVisible?.(onScreen);
        const candidate = await task.promise;
        if (pending === task) pending = null;
        if (disposed || token !== epoch || suspended) { if (candidate) retire(candidate); return; }
        if (!candidate) {
          loading = false;
          failedSource(url);
          // A failed replacement must leave a usable previous image in place.
          if (!committed && env.CustomEvent) image.dispatchEvent(new env.CustomEvent("progressive-error"));
          return;
        }
        const previous = committed;
        let snapshot = null;
        if (!previous && transition && image.style.backgroundImage && image.ownerDocument) {
          // Preserve the ThumbHash as a separate surface, including the decode frame.
          snapshot = image.ownerDocument.createElement("span");
          snapshot.className = "progressive-image-old";
          snapshot.setAttribute("aria-hidden", "true");
          snapshot.style.background = image.style.backgroundImage + " center / cover no-repeat";
        }
        if (previous && transition) {
          snapshot = new env.Image();
          snapshot.className = "progressive-image-old";
          snapshot.alt = "";
          snapshot.setAttribute("aria-hidden", "true");
          const visual = env.getComputedStyle(image);
          for (const key of ["objectFit", "objectPosition", "filter", "transform", "borderRadius"]) snapshot.style[key] = visual[key];
          snapshot.src = previous;
          try { await decodeForCommit(snapshot); }
          catch (_) {
            retire(snapshot); retire(candidate);
            if (!disposed && token === epoch) { loading = false; failedSource(url); }
            return;
          }
        }
        if (disposed || token !== epoch || suspended) {
          retire(candidate); if (snapshot) retire(snapshot); return;
        }
        committing = true;
        old = snapshot;
        if (old) image.before(old);
        else if (transition && !image.style.backgroundImage) image.style.opacity = "0";
        // Visibility and concurrency are managed above; native lazy loading can defer decode.
        image.loading = "eager";
        image.src = url;
        try { await decodeForCommit(image); }
        catch (_) {
          retire(candidate);
          if (disposed || token !== epoch) return;
          if (previous) image.src = previous; else image.removeAttribute("src");
          loading = false;
          failedSource(url);
          finishFade();
          return;
        }
        retire(candidate);
        if (disposed || token !== epoch || suspended) return;
        committed = url;
        attempts = 0;
        loading = false;
        image.dataset.progressiveReady = "1";
        if (env.CustomEvent && image.dispatchEvent) image.dispatchEvent(new env.CustomEvent("progressive-ready"));
        image.style.removeProperty("opacity");
        const duration = !transition || env.matchMedia?.("(prefers-reduced-motion: reduce)").matches
          || (!previous && seenUrls.has(url)) ? 0 : 260;
        remember(url);
        const surface = old || image;
        if (!duration || !surface.animate) { finishFade(); return; }
        image.dataset.imageTransition = "1";
        surface.style.willChange = "opacity";
        try {
          // The replacement stays opaque under the fading snapshot. Never fade
          // both layers together, which exposes the tile background mid-swap.
          const frames = old ? [{opacity: 1}, {opacity: 0}] : [{opacity: 0}, {opacity: 1}];
          animation = surface.animate(frames, {duration, easing: "ease-out", fill: "forwards"});
          animation.onfinish = animation.oncancel = finishFade;
          // 页面隐藏或动画事件丢失时也必须完成淡入收尾。
          finishTimer = env.setTimeout(finishFade, duration + 80);
        } catch (_) {
          finishFade();
        }
      }
      const controller = {
        setSource(value) {
          const url = String(value || "");
          if (disposed || latest === url) return;
          clearRetry(); attempts = 0;
          latest = url;
          failed = "";
          if (!url || (!animation && !committing)) {
            ++epoch;
            pending?.cancel(); pending = null;
            decodeCancel?.();
            loading = false;
            if (!url) {
              committed = "";
              finishFade();
              clearImage(image);
              delete image.dataset.progressiveReady;
            } else loadLatest();
          }
        },
        prioritize(value) {
          onScreen = value;
          pending?.setVisible?.(value);
        },
        setVisible(value) {
          visible = value;
          controller.suspend(pageHidden, !visible);
        },
        suspend(value, release = !visible) {
          pageHidden = value;
          const wasSuspended = suspended;
          suspended = value || !visible;
          if (wasSuspended && !suspended && env.immichImages?.managed?.(failed)) {
            failed = ""; attempts = 0;
          }
          if (suspended) {
            clearRetry();
            ++epoch;
            pending?.cancel(); pending = null; loading = false;
            decodeCancel?.();
            // The mounted replacement may still be decoding. Keep the last
            // committed pixels when hiding a page without releasing its image.
            if (committing && !animation && !release) {
              if (committed) image.src = committed; else clearImage(image);
            }
            finishFade();
            if (release) {
              committed = "";
              clearImage(image);
              delete image.dataset.progressiveReady;
            }
          } else loadLatest();
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          clearRetry();
          ++epoch;
          pending?.cancel(); pending = null;
          decodeCancel?.();
          loading = false;
          finishFade();
          clearImage(image);
          image.removeAttribute("data-progressive-image");
          delete image.dataset.progressiveReady;
          viewport?.unobserve(image);
          exposure?.unobserve(image);
          controllers.delete(image);
          active.delete(controller);
        },
      };
      active.add(controller);
      controllers.set(image, controller);
      if (exposure && (image.loading === "lazy" || image.closest?.(".gallery-item-card, .detail-card"))) {
        controller.setVisible(false);
        viewport?.observe(image);
        exposure.observe(image);
      }
      return controller;
    }
    function dispose() {
      managerDisposed = true;
      for (const controller of active) controller.dispose();
      for (const job of [...jobs]) job.cancel();
      warmTasks.clear();
      viewport?.disconnect();
      exposure?.disconnect();
      flush();
    }
    function warm(url) {
      if (!url || managerDisposed) return Promise.resolve(false);
      if (warmTasks.has(url)) return warmTasks.get(url).promise;
      // A fast sequence of gestures should warm only a small neighborhood,
      // never enqueue an unbounded trail of obsolete speculative thumbnails.
      while (warmTasks.size >= 8) {
        const [key, oldest] = warmTasks.entries().next().value;
        warmTasks.delete(key);
        oldest.cancel();
      }
      const task = preload(url);
      const warming = { cancel: task.cancel, promise: task.promise.then(candidate => {
        if (warmTasks.get(url) === warming) warmTasks.delete(url);
        if (candidate) retire(candidate);
        return !!candidate;
      }) };
      warmTasks.set(url, warming);
      return warming.promise;
    }
    function prepare(url) {
      const task = preload(url, true);
      return {cancel: task.cancel, promise: task.promise.then(candidate => {
        if (candidate) retire(candidate);
        return !!candidate;
      })};
    }
    return {attach, retire, warm, prepare, flush, dispose, dirty, active};
  }
  if (typeof module !== "undefined" && module.exports) { module.exports = {createManager}; return; }
  const manager = createManager(root);
  root.galleryImageResources = {warm: manager.warm, prepare: manager.prepare};
  document.addEventListener("alpine:init", () => {
    root.Alpine.directive("progressive-src", (element, {expression, modifiers}, {evaluateLater, effect, cleanup}) => {
      // Small icons/QR codes keep their existing layout and swap decoded pixels atomically.
      const controller = manager.attach(element, {transition: !modifiers.includes("swap")});
      const evaluate = evaluateLater(expression);
      const adaptive = root.immichImages?.attach(element, controller);
      effect(() => evaluate((url) => (adaptive || controller).setSource(url)));
      cleanup(() => { adaptive?.dispose(); controller.dispose(); });
    });
    root.Alpine.directive("retire-video", (element, _, {cleanup}) => {
      cleanup(() => {
        element.__hoverPlayRequest = (element.__hoverPlayRequest || 0) + 1;
        element.__playbackRequest = (element.__playbackRequest || 0) + 1;
        element.__hoverRetireCancel?.();
        element.pause();
        element.onended = element.onerror = element.onloadeddata = element.oncanplay = element.onpause = null;
        element.removeAttribute("src");
        element.removeAttribute("poster");
        element.load();
      });
    });
    root.Alpine.directive("retire-image", (element, _, {cleanup}) => {
      cleanup(() => manager.retire(element));
    });
  });
  document.addEventListener("visibilitychange", () => {
    for (const controller of manager.active) controller.suspend(document.hidden);
    if (document.hidden) manager.flush();
  });
  root.addEventListener("pagehide", () => {
    for (const controller of manager.active) controller.suspend(true);
    manager.flush();
  });
  root.addEventListener("pageshow", () => {
    if (!document.hidden) for (const controller of manager.active) controller.suspend(false);
  });
})(typeof window === "undefined" ? globalThis : window);
