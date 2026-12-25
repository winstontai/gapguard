// The week as 168 squares, with this moment in New York marked.
(function () {
  var parts = {};
  new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", hour12: false })
    .formatToParts(new Date()).forEach(function (p) { parts[p.type] = p.value; });
  var out = "";
  ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].forEach(function (day, d) {
    out += '<span class="day">' + day.toUpperCase() + "</span>";
    for (var h = 0; h < 24; h++) {
      var now = parts.weekday === day && Number(parts.hour) % 24 === h;
      // The market opens at 9:30, so that square is half and half.
      out += '<span class="hr' + (now ? " now" : d < 5 && h >= 10 && h <= 15 ? " open" : d < 5 && h === 9 ? " edge" : "") + '"></span>';
    }
  });
  out += "<span></span>";
  for (var t = 0; t < 24; t++) out += '<span class="ax">' + (t % 6 === 0 ? t : "") + "</span>";
  document.getElementById("weekgrid").innerHTML = out;
})();

// The live gaps, for a few well-known stocks.
(async function () {
  const status = document.getElementById("monStatus"), body = document.getElementById("monBody");
  const cell = (text, cls = "") => Object.assign(document.createElement("td"), { textContent: text, className: cls });
  const say = (text, cls = "") => { status.className = `mon-status lbl ${cls}`; status.lastChild.textContent = text; };
  const message = (text) => { const td = cell(text, "wait"); td.colSpan = 4; body.replaceChildren(document.createElement("tr")); body.firstChild.append(td); };
  try {
    const res = await fetch("/api/gaps");
    if (!res.ok) throw new Error(String(res.status));
    const { open, gaps } = await res.json();
    say(open ? "Market open: compared with the last close" : "Market closed: moved since the last close", open ? "is-open" : "is-shut");
    if (!gaps.length) return message("No prices came back just now. Reload the page to try again.");
    body.replaceChildren(...gaps.map((g) => {
      const row = document.createElement("tr");
      row.append(cell(g.ticker), cell(`$${g.close.toFixed(2)}`), cell(`$${g.live.toFixed(2)}`), cell(`${g.gapPct < 0 ? "−" : "+"}${Math.abs(g.gapPct).toFixed(2)}%`, g.gapPct < 0 ? "neg" : "pos"));
      return row;
    }));
    document.getElementById("monMeta").textContent = `Closing prices from ${gaps[0].closeDate}. Largest moves first.`;
  } catch {
    say("Live prices unavailable");
    message("The prices can't be reached right now. Reload the page to try again.");
  }
})();
