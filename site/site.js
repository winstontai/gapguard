// The public page's script: the week dial, and the live gap table.
// The week dial: five 6.5-hour openings in 168 hours, and a marker for this moment in New York. Monday starts at the top.
(function () {
  var C = 280;
  function at(hour, r) { var a = (hour / 168) * 2 * Math.PI; return (C + r * Math.sin(a)).toFixed(1) + " " + (C - r * Math.cos(a)).toFixed(1); }
  function arc(from, to, r) { return "M" + at(from, r) + "A" + r + " " + r + " 0 " + (to - from > 84 ? 1 : 0) + " 1 " + at(to, r); }
  function line(hour, r1, r2, color, width) { return '<path d="M' + at(hour, r1) + "L" + at(hour, r2) + '" stroke="' + color + '" stroke-width="' + width + '"/>'; }
  var html = '<g fill="none"><circle cx="280" cy="280" r="205" stroke="#0d3a4f" stroke-width="34"/><circle cx="280" cy="280" r="160" stroke="#174b60"/>';
  for (var h = 0; h < 168; h += 3) html += line(h, 232, h % 24 ? 238 : 250, h % 24 ? "#2b8aa6" : "#6fe7ff", h % 24 ? 1.5 : 2.5);
  for (var d = 0; d < 5; d++) html += '<path class="open" d="' + arc(d * 24 + 9.5, d * 24 + 16, 205) + '" stroke-width="34"/>';
  html += "</g>";
  ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].forEach(function (name, i) {
    var p = at(i * 24 + 12, 264).split(" ");
    html += '<text x="' + p[0] + '" y="' + p[1] + '">' + name + "</text>";
  });
  var parts = {};
  new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false })
    .formatToParts(new Date()).forEach(function (p) { parts[p.type] = p.value; });
  var now = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(parts.weekday) * 24 + (Number(parts.hour) % 24) + Number(parts.minute) / 60;
  var label = at(now, 146).split(" ");
  html += '<g class="now">' + line(now, 178, 232, "#fff", 4) + "</g>" + '<text x="' + label[0] + '" y="' + label[1] + '" style="fill:#fff">Now</text>';
  document.getElementById("dial").innerHTML = html;
})();

// Live gap monitor. Closes come from the committed data file (Yahoo blocks browser
// origins, so CI fetches them); prices come straight from Jupiter, which allows
// cross-origin reads. Static hosting only - nothing here signs or holds anything.
(function () {
  var JUPITER = "https://api.jup.ag/price/v3";
  var statusEl = document.getElementById("monStatus");
  var bodyEl = document.getElementById("monBody");
  var metaEl = document.getElementById("monMeta");

  function setStatus(text, cls) {
    statusEl.className = "status" + (cls ? " " + cls : "");
    statusEl.lastChild.textContent = text;
  }

  function message(text) {
    bodyEl.replaceChildren();
    var tr = document.createElement("tr");
    var td = document.createElement("td");
    td.className = "wait";
    td.colSpan = 4;
    td.textContent = text;
    tr.appendChild(td);
    bodyEl.appendChild(tr);
  }

  function etNow(d) {
    var parts = {};
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false
    }).formatToParts(d).forEach(function (p) { parts[p.type] = p.value; });
    return {
      date: parts.year + "-" + parts.month + "-" + parts.day,
      mins: parseInt(parts.hour, 10) * 60 + parseInt(parts.minute, 10)
    };
  }

  // NYSE shuts at 13:00 ET on July 3, the day after Thanksgiving and Christmas Eve.
  // Only consulted for dates already known to be trading days.
  function closeMins(date) {
    var md = date.slice(5);
    var dayAfterThanksgiving = md >= "11-23" && md <= "11-29" &&
      new Date(date + "T12:00:00Z").getUTCDay() === 5;
    return md === "07-03" || md === "12-24" || dayAfterThanksgiving ? 780 : 960;
  }

  // The closes refresh every trading day, so the longest normal wait is a holiday
  // weekend. Older than this and a "gap" would really be days of ordinary trading.
  var MAX_CLOSE_AGE_MS = 5 * 86400000;

  function cell(row, text, cls) {
    var td = document.createElement("td");
    td.textContent = text;
    if (cls) td.className = cls;
    row.appendChild(td);
  }

  fetch("data/closes.json", { cache: "no-cache" })
    .then(function (r) {
      if (!r.ok) throw new Error("closes " + r.status);
      return r.json();
    })
    .then(function (data) {
      var age = Date.now() - Date.parse(data.generatedAt);
      if (!(age <= MAX_CLOSE_AGE_MS)) {
        setStatus("Closing prices are out of date", "");
        message("Gaps are hidden until the daily closing prices update, because they would be wrong.");
        metaEl.textContent = "Closing prices last updated " + String(data.generatedAt).slice(0, 10) + ".";
        return null;
      }
      var mints = data.tickers.map(function (t) { return t.mint; });
      return fetch(JUPITER + "?ids=" + encodeURIComponent(mints.join(",")))
        .then(function (r) {
          if (!r.ok) throw new Error("Jupiter " + r.status);
          return r.json();
        })
        .then(function (prices) { return { data: data, prices: prices }; });
    })
    .then(function (res) {
      if (!res) return;
      var data = res.data;
      var prices = res.prices;

      var now = etNow(new Date());
      var isTradingDay = (data.tradingDays || []).indexOf(now.date) !== -1;
      var inSession = now.mins >= 570 && now.mins < closeMins(now.date); // from 09:30 ET
      var open = isTradingDay && inSession;
      // The daily update lands hours after the close. Until then the file still holds the close before it.
      var lastClose = data.tickers.reduce(function (d, t) { return t.closeDate > d ? t.closeDate : d; }, "");
      var missing = (data.tradingDays || []).some(function (d) {
        return d > lastClose && (d < now.date || (d === now.date && now.mins >= closeMins(d)));
      });
      var lastCloseDay = new Date(lastClose + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" });
      setStatus(
        missing ? "The latest closing prices aren't in yet, so this compares with the close on " + lastCloseDay :
        open ? "The market is open, so you can trade these as usual" : "The market is closed. This is what has moved since",
        open ? "is-open" : "is-shut"
      );

      var rows = [];
      data.tickers.forEach(function (t) {
        var p = prices[t.mint];
        if (!p || !isFinite(p.usdPrice) || p.usdPrice <= 0) return;
        rows.push({
          sym: t.underlying,
          close: t.close,
          live: p.usdPrice,
          gap: ((p.usdPrice - t.close) / t.close) * 100,
          closeDate: t.closeDate
        });
      });

      if (!rows.length) { message("No prices came back just now. Reload the page to try again."); return; }
      rows.sort(function (a, b) { return Math.abs(b.gap) - Math.abs(a.gap); });

      bodyEl.replaceChildren();
      var SHOWN = 8;
      rows.forEach(function (r, i) {
        var tr = document.createElement("tr");
        tr.hidden = i >= SHOWN;
        cell(tr, r.sym);
        cell(tr, "$" + r.close.toFixed(2));
        cell(tr, "$" + r.live.toFixed(2));
        cell(tr, (r.gap >= 0 ? "+" : "−") + Math.abs(r.gap).toFixed(2) + "%", r.gap >= 0 ? "pos" : "neg");
        bodyEl.appendChild(tr);
      });

      var allEl = document.getElementById("monAll");
      allEl.hidden = rows.length <= SHOWN;
      allEl.textContent = "Show all " + rows.length + " stocks";
      allEl.onclick = function () {
        Array.prototype.forEach.call(bodyEl.rows, function (tr) { tr.hidden = false; });
        allEl.hidden = true;
      };

      metaEl.textContent =
        "Closing prices from " + rows[0].closeDate + ", live prices from Jupiter. Largest moves first. " +
        rows.length + " of " + data.tickers.length + " stocks have a price right now.";
    })
    .catch(function (err) {
      setStatus("Live data unavailable here", "");
      message(
        "The price feed can't be reached right now. Reload the page to try again. (" + (err && err.message ? err.message : err) + ")"
      );
      metaEl.textContent = "";
    });
})();
