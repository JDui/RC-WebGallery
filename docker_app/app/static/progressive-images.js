(function (root) {
  "use strict";
  const tierFadeMs = 120;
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
    const cardLoads = new Map();
    const neighbors = new Set();
    const decodedNeighbors = new Map();
    const displayed = new Map();
    function ready(url) {
      if (decodedNeighbors.has(url)) return true;
      const images = displayed.get(url);
      if (!images) return false;
      for (const image of images) {
        if (image.isConnected && image.complete && image.naturalWidth && image.getAttribute("src") === url) return true;
      }
      return false;
    }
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
      let resolve, settled = false, started = false, aborted = false, timer = null;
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
        if (priority || job.visible) image.fetchPriority = "high";
        image.onload = async () => {
          // Cached sources may also deliver a queued load event after complete.
          image.onload = null;
          try { if (image.decode) await image.decode(); finish(image.naturalWidth > 0); }
          catch (_) { finish(false); }
        };
        image.onerror = () => finish(false);
        image.src = url;
        if (image.complete && image.naturalWidth > 0) image.onload?.();
      }};
      jobs.add(job);
      if (priority) waiting.unshift(job); else waiting.push(job);
      pump();
      return {promise, get aborted() { return aborted; }, cancel() { aborted = true; finish(false); }, promote() {
        if (priority || settled) return;
        priority = job.priority = true;
        image.fetchPriority = "high";
        if (started) passiveInflight--;
        else {
          waiting.splice(waiting.indexOf(job), 1);
          waiting.unshift(job);
        }
        pump();
      }, setVisible(value) {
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
      // Gallery rows mount while scrolling. Avoid animating offscreen prefetches.
      const cover = !!image.closest?.(".gallery-item-card");
      let latest = "", committed = "", failed = "", epoch = 0, disposed = false, suspended = false, committing = false;
      let loading = false, pending = null, old = null, animation = null, finishTimer = null;
      let decodeCancel = null, placeholder = null;
      let visible = true, pageHidden = false, onScreen = false;
      let retryTimer = null, attempts = 0;
      function commit(url) {
        if (committed === url) return;
        const prior = displayed.get(committed);
        if (prior && prior.delete(image) && !prior.size) displayed.delete(committed);
        committed = url;
        if (url) {
          if (!displayed.has(url)) displayed.set(url, new Set());
          displayed.get(url).add(image);
        }
      }
      function clearRetry() {
        if (retryTimer !== null) env.clearTimeout(retryTimer);
        retryTimer = null;
      }
      function failedSource(url) {
        failed = url;
        if (url !== latest) { loadLatest(); return; }
        if (env.CustomEvent && image.dispatchEvent) image.dispatchEvent(new env.CustomEvent("progressive-error"));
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
      // A sourceless <img> with alt text paints a browser-specific broken-image
      // glyph. Keep its accessible name, and paint ThumbHash independently.
      function setPlaceholder(url) {
        if (!url) {
          placeholder?.remove();
          placeholder = null;
        } else if (!committed && !placeholder && image.ownerDocument) {
          placeholder = image.ownerDocument.createElement("span");
          placeholder.className = "progressive-image-old";
          placeholder.setAttribute("aria-hidden", "true");
          placeholder.style.background = `url("${url}") center / cover no-repeat`;
          image.before(placeholder);
        }
      }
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
        if (committed) setPlaceholder(null);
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
        cardLoads.set(url, task);
        task.setVisible?.(onScreen);
        const candidate = await task.promise;
        if (cardLoads.get(url) === task) cardLoads.delete(url);
        if (pending === task) pending = null;
        if (disposed || token !== epoch || suspended) { if (candidate) retire(candidate); return; }
        if (!candidate) {
          loading = false;
          failedSource(url);
          // A failed replacement must leave a usable previous image in place.
          return;
        }
        const previous = committed;
        let snapshot = null;
        // A covered list has one shared reveal. Avoid snapshots and per-tile
        // compositor layers for pixels that cannot be seen during the swap.
        const hiddenBySweep = env.RCSweep?.covers(image);
        if (previous && transition && !hiddenBySweep) {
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
        if (transition) image.style.opacity = "0";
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
        commit(url);
        attempts = 0;
        loading = false;
        image.dataset.progressiveReady = "1";
        if (env.CustomEvent && image.dispatchEvent) image.dispatchEvent(new env.CustomEvent("progressive-ready"));
        image.style.removeProperty("opacity");
        const duration = !transition || hiddenBySweep || env.matchMedia?.("(prefers-reduced-motion: reduce)").matches
          || (!previous && !placeholder && seenUrls.has(url)) ? 0
          : cover && !previous ? (onScreen ? 110 : 0) : tierFadeMs;
        remember(url);
        if (!duration || !image.animate) { finishFade(); return; }
        image.dataset.imageTransition = "1";
        image.style.willChange = "opacity";
        try {
          // The previous frame sits *behind* this image in paint order. Fade
          // only the incoming pixels so the tile never shows through the pair.
          animation = image.animate([{opacity: 0}, {opacity: 1}], {duration, easing: "ease-out", fill: "forwards"});
          animation.onfinish = animation.oncancel = finishFade;
          // 页面隐藏或动画事件丢失时也必须完成淡入收尾。
          finishTimer = env.setTimeout(finishFade, duration + 80);
        } catch (_) {
          finishFade();
        }
      }
      const controller = {
        setPlaceholder,
        get hasPlaceholder() { return !!placeholder; },
        get pendingCover() {
          // Alpine can reuse a tile with a new cover. Its previous decoded
          // image is usable only if this is an upgrade of the same asset.
          if (!latest || latest === failed || latest === committed) return false;
          const small = env.immichImages?.small;
          return !committed || !small || small(latest) !== small(committed);
        },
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
              commit("");
              setPlaceholder(null);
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
              commit("");
              setPlaceholder(null);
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
          commit("");
          setPlaceholder(null);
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
      setNeighbors([]);
      for (const controller of active) controller.dispose();
      for (const job of [...jobs]) job.cancel();
      cardLoads.clear();
      warmTasks.clear();
      viewport?.disconnect();
      exposure?.disconnect();
      flush();
    }
    function setNeighbors(urls) {
      const next = new Set(urls.filter(Boolean).slice(0, 2));
      for (const url of neighbors) {
        if (next.has(url)) continue;
        neighbors.delete(url);
        // An explicit prepare() takes ownership by removing its task from
        // warmTasks. Only speculative work is cancelled when the cursor moves.
        warmTasks.get(url)?.cancel();
        warmTasks.delete(url);
        const image = decodedNeighbors.get(url);
        if (image) retire(image);
        decodedNeighbors.delete(url);
      }
      if (managerDisposed) return;
      for (const url of next) {
        neighbors.add(url);
        warm(url);
      }
    }
    function warm(url) {
      if (!url || managerDisposed) return Promise.resolve(false);
      if (ready(url)) return Promise.resolve(true);
      if (warmTasks.has(url)) return warmTasks.get(url).promise;
      const card = cardLoads.get(url);
      if (card) return card.promise.then(Boolean);
      // A fast sequence of gestures should warm only a small neighborhood,
      // never enqueue an unbounded trail of obsolete speculative thumbnails.
      while (warmTasks.size >= 8) {
        const [key, oldest] = warmTasks.entries().next().value;
        warmTasks.delete(key);
        oldest.cancel();
      }
      const task = preload(url);
      const warming = { cancel: task.cancel, promote: task.promote, promise: task.promise.then(candidate => {
        if (warmTasks.get(url) === warming) warmTasks.delete(url);
        if (candidate) {
          // Keep at most two thumbnail decodes alive, never arbitrary originals.
          if (neighbors.has(url) && !managerDisposed && candidate.naturalWidth * candidate.naturalHeight <= 6000000) {
            decodedNeighbors.set(url, candidate);
          } else retire(candidate);
        }
        return !!candidate;
      }) };
      warmTasks.set(url, warming);
      return warming.promise;
    }
    function prepare(url) {
      // A visible, decoded thumbnail already satisfies the handoff. If a
      // neighbor is still warming, give its transfer to the viewer instead of
      // making a second request or waiting behind passive work.
      if (ready(url)) return {promise: Promise.resolve(true), cancel() {}};
      const warming = warmTasks.get(url);
      if (warming) {
        warmTasks.delete(url);
        warming.promote();
        return warming;
      }
      const card = cardLoads.get(url);
      if (card) {
        // The card owns its request. A viewer cancellation must not blank it,
        // and a virtualized card disappearing must not abort an explicit open.
        card.promote();
        let cancelled = false, retry, settle;
        const promise = new Promise(resolve => { settle = resolve; });
        card.promise.then(candidate => {
          if (cancelled || managerDisposed) return settle(false);
          if (candidate || !card.aborted) return settle(!!candidate);
          // A card leaving the viewport may cancel its own transfer.
          retry = prepare(url);
          retry.promise.then(settle);
        });
        return {promise, cancel() { cancelled = true; retry?.cancel(); settle(false); }};
      }
      const task = preload(url, true);
      return {cancel: task.cancel, promise: task.promise.then(candidate => {
        if (candidate) retire(candidate);
        return !!candidate;
      })};
    }
    const pendingCover = image => !!controllers.get(image)?.pendingCover;
    return {attach, retire, warm, setNeighbors, prepare, ready, pendingCover, flush, dispose, dirty, active};
  }
  if (typeof module !== "undefined" && module.exports) { module.exports = {createManager}; return; }
  const manager = createManager(root);
  root.galleryImageResources = {warm: manager.warm, setNeighbors: manager.setNeighbors, prepare: manager.prepare,
    ready: manager.ready, pendingCover: manager.pendingCover, tierFadeMs};
  document.addEventListener("alpine:init", () => {
    function bindImage(element, transition = true) {
      const controller = manager.attach(element, {transition});
      const adaptive = root.immichImages?.attach(element, controller);
      return {
        setSource: url => (adaptive || controller).setSource(url),
        dispose() { adaptive?.dispose(); controller.dispose(); },
      };
    }
    root.Alpine.directive("progressive-src", (element, {expression, modifiers}, {evaluateLater, effect, cleanup}) => {
      // Small icons/QR codes keep their existing layout and swap decoded pixels atomically.
      const binding = bindImage(element, !modifiers.includes("swap"));
      const evaluate = evaluateLater(expression);
      effect(() => evaluate(url => binding.setSource(url)));
      cleanup(() => binding.dispose());
    });
    root.Alpine.directive("gallery-cover", (element, {expression}, {evaluateLater, effect, cleanup}) => {
      // A collage has at most four stable slots. Keep decoded pixels and the
      // same Immich/progressive controller when metadata or a cover changes.
      const slots = [];
      const evaluate = evaluateLater(expression);
      let closing = null;
      let heldTransitions = null;
      const trim = count => {
        while (slots.length > count) {
          const slot = slots.pop();
          slot.binding.dispose();
          slot.tile.remove();
        }
      };
      const set = (image, key, value) => {
        if (!value) image.removeAttribute(key);
        else if (image.getAttribute(key) !== String(value)) image.setAttribute(key, value);
      };
      const layout = count => {
        trim(count);
        element.className = "photo-collage tiles-" + (count || 1);
      };
      effect(() => evaluate(({tiles, title, hoverPreview, hold}) => root.Alpine.mutateDom(() => {
        // Keep the actual decoded slots and the current hover geometry through
        // both halves of the flip. Pointer-out may fire as the card turns.
        if (hold && slots.length) {
          closing = null;
          if (!heldTransitions) {
            heldTransitions = slots.flatMap(({tile}) => tile.getAnimations?.() || [])
              .filter(animation => animation.transitionProperty && animation.playState === "running");
            for (const animation of heldTransitions) animation.pause();
          }
          return;
        }
        if (heldTransitions) {
          for (const animation of heldTransitions) {
            if (animation.playState === "paused") animation.play();
          }
          heldTransitions = null;
        }
        const entering = hoverPreview && tiles.length > 1 && slots.length === 1;
        const leaving = hoverPreview && tiles.length === 1 && slots.length > 1
          && slots[0].url === tiles[0].url && !document.hidden;
        closing = null;
        if (!leaving) layout(tiles.length);
        tiles.forEach((data, index) => {
          if (!slots[index]) {
            const tile = document.createElement("div");
            tile.className = "photo-collage-tile";
            const image = document.createElement("img");
            image.loading = "lazy";
            image.decoding = "async";
            tile.append(image);
            element.append(tile);
            slots.push({tile, image, binding: bindImage(image)});
          }
          const {image, binding} = slots[index];
          slots[index].url = data.url;
          image.alt = title;
          set(image, "data-thumbhash", data.thumbhash);
          set(image, "width", data.width);
          set(image, "height", data.height);
          binding.setSource(data.url);
        });
        if (!hoverPreview) {
          element.removeAttribute("data-cover-hover");
          return;
        }
        // Lay out the extra slots underneath the full-size first photo. Only
        // the card that passed the dwell timer needs a starting style flush.
        if (entering) void slots[0].tile.offsetWidth;
        set(element, "data-cover-hover", tiles.length > 1 ? "open" : "idle");
        if (!leaving) return;

        // Keep the other photos until the first has covered them. CSS can
        // reverse an interrupted transition directly from its current frame.
        const exit = slots[0].tile.getAnimations?.().find(a => a.transitionProperty === "width");
        if (!exit) return layout(1);
        closing = exit;
        const finish = () => {
          if (closing !== exit) return;
          closing = null;
          root.Alpine.mutateDom(() => layout(1));
        };
        exit.finished.then(finish, finish);
      })));
      cleanup(() => {
        element.__cancelCoverHover?.();
        closing = null;
        trim(0);
      });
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
    if (document.hidden) { manager.setNeighbors([]); manager.flush(); }
  });
  root.addEventListener("pagehide", () => {
    manager.setNeighbors([]);
    for (const controller of manager.active) controller.suspend(true);
    manager.flush();
  });
  root.addEventListener("pageshow", () => {
    if (!document.hidden) for (const controller of manager.active) controller.suspend(false);
  });
})(typeof window === "undefined" ? globalThis : window);
