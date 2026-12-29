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

  const ringSize = 640;
  const waveDuration = 390;
  let texture;

  function ringPattern() {
    const canvas = document.createElement("canvas");
    const size = canvas.width = canvas.height = ringSize;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const image = ctx.createImageData(size, size);
    const pixels = new Uint32Array(image.data.buffer);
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
    // Keep the centre stationary. Travelling angular waves deform the
    // crest independently of its outward scale. Trigonometry is confined
    // to a narrow angular lookup table while the transition is running.
    const angles = new Uint16Array(pixels.length);
    const radii = new Uint16Array(pixels.length);
    const profile = new Float32Array(1024);
    const dispersion = new Float32Array(profile.length);
    const fringe = new Float32Array(profile.length);
    const centre = .79 * .79 * colors.length;
    for (let y = 0, i = 0; y < size; y++) {
      const dy = (y + .5) * 2 / size - 1;
      for (let x = 0; x < size; x++, i++) {
        const dx = (x + .5) * 2 / size - 1;
        radii[i] = (dx * dx + dy * dy) * colors.length;
        angles[i] = Math.floor((Math.atan2(dy, dx) / tau + .5) * profile.length) % profile.length;
      }
    }
    function shape(progress, elapsed, texture) {
      // Keep the launch circular. Use elapsed time, not eased distance,
      // so live, scrubbed and reconstructed dot crossings share one envelope.
      const t = Math.max(0, Math.min(1, (elapsed - .12) / .66));
      const strength = t * t * (3 - 2 * t);
      const phase = progress * tau;
      for (let i = 0; i < profile.length; i++) {
        const a = i * tau / profile.length;
        profile[i] = 1 + strength * (.063 * Math.sin(4 * a - phase) +
          .034 * Math.sin(7 * a + 1.35 * phase) + .014 * Math.cos(11 * a - 1.7 * phase));
        if (!texture) continue;
        // Independently stretch the inside of the band and shift its
        // optical phase. Keep both perturbations local to the spectrum.
        dispersion[i] = strength * (.16 * Math.sin(9 * a + 1.6 * phase) + .09 * Math.cos(17 * a - phase));
        fringe[i] = strength * (44 * Math.sin(13 * a - 1.3 * phase) + 22 * Math.sin(23 * a + 1.9 * phase));
      }
    }
    function paint(progress, elapsed) {
      shape(progress, elapsed, true);
      for (let i = 0; i < pixels.length; i++) {
        const angle = angles[i];
        let k = radii[i] * profile[angle];
        const offset = k - centre;
        const weight = 1 - Math.abs(offset) / 600;
        if (weight > 0) k += weight * (fringe[angle] + offset * dispersion[angle]);
        pixels[i] = k < colors.length ? colors[Math.floor(k)] : 0;
      }
      ctx.putImageData(image, 0, 0);
    }

    // Keep both bitmaps independent of the gallery's canvas and image rules.
    const layer = document.createElement("span");
    layer.attachShadow({ mode: "open" }).appendChild(canvas);
    layer.style.width = layer.style.height = size + "px";
    // Store the time each screen-space dot was crossed. Its ink stays
    // behind the moving spectrum and decays in place, even as the ring warps.
    const screen = document.createElement("span");
    const dots = document.createElement("canvas");
    const ink = dots.getContext("2d");
    screen.attachShadow({ mode: "open" }).appendChild(dots);
    screen.className = "rc-sweep-halftone";
    layer.screen = screen;
    layer.follow = (motion, box, point, start, end) => {
      const density = Math.min(window.devicePixelRatio || 1, 2, 1920 / box.width, 1200 / box.height);
      dots.width = Math.max(1, Math.round(box.width * density));
      dots.height = Math.max(1, Math.round(box.height * density));
      dots.style.width = dots.style.height = "100%";
      screen.hidden = false;
      const cx = point.x - box.left, cy = point.y - box.top;
      const pitch = Math.max(7, box.width / 235, box.height / 165);
      const columns = Math.ceil(box.width / pitch);
      const count = columns * Math.ceil(box.height / pitch);
      const angleAt = new Uint16Array(count);
      const distanceAt = new Float32Array(count);
      const crossed = new Float32Array(count).fill(-1);
      for (let i = 0; i < count; i++) {
        const row = Math.floor(i / columns);
        const dx = (i % columns + (row % 2 ? .75 : .25)) * pitch - cx;
        const dy = (row + .5) * pitch - cy;
        angleAt[i] = Math.floor((Math.atan2(dy, dx) / tau + .5) * profile.length) % profile.length;
        distanceAt[i] = dx * dx + dy * dy;
      }
      let previousTime = 0, previousEdge = 0;
      const previousProfile = new Float32Array(profile.length).fill(1);
      // Reconstruct crossings on a shared clock, including seeks and dropped
      // frames. Only the final sample needs a full interference bitmap.
      function advance(now, progress) {
        const edge = ((start + (end - start) * progress) * .72) ** 2;
        for (let i = 0; i < count; i++) {
          if (crossed[i] >= 0) continue;
          const angle = angleAt[i];
          const after = edge - distanceAt[i] * profile[angle];
          if (after < 0) continue;
          const before = Math.max(0, distanceAt[i] * previousProfile[angle] - previousEdge);
          crossed[i] = previousTime + (now - previousTime) * before / (before + after || 1);
        }
        previousTime = now;
        previousEdge = edge;
        previousProfile.set(profile);
      }
      function halftone(now) {
        if (!ink) return;
        ink.setTransform(density, 0, 0, density, 0, 0);
        ink.clearRect(0, 0, box.width, box.height);
        ink.fillStyle = "rgba(47,51,67,.48)";
        ink.beginPath();
        for (let i = 0; i < count; i++) {
          if (crossed[i] < 0) continue;
          const age = now - crossed[i];
          if (age >= 120) continue;
          const row = Math.floor(i / columns);
          const x = (i % columns + (row % 2 ? .75 : .25)) * pitch;
          const y = (row + .5) * pitch;
          const r = 1.85 * Math.min(1, (age + 4) / 20) * (1 - age / 120);
          if (r < .25) continue;
          ink.moveTo(x + r, y);
          ink.arc(x, y, r, 0, tau);
        }
        ink.fill();
      }
      return progress => {
        const now = motion.currentTime;
        while (previousTime + 10 < now) {
          const time = previousTime + 10;
          const t = time / waveDuration;
          // Quadratic equivalent of the outward WAAPI easing.
          const distance = t * (.6 + .4 * t);
          shape(distance, t, false);
          advance(time, distance);
        }
        paint(progress, now / waveDuration);
        advance(now, progress);
        halftone(now);
      };
    };
    return layer;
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

  function switchFrom(surface, event = origin, view) {
    const opacity = active ? Number(getComputedStyle(active.layer).opacity) : 0;
    clear();
    if (!allowed() || !surface?.isConnected || !surface.animate) return;
    // Clip to the visible workspace, never the entire virtual scroll height.
    const area = surface.getBoundingClientRect();
    const left = Math.max(0, area.left);
    const right = Math.min(document.documentElement.clientWidth, area.right);
    const toolbar = surface.querySelector(view === "gallery" ? ".gallery-heading"
      : view === "recent-updates" ? ".recent-updates-view .page-toolbar" : ".duplicate-view .page-toolbar");
    const filters = view === "gallery" && surface.querySelector(".time-filter-panel");
    const top = Math.max(0, area.top, surface.previousElementSibling?.getBoundingClientRect().bottom || 0,
      toolbar?.getBoundingClientRect().bottom || 0, filters ? filters.getBoundingClientRect().bottom : 0);
    const bottom = window.innerHeight;
    const box = {left, top, right, bottom, width: right - left, height: bottom - top};
    if (box.width < 1 || box.height < 1) return;
    const point = event && event.detail !== 0 && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
      ? {x: event.clientX, y: event.clientY} : {x: left + box.width / 2, y: top + box.height / 2};
    const layer = document.createElement("div");
    layer.className = "rc-sweep-reflection";
    layer.setAttribute("aria-hidden", "true");
    Object.assign(layer.style, {left: left + "px", top: top + "px",
      width: box.width + "px", height: box.height + "px"});
    const band = texture ||= ringPattern();
    if (!band) return;
    band.className = "rc-sweep-band";
    band.style.left = point.x - left - ringSize / 2 + "px";
    band.style.top = point.y - top - ringSize / 2 + "px";
    layer.append(band, band.screen);
    document.body.append(layer);
    const gap = Math.hypot(Math.max(0, left - point.x, point.x - right),
      Math.max(0, top - point.y, point.y - bottom));
    const radius = Math.hypot(Math.max(Math.abs(point.x - left), Math.abs(right - point.x)),
      Math.max(Math.abs(point.y - top), Math.abs(bottom - point.y)));
    const start = (gap + 12) / .79;
    const end = Math.max(radius * 1.52, start + 1);
    const scale = extent => "scale(" + (extent * 2 / ringSize) + ")";
    const motion = band.animate([{transform: scale(start)}, {transform: scale(end)}],
      {duration: waveDuration, easing: "cubic-bezier(.3333,.20,.6667,.5333)", fill: "both"});
    const intro = layer.animate([{opacity}, {opacity: 1}], {duration: 18, easing: "ease-out"});
    const paint = band.follow(motion, box, point, start, end);
    let frame, exit, readyFrame, requested = false;
    function stopWave() {
      cancelAnimationFrame(frame);
      motion.cancel();
      band.remove();
      band.screen.remove();
    }
    function cancel() {
      if (active?.layer !== layer) return;
      active = null;
      cancelAnimationFrame(readyFrame);
      stopWave();
      intro.cancel();
      exit?.cancel();
      layer.remove();
    }
    function tick() {
      if (!surface.isConnected || !allowed()) return cancel();
      const progress = motion.effect.getComputedTiming().progress;
      if (progress == null || progress >= 1) return stopWave();
      paint(progress);
      frame = requestAnimationFrame(tick);
    }
    active = {layer, view, cancel};
    tick();
    // The wave runs once. On a slow read only the opaque grid stays behind.
    // Wait for an opaque paint and the list commit before revealing any cards.
    return function reveal() {
      if (requested || active?.layer !== layer) return;
      requested = true;
      const release = () => {
        if (active?.layer !== layer) return;
        const elapsed = motion.currentTime ?? waveDuration;
        exit = layer.animate([
          {opacity: 1}, {opacity: 1, offset: .25, easing: "cubic-bezier(.3333,0,.6667,.3333)"},
          {opacity: 0},
        ], {duration: Math.max(110, waveDuration - elapsed), fill: "both"});
        exit.finished.then(cancel, cancel);
      };
      intro.finished.then(() => {
        if (active?.layer === layer) readyFrame = requestAnimationFrame(() => {
          readyFrame = requestAnimationFrame(release);
        });
      }, cancel);
    };
  }

  for (const query of preferences) query.addEventListener?.("change", clear);
  document.addEventListener("visibilitychange", clear);
  window.addEventListener("resize", clear);
  window.addEventListener("pagehide", () => { clear(); texture = null; });
  window.RCSweep = Object.freeze({
    switchFrom, clear,
    retainView: view => { if (active && active.view !== view) clear(); },
  });
})();
