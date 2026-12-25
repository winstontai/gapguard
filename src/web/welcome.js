// The introduction's ring. Scrolling zooms it from one week into one night, then plays that night: `at` counts
// the sections passed, so 0 is the headline, 3 the middle of the night and 5 the slider.
(() => {
  const $ = (id) => document.getElementById(id);
  const ring = $("ring"), stage = ring.parentElement, sections = [...document.querySelectorAll(".step")];
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
  const smooth = (x) => { const t = clamp(x); return t * t * (3 - 2 * t); };

  /** Hours count from Monday midnight. The night shown runs from Tuesday's close to Wednesday's opening. */
  const MIDNIGHT = 48, CLOSE = 40, OPEN = 57.5, OUTER = 262, BASE = 200;
  const HOLDING = 2000, HEDGE = 1000, COST = 1;
  /** Where the night has got to at each point of the scroll. */
  const TIMES = [[0, 36], [1, 36.5], [2, 38], [2.4, 39.8], [2.55, 40], [3, 47], [3.85, OPEN]];

  const shape = (color, width, more = "") => `<path fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" ${more}/>`;
  $("dial").innerHTML = `<circle r="${OUTER}" fill="none" stroke="#232a36" stroke-width="16"/>
    <g id="hours">${shape("#a4c4f4", 16).repeat(5)}</g>
    <g id="days">${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => `<text>${d}</text>`).join("")}</g>
    <g id="night"><text y="${OUTER - 32}">Market open</text>${shape("#3b4656", 1.5, 'id="base" stroke-dasharray="1 7"')}
      <path id="stockFill" fill-opacity=".13"/><path id="hedgeFill" fill-opacity=".13"/>${shape("", 4, 'id="stockLine"')}${shape("", 4, 'id="hedgeLine"')}</g>
    <circle id="dot" r="10" fill="#fff" stroke="#10141b" stroke-width="5"/>`;
  const hours = [...$("hours").children], days = [...$("days").children];

  const point = (deg, r) => { const a = (deg * Math.PI) / 180; return `${(r * Math.sin(a)).toFixed(1)} ${(-r * Math.cos(a)).toFixed(1)}`; };
  const arc = (from, to, r) => `M${point(from, r)}A${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${point(to, r)}`;
  const nightAngle = (hour) => (hour - MIDNIGHT) * 15;

  let move = -5;
  /** How far the stock has moved, in percent, a share `t` of the way through the night. A made-up path that ends at `move`. */
  const moved = (t) => move * t ** 1.4 + Math.sin(Math.PI * t) * (0.9 * Math.sin(9 * t) + 0.5 * Math.sin(24 * t + 1) + 0.25 * Math.sin(53 * t));
  const dollars = (n) => `${Math.round(n) < 0 ? "−" : Math.round(n) > 0 ? "+" : ""}$${Math.abs(Math.round(n))}`;
  const tone = (n) => (Math.round(n) < 0 ? "loss" : Math.round(n) > 0 ? "gain" : "");
  const put = (el, text, cls) => { if (el.textContent !== text) el.textContent = text; if (cls !== undefined) el.className = cls; };

  function timeOf(hour) {
    const minutes = (Math.round(hour * 12) * 5) % 1440, h = Math.floor(minutes / 60);
    return `${h % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"} in New York`;
  }

  function trace(line, fill, part, perPercent, color) {
    const n = Math.max(2, Math.ceil(part * 140)), points = [];
    for (let i = 0; i <= n; i++) { const t = (part * i) / n; points.push(point(nightAngle(CLOSE + t * (OPEN - CLOSE)), BASE + perPercent * moved(t))); }
    const end = nightAngle(CLOSE + part * (OPEN - CLOSE)), d = `M${points.join("L")}`;
    line.setAttribute("d", d); line.setAttribute("stroke", color);
    fill.setAttribute("d", `${d}L${point(end, BASE)}A${BASE} ${BASE} 0 ${end - nightAngle(CLOSE) > 180 ? 1 : 0} 0 ${point(nightAngle(CLOSE), BASE)}Z`); fill.setAttribute("fill", color);
  }

  /** `drawn` runs from 0 to 1 once, while the ring first appears. */
  function draw(at, drawn) {
    const zoom = smooth(at), span = 168 * (24 / 168) ** zoom, angle = (hour) => ((hour - MIDNIGHT) * 360) / span;
    const cap = ((8 / OUTER) * 180) / Math.PI;
    hours.forEach((path, i) => {
      const from = Math.max(angle(i * 24 + 9.5), -180), to = Math.min(angle(i * 24 + 16), 180);
      // The rounded ends reach past the line, so it is drawn that much shorter to stay to scale.
      const a = from + (from > -180 ? cap : 0), b = to - (to < 180 ? cap : 0);
      path.style.display = b > a ? "" : "none";
      if (b > a) path.setAttribute("d", arc(a, a + (b - a) * Math.max(drawn, 0.02), OUTER));
    });
    // The week starts on Monday, so what is before it on the ring is the weekend at its end.
    days.forEach((text, i) => {
      const noon = i * 24 + 12.75, [x, y] = point(angle(noon > MIDNIGHT + 84 ? noon - 168 : noon), OUTER - 30).split(" ");
      text.setAttribute("x", x); text.setAttribute("y", y);
    });
    $("days").style.opacity = drawn * clamp(1 - at * 4);
    $("hours").style.rotate = `${(1 - drawn) * -50}deg`;

    const k = TIMES.findIndex(([s]) => s > at), [s0, h0] = TIMES[k < 0 ? TIMES.length - 1 : Math.max(0, k - 1)], [s1, h1] = TIMES[k < 0 ? TIMES.length - 1 : k];
    const hour = s1 > s0 ? h0 + ((h1 - h0) * (at - s0)) / (s1 - s0) : h0;
    const part = clamp((hour - CLOSE) / (OPEN - CLOSE)), [x, y] = point(nightAngle(hour), OUTER).split(" ");
    $("dot").setAttribute("cx", x); $("dot").setAttribute("cy", y); $("dot").style.opacity = clamp(at * 4 - 2.8);
    $("night").style.opacity = clamp(at * 4 - 2.8);
    trace($("stockLine"), $("stockFill"), part, 6, move < 0 ? "#f0958a" : "#7fd6ab");
    trace($("hedgeLine"), $("hedgeFill"), part, -3, move < 0 ? "#7fd6ab" : "#f0958a");
    for (const id of ["stockLine", "stockFill", "hedgeLine", "hedgeFill"]) $(id).style.opacity = part > 0 ? 1 : 0;

    const face = at < 0.72 ? "" : at < 1.5 ? "look" : at < 2.45 ? "ask" : at < 3.85 ? "night" : "open";
    const percent = moved(part), stock = (HOLDING * percent) / 100, hedge = (-HEDGE * percent) / 100 - COST;
    for (const el of ring.querySelectorAll(".face")) {
      el.classList.toggle("on", el.dataset.face === face);
      if (el.dataset.face !== face) continue;
      put(el.querySelector("[data-time]"), timeOf(hour));
      const sum = el.querySelector("[data-sum]");
      if (sum) put(sum, dollars(stock + hedge), tone(stock + hedge));
      if (face === "night") put(el.querySelector("[data-parts]"), `Stock ${dollars(stock)}, hedge ${dollars(hedge)}`);
      if (face === "open") put(el.querySelector("[data-instead]"), `instead of ${dollars(stock)}`);
    }

    const wide = innerWidth > 900, size = ring.offsetWidth, high = stage.offsetHeight;
    const scale = 1 - zoom * (1 - (wide ? 0.92 : Math.min(0.96, (high * 0.43) / size)));
    const top = 58 + (size * scale) / 2;
    ring.style.transform = wide ? `translateX(${zoom * Math.min(innerWidth * 0.2, 270)}px) scale(${scale})` : `translateY(${zoom * (top - high / 2)}px) scale(${scale})`;
    stage.style.setProperty("--k", zoom); stage.style.setProperty("--foot", `${top + (size * scale) / 2}px`);
  }
  $("base").setAttribute("d", arc(nightAngle(CLOSE), nightAngle(OPEN), BASE));

  /** The scroll position, in sections. */
  function target() {
    const eye = innerHeight / 2;
    const middles = sections.map((s) => { const r = s.getBoundingClientRect(); return r.top + r.height / 2 - eye; });
    const next = middles.findIndex((m) => m > 0);
    if (next < 0) return sections.length - 1;
    return next === 0 ? 0 : next - middles[next] / (middles[next] - middles[next - 1]);
  }

  // The ring eases after the scroll instead of jumping with each notch of a mouse wheel.
  let at = target(), started = 0, waiting = 0, last = 0;
  function frame(now) {
    waiting = 0;
    started ||= now;
    const goal = target(), drawn = still ? 1 : 1 - (1 - clamp((now - started) / 1500)) ** 3;
    at = still || Math.abs(goal - at) < 0.0005 ? goal : at + (goal - at) * (1 - Math.exp(-Math.min(now - (last || now), 50) / 110));
    last = now;
    draw(at, drawn);
    if (drawn < 1 || at !== goal) wake(); else last = 0;
  }
  function wake() { waiting ||= requestAnimationFrame(frame); }
  addEventListener("scroll", wake, { passive: true });
  addEventListener("resize", wake);

  $("move").addEventListener("input", () => {
    move = Number($("move").value);
    const stock = (HOLDING * move) / 100, hedge = (-HEDGE * move) / 100 - COST;
    const words = move ? `${Math.abs(move)}% ${move < 0 ? "lower" : "higher"}` : "where it closed";
    put($("moveOut"), words); $("move").setAttribute("aria-valuetext", words);
    put($("stockOut"), dollars(stock), tone(stock)); put($("hedgeOut"), dollars(hedge), tone(hedge)); put($("sumOut"), dollars(stock + hedge), tone(stock + hedge));
    wake();
  });
  $("move").value = move;
  $("move").setAttribute("aria-valuetext", "5% lower");
  wake();
})();
