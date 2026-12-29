/*
 * RC UI 2.9 Liquid Glass switch sweep, adapted from
 * JDui/RC-UI-Style-Skill, skills/rc-ui-style/assets/rc-effects-boot.js
 * and Wechat-C's selkies-aggregate.js (JDui/wechat-selkies).
 *
 * MIT License
 *
 * Copyright (c) 2025 Nick007
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
(() => {
  "use strict";
  const preferences = ["prefers-reduced-motion: reduce", "prefers-reduced-transparency: reduce",
    "forced-colors: active"].map(rule => matchMedia("(" + rule + ")"));
  let active = null;
  function allowed() {
    return !document.hidden && document.documentElement.dataset.performanceMode !== "low"
      && !preferences.some(query => query.matches);
  }

  const ringSize = 384;
  const waveDuration = 390;
  const waveTiming = {duration: waveDuration, easing: "cubic-bezier(.3333,.20,.6667,.5333)", fill: "both"};
  let texture;

  // Pre-bake the launch and dispersed crest once. The compositor can advance
  // the entire switch even while Alpine is diffing cards or images decode.
  function ringPattern() {
    const band = document.createElement("span");
    band.className = "rc-sweep-band";
    const plain = document.createElement("canvas");
    const warped = document.createElement("canvas");
    for (const canvas of [plain, warped]) canvas.width = canvas.height = ringSize;
    const first = plain.getContext("2d"), last = warped.getContext("2d");
    if (!first || !last) return null;
    const launch = first.createImageData(ringSize, ringSize);
    const crest = last.createImageData(ringSize, ringSize);
    const circle = new Uint32Array(launch.data.buffer);
    const pixels = new Uint32Array(crest.data.buffer);
    const ramp = new Uint8ClampedArray(4096 * 4);
    const colors = new Uint32Array(ramp.buffer);
    const tau = 2 * Math.PI;
    // White-light interference sampled at red, green and blue wavelengths.
    // Keep the first amber/violet/blue transition and let the next order
    // lose contrast in the grey highlight, without adding a second ripple.
    const wavelengths = [625, 535, 455];
    for (let i = 0; i < colors.length; i++) {
      const distance = (Math.sqrt(i / colors.length) - .79) / 2.2;
      const trough = Math.exp(-((distance + .038) ** 2) / .0026);
      const crest = Math.exp(-((distance - .016) ** 2) / .00088);
      const gray = 207 - 83 * trough + 43 * crest;
      const order = 1.24 + 21 * distance;
      const contrast = 73 * Math.exp(-(((distance + .006) / .032) ** 2));
      for (let c = 0; c < 3; c++) {
        ramp[i * 4 + c] = gray - contrast * Math.cos(tau * order * 550 / wavelengths[c]);
      }
      ramp[i * 4 + 3] = 146 * trough + 206 * crest;
    }
    const profile = new Float32Array(1024);
    const dispersion = new Float32Array(profile.length);
    const fringe = new Float32Array(profile.length);
    const centre = .79 * .79 * colors.length;
    for (let i = 0; i < profile.length; i++) {
      const a = i * tau / profile.length;
      profile[i] = 1 + .063 * Math.sin(4 * a) + .034 * Math.sin(7 * a) + .014 * Math.cos(11 * a);
      dispersion[i] = .16 * Math.sin(9 * a) + .09 * Math.cos(17 * a);
      fringe[i] = 44 * Math.sin(13 * a) + 22 * Math.sin(23 * a);
    }
    for (let y = 0, i = 0; y < ringSize; y++) {
      const dy = (y + .5) * 2 / ringSize - 1;
      for (let x = 0; x < ringSize; x++, i++) {
        const dx = (x + .5) * 2 / ringSize - 1;
        const radius = (dx * dx + dy * dy) * colors.length;
        if (radius < 800 || radius > 4400) continue;
        circle[i] = colors[Math.floor(radius)];
        const angle = Math.floor((Math.atan2(dy, dx) / tau + .5) * profile.length) % profile.length;
        let k = radius * profile[angle];
        const offset = k - centre;
        const weight = 1 - Math.abs(offset) / 600;
        if (weight > 0) k += weight * (fringe[angle] + offset * dispersion[angle]);
        pixels[i] = k < colors.length ? colors[Math.floor(k)] : 0;
      }
    }
    first.putImageData(launch, 0, 0);
    last.putImageData(crest, 0, 0);
    band.append(plain, warped);
    return {band, plain, warped};
  }

  function warm() {
    if (allowed()) texture ||= ringPattern();
  }
  if (window.requestIdleCallback) window.requestIdleCallback(warm, {timeout: 1500});
  else setTimeout(warm, 200);

  function startWave(layer, box, point) {
    const {left, top, right, bottom} = box;
    const {band, plain, warped} = texture || {};
    if (!band) {
      // A cold first click must not pay for texture generation.
      setTimeout(warm, waveDuration);
    }
    const ring = band || document.createElement("span");
    if (!band) ring.className = "rc-sweep-band rc-sweep-launch";
    const screen = document.createElement("span");
    screen.className = "rc-sweep-halftone";
    const trail = document.createElement("span");
    trail.className = "rc-sweep-trail";
    screen.append(trail);
    for (const node of [ring, trail]) {
      node.style.width = node.style.height = ringSize + "px";
    }
    layer.append(screen, ring);
    const gap = Math.hypot(Math.max(0, left - point.x, point.x - right),
      Math.max(0, top - point.y, point.y - bottom));
    const radius = Math.hypot(Math.max(Math.abs(point.x - left), Math.abs(right - point.x)),
      Math.max(Math.abs(point.y - top), Math.abs(bottom - point.y)));
    const start = (gap + 12) / .79;
    const end = Math.max(radius * 1.52, start + 1);
    const scale = extent => "scale(" + (extent * 2 / ringSize) + ")";
    const outward = [{transform: scale(start)}, {transform: scale(end)}];
    const motion = ring.animate(outward, waveTiming);
    const effects = [motion, trail.animate(outward, waveTiming)];
    if (band) {
      const blend = {duration: waveDuration * .66, delay: waveDuration * .12, easing: "ease-in-out", fill: "both"};
      effects.push(plain.animate([{opacity: 1}, {opacity: 0}], blend),
        warped.animate([{opacity: 0}, {opacity: 1}], blend),
        warped.animate([{transform: "rotate(-24deg)"}, {transform: "rotate(20deg)"}], waveTiming));
    }
    function stop() {
      motion.onfinish = null;
      for (const effect of effects) effect.cancel();
      ring.remove();
      screen.remove();
    }
    motion.onfinish = stop;
    return stop;
  }

  // A delegated listener only remembers the origin for the current action.
  // Hover, focus and arbitrary clicks never start an animation.
  let origin = null;
  function remember(event) {
    const point = event.changedTouches?.[0] || event;
    origin = event.type === "keydown" || (event.type === "click" && !event.detail)
      ? null : {clientX: point.clientX, clientY: point.clientY};
    const saved = origin;
    if (saved) setTimeout(() => { if (origin === saved) origin = null; }, 0);
  }
  for (const type of ["click", "keydown", "touchend", "pointerup"]) {
    document.addEventListener(type, remember, {capture: true, passive: true});
  }

  function clear() {
    active?.cancel();
  }

  function viewport(surface, view) {
    const area = surface.getBoundingClientRect();
    const left = Math.max(0, area.left);
    const right = Math.min(document.documentElement.clientWidth, area.right);
    const toolbar = surface.querySelector(view === "gallery" ? ".gallery-heading"
      : view === "recent-updates" ? ".recent-updates-view .page-toolbar" : ".duplicate-view .page-toolbar");
    const filters = view === "gallery" && surface.querySelector(".time-filter-panel");
    const top = Math.max(0, area.top, surface.previousElementSibling?.getBoundingClientRect().bottom || 0,
      toolbar?.getBoundingClientRect().bottom || 0, filters ? filters.getBoundingClientRect().bottom : 0);
    const bottom = window.innerHeight;
    return {left, top, right, bottom, width: right - left, height: bottom - top};
  }

  function switchFrom(surface, event = origin, view) {
    clear();
    if (!allowed() || !surface?.isConnected || !surface.animate) return;
    const pane = surface.querySelector(view === "gallery" ? ".gallery-stage"
      : view === "recent-updates" ? ".recent-updates-view" : ".duplicate-view");
    if (!pane) return;
    let box = viewport(surface, view);
    if (box.width < 1 || box.height < 1) return;
    const point = event && event.detail !== 0 && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
      ? {x: event.clientX, y: event.clientY} : {x: box.left + box.width / 2, y: box.top + box.height / 2};
    const layer = document.createElement("div");
    layer.className = "rc-sweep-reflection";
    layer.setAttribute("aria-hidden", "true");
    function position() {
      const {left, top, width, height} = box;
      // Mounting a toolbar can move the clip. Anchor the wave to the
      // original pointer coordinates even when the clip changes.
      layer.style.setProperty("--wave-left", point.x - left - ringSize / 2 + "px");
      layer.style.setProperty("--wave-top", point.y - top - ringSize / 2 + "px");
      Object.assign(layer.style, {left: left + "px", top: top + "px",
        width: width + "px", height: height + "px",
        backgroundSize: document.documentElement.clientWidth + "px " + window.innerHeight + "px",
        backgroundPosition: -left + "px " + -top + "px"});
    }
    position();
    // Cover on the very first paint, before the data callback can mutate the
    // DOM. Hidden cards keep their measured boxes and continue loading.
    surface.dataset.sweep = "covered";
    document.body.append(layer);
    const started = performance.now();
    const stopWave = startWave(layer, box, point);
    let frame = 0, timeout = 0, exit, committed = false;
    const pending = new Set();
    const changes = new MutationObserver(() => {
      // A keyed replacement or the second pass of a recent-updates row can
      // retire pending images. Never wait on a detached tile.
      schedule();
    });
    function schedule() {
      if (!frame) frame = requestAnimationFrame(check);
    }
    function settled(event) {
      if (pending.delete(event.target) && !pending.size) schedule();
    }
    function check() {
      frame = 0;
      if (!pane.isConnected || !allowed()) return cancel();
      if (committed && view === "gallery" && pane.querySelector('.gallery-main[aria-busy="true"]')) return;
      box = viewport(surface, view);
      if (box.width < 1 || box.height < 1) return cancel();
      position();
      if (!committed) return;
      pending.clear();
      // Wait for the actual mounted decodes. ThumbHash, an old src on a
      // reused node, and JSON completion are not first-frame readiness.
      const needsImage = window.galleryImageResources?.pendingCover;
      if (needsImage) {
        for (const image of pane.querySelectorAll(".photo-collage img[data-progressive-image]")) {
          if (!needsImage(image)) continue;
          const rect = image.getBoundingClientRect();
          if (rect.width && rect.height && rect.bottom > box.top && rect.top < box.bottom
              && rect.right > box.left && rect.left < box.right) pending.add(image);
        }
      }
      if (!pending.size) reveal();
    }
    function uncover() {
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
      changes.disconnect();
      pending.clear();
      pane.removeEventListener("progressive-ready", settled, true);
      pane.removeEventListener("progressive-error", settled, true);
      window.removeEventListener("scroll", schedule);
      if (surface.dataset.sweep === "covered") {
        surface.dataset.sweep = "revealing";
        queueMicrotask(() => {
          if (!active || active.layer === layer) document.dispatchEvent(new Event("gallery-uncovered"));
        });
      }
    }
    function cancel() {
      if (active?.layer !== layer) return;
      active = null;
      uncover();
      delete surface.dataset.sweep;
      stopWave();
      exit?.cancel();
      layer.remove();
    }
    function reveal() {
      if (active?.layer !== layer || exit) return;
      uncover();
      // Keep a fully opaque interval for the first paint underneath. On a
      // slow batch only the paper remains, and the wave is never replayed.
      const elapsed = performance.now() - started;
      exit = layer.animate([
        {opacity: 1}, {opacity: 1, offset: .25, easing: "cubic-bezier(.3333,0,.6667,.3333)"},
        {opacity: 0},
      ], {duration: Math.max(150, waveDuration - elapsed), fill: "both"});
      exit.finished.then(cancel, cancel);
    }
    active = {layer, surface, view, cancel};
    schedule(); // The target toolbar may be mounted by Alpine on this turn.
    window.addEventListener("scroll", schedule, {passive: true});
    return function listCommitted() {
      if (committed || active?.layer !== layer) return;
      committed = true;
      pane.addEventListener("progressive-ready", settled, true);
      pane.addEventListener("progressive-error", settled, true);
      changes.observe(pane, {subtree: true, childList: true, attributeFilter: ["aria-busy"]});
      // Match the image loader's timeout, including a safety exit for a
      // browser that never delivered its intersection or decode callback.
      timeout = setTimeout(reveal, 8000);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(check);
      });
    };
  }

  for (const query of preferences) query.addEventListener?.("change", clear);
  document.addEventListener("visibilitychange", clear);
  window.addEventListener("resize", clear);
  window.addEventListener("pagehide", () => { clear(); texture = null; });
  window.RCSweep = Object.freeze({
    switchFrom, clear,
    covers: node => !!node && active?.surface.dataset.sweep === "covered" && active.surface.contains(node),
    retainView: view => { if (active && active.view !== view) clear(); },
  });
})();
