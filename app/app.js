/* Ford Manual Studio — frontend logic (classic script, no dependencies) */
(function () {
  "use strict";

  var DRAFT_KEY = "fms.draft";
  var JOB_KEY = "fms.job";
  var JOB_QUERY = "job";
  var POLL_MS = 1500;

  var WORKSHOP_KEYS = [
    "vehicleId",
    "modelYear",
    "channel",
    "book",
    "bookTitle",
    "booktype",
    "country",
    "language",
    "contentmarket",
    "contentlanguage",
    "languageOdysseyCode",
    "searchNumber",
    "Vid",
    "byvin",
    "marketGroup",
    "WiringBookCode",
    "WiringBookTitle",
  ];

  var WIRING_KEYS = ["environment", "bookType", "languageCode"];

  var DEFAULTS = {
    workshop: {
      vehicleId: "",
      modelYear: "",
      channel: "9",
      book: "",
      bookTitle: "",
      booktype: "ody",
      country: "",
      language: "EN-US",
      contentmarket: "US",
      contentlanguage: "EN",
      languageOdysseyCode: "ENUSA",
      searchNumber: "0",
      Vid: "CZF",
      byvin: "NO",
      marketGroup: "NA",
      WiringBookCode: "",
      WiringBookTitle: "",
    },
    wiring: { environment: "", bookType: "svg", languageCode: "ENUSA" },
    pre_2003: { alphabeticalIndexURL: "" },
  };

  var STAGE_LABELS = {
    connect: "Connecting to PTS",
    toc: "Reading the table of contents",
    pages: "Downloading manual pages",
    workshop: "Downloading manual pages",
    wiring: "Downloading wiring diagrams",
    free: "Downloading the free manual",
    merge: "Building your PDF",
    done: "Finished",
  };

  var state = {
    jobId: null,
    job: null,
    finished: false,
    busy: false,
    es: null,
    pollTimer: null,
    tickTimer: null,
    startTs: 0,
    logCount: 0,
    titleTouched: false,
    lastStage: "",
    status: null,
    params: clone(DEFAULTS),
  };

  var el = {};
  var draftTimer = null;
  var toastTimer = null;

  /* ---------- helpers ---------- */

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function str(value) {
    return value === null || value === undefined ? "" : String(value);
  }

  function setText(node, text) {
    if (node) node.textContent = text;
  }

  function normalizeParams(params) {
    var out = clone(DEFAULTS);
    if (!params || typeof params !== "object") return out;
    var ws = params.workshop || {};
    var wi = params.wiring || {};
    var pre = params.pre_2003 || {};
    WORKSHOP_KEYS.forEach(function (key) {
      if (str(ws[key])) out.workshop[key] = str(ws[key]);
    });
    WIRING_KEYS.forEach(function (key) {
      if (str(wi[key])) out.wiring[key] = str(wi[key]);
    });
    if (str(pre.alphabeticalIndexURL)) out.pre_2003.alphabeticalIndexURL = str(pre.alphabeticalIndexURL);
    return out;
  }

  function fmtBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n <= 0) return "0 KB";
    if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + " KB";
    return (n / (1024 * 1024)).toFixed(1) + " MB";
  }

  function fmtDuration(ms) {
    var total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    var m = Math.floor(total / 60);
    var s = total % 60;
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  function humanizeStage(stage) {
    var key = str(stage).toLowerCase();
    if (STAGE_LABELS[key]) return STAGE_LABELS[key];
    if (!key) return "Working";
    return key.charAt(0).toUpperCase() + key.slice(1).replace(/[_-]+/g, " ");
  }

  function getJSON(url) {
    return fetch(url, { headers: { Accept: "application/json" } }).then(function (res) {
      return res.text().then(function (txt) {
        var data = null;
        try {
          data = txt ? JSON.parse(txt) : null;
        } catch (err) {
          data = null;
        }
        if (!res.ok) {
          var msg = data && data.error ? data.error : "Request failed (" + res.status + ").";
          if (data && data.details && data.details.length) msg += " " + data.details.join(" ");
          throw new Error(msg);
        }
        if (!data) throw new Error("The server sent an empty response.");
        return data;
      });
    }, function () {
      throw new Error("Cannot reach the server. Is it running?");
    });
  }

  function postJSON(url, body) {
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    }).then(function (res) {
      return res.text().then(function (txt) {
        var data = null;
        try {
          data = txt ? JSON.parse(txt) : null;
        } catch (err) {
          data = null;
        }
        if (!res.ok) {
          var msg = data && data.error ? data.error : "Request failed (" + res.status + ").";
          if (data && data.details && data.details.length) msg += " " + data.details.join(" ");
          throw new Error(msg);
        }
        if (!data) throw new Error("The server sent an empty response.");
        return data;
      });
    }, function () {
      throw new Error("Cannot reach the server. Is it running?");
    });
  }

  function toast(message, isError) {
    if (!el.toast) return;
    el.toast.textContent = message;
    el.toast.className = "toast" + (isError ? " err" : "");
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.toast.hidden = true;
    }, 4200);
  }

  function setButtonBusy(button, busy, labelBusy) {
    if (!button) return;
    var label = button.querySelector("span:last-child");
    if (busy) {
      button.dataset.idleText = label ? label.textContent : "";
      button.disabled = true;
      if (label) {
        label.textContent = labelBusy || "Working…";
        var spinner = document.createElement("span");
        spinner.className = "spinner";
        spinner.setAttribute("aria-hidden", "true");
        button.insertBefore(spinner, label);
      }
    } else {
      button.disabled = false;
      var existing = button.querySelector(".spinner");
      if (existing) button.removeChild(existing);
      if (label && button.dataset.idleText) label.textContent = button.dataset.idleText;
    }
  }

  function setInline(node, kind, message) {
    if (!node) return;
    node.className = "inline-result" + (kind ? " " + kind : "");
    node.textContent = message || "";
  }

  /* ---------- params <-> form ---------- */

  function readInput(id) {
    var input = byId(id);
    return input ? str(input.value).trim() : "";
  }

  function collectParams() {
    var params = clone(DEFAULTS);
    if (!el.formInputs || !el.formInputs.length) return params;
    WORKSHOP_KEYS.forEach(function (key) {
      var input = byId("f_" + key);
      if (input) params.workshop[key] = str(input.value).trim();
    });
    WIRING_KEYS.forEach(function (key) {
      var input = byId("f_wiring_" + key);
      if (input) params.wiring[key] = str(input.value).trim();
    });
    var pre = byId("f_pre_2003_alphabeticalIndexURL");
    if (pre) params.pre_2003.alphabeticalIndexURL = str(pre.value).trim();
    return params;
  }

  function fillParams(params) {
    var normalized = normalizeParams(params);
    WORKSHOP_KEYS.forEach(function (key) {
      var input = byId("f_" + key);
      if (input) input.value = normalized.workshop[key];
    });
    WIRING_KEYS.forEach(function (key) {
      var input = byId("f_wiring_" + key);
      if (input) input.value = normalized.wiring[key];
    });
    var pre = byId("f_pre_2003_alphabeticalIndexURL");
    if (pre) pre.value = normalized.pre_2003.alphabeticalIndexURL;
    state.params = normalized;
  }

  function suggestTitle(summary) {
    var year = str(summary && summary.year);
    var model = str(summary && summary.model);
    if (!model) return year ? year + " Workshop Manual" : "";
    if (year && model.indexOf(year) === -1) model = year + " " + model;
    return model + " Workshop Manual";
  }

  function titleValue() {
    var typed = str(el.titleInput && el.titleInput.value).trim();
    if (typed) return typed;
    var ws = state.params.workshop;
    if (ws.bookTitle) return suggestTitle({ year: ws.modelYear, model: ws.bookTitle });
    return "Ford Service Manual";
  }

  /* ---------- draft ---------- */

  function saveDraft() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(function () {
      try {
        localStorage.setItem(
          DRAFT_KEY,
          JSON.stringify({
            title: str(el.titleInput && el.titleInput.value),
            freePdfUrl: str(el.freeUrlInput && el.freeUrlInput.value),
            params: collectParams(),
            workshop: !!(el.optWorkshop && el.optWorkshop.checked),
            wiring: !!(el.optWiring && el.optWiring.checked),
          })
        );
      } catch (err) {
        /* storage can be blocked; the app still works */
      }
    }, 350);
  }

  function loadDraft() {
    var raw = null;
    try {
      raw = localStorage.getItem(DRAFT_KEY);
    } catch (err) {
      raw = null;
    }
    if (!raw) return;
    var draft = null;
    try {
      draft = JSON.parse(raw);
    } catch (err) {
      return;
    }
    if (!draft || typeof draft !== "object") return;
    if (draft.params) fillParams(draft.params);
    if (draft.title) el.titleInput.value = draft.title;
    if (typeof draft.freePdfUrl === "string") el.freeUrlInput.value = draft.freePdfUrl;
    state.titleTouched = false;
    if (typeof draft.workshop === "boolean") el.optWorkshop.checked = draft.workshop;
    if (typeof draft.wiring === "boolean") el.optWiring.checked = draft.wiring;
  }

  /* ---------- last job ---------- */

  function rememberJob(jobId, startedAt) {
    try {
      localStorage.setItem(
        JOB_KEY,
        JSON.stringify({ id: jobId, startedAt: startedAt || Date.now() })
      );
    } catch (err) {
      /* storage can be blocked; the app still works */
    }
  }

  function savedJob() {
    var raw = null;
    try {
      raw = localStorage.getItem(JOB_KEY);
    } catch (err) {
      return null;
    }
    if (!raw) return null;
    var job = null;
    try {
      job = JSON.parse(raw);
    } catch (err) {
      return null;
    }
    if (!job || typeof job.id !== "string" || !job.id) return null;
    var startedAt = typeof job.startedAt === "number" ? job.startedAt : 0;
    return { id: job.id, startedAt: startedAt };
  }

  function forgetJob() {
    try {
      localStorage.removeItem(JOB_KEY);
    } catch (err) {
      /* ignore */
    }
  }

  /* ---------- job id in the address ---------- */

  // The address holds the job id, so a copied link opens the same build on
  // another device.
  function urlJobId() {
    var id = null;
    try {
      id = new URLSearchParams(window.location.search).get(JOB_QUERY);
    } catch (err) {
      return null;
    }
    return id && /^[A-Za-z0-9-]{8,}$/.test(id) ? id : null;
  }

  function setUrlJob(jobId) {
    if (!window.history || typeof history.replaceState !== "function") return;
    var url;
    try {
      url = new URL(window.location.href);
    } catch (err) {
      return;
    }
    var current = url.searchParams.get(JOB_QUERY);
    if (jobId ? current === jobId : current === null) return;
    if (jobId) url.searchParams.set(JOB_QUERY, jobId);
    else url.searchParams.delete(JOB_QUERY);
    try {
      history.replaceState(null, "", url.pathname + url.search + url.hash);
    } catch (err) {
      /* some browsers block this; the app still works */
    }
  }

  /* ---------- status ---------- */

  function loadStatus() {
    getJSON("/api/status").then(function (status) {
      state.status = status;
      setText(el.engineText, "Engine ready");
      el.engineDot.className = "dot dot-ok";
      el.enginePill.title = "Manual engine ready" + (status.version ? " · v" + status.version : "");
      if (status.playwrightReady === false) {
        setText(el.engineText, "Engine not ready");
        el.engineDot.className = "dot dot-warn";
        el.engineHint.textContent =
          status.chromiumHint ||
          "The manual engine is not ready. Run npx playwright install chromium to fetch live manuals. The sample manual still works.";
        el.engineHint.hidden = false;
      }
      if (status.maxPages) el.progressWrap.setAttribute("aria-valuemax", "100");
    }).catch(function (err) {
      setText(el.engineText, "Server offline");
      el.engineDot.className = "dot dot-warn";
      el.engineHint.textContent = err.message;
      el.engineHint.hidden = false;
    });
  }

  /* ---------- actions ---------- */

  function testConnection() {
    var cookies = str(el.cookieInput.value).trim();
    if (!cookies) {
      setInline(el.testResult, "err", "Paste your cookie string first.");
      el.cookieInput.focus();
      return;
    }
    setButtonBusy(el.testBtn, true, "Checking…");
    setInline(el.testResult, "", "Checking with PTS…");
    postJSON("/api/connection/test", { cookies: cookies })
      .then(function (res) {
        setInline(el.testResult, res.ok ? "ok" : "err", res.message || (res.ok ? "Signed in to PTS." : "Connection failed."));
      })
      .catch(function (err) {
        setInline(el.testResult, "err", err.message);
      })
      .then(function () {
        setButtonBusy(el.testBtn, false);
      });
  }

  function clearParseOutput() {
    el.parseError.hidden = true;
    setText(el.parseError, "");
    el.parseSummary.hidden = true;
    el.parseSummary.textContent = "";
    el.parseWarnings.hidden = true;
    el.parseWarnings.textContent = "";
  }

  function renderWarnings(warnings) {
    if (!Array.isArray(warnings) || !warnings.length) {
      el.parseWarnings.hidden = true;
      return;
    }
    var frag = document.createDocumentFragment();
    warnings.forEach(function (warning) {
      var li = document.createElement("li");
      li.textContent = str(warning);
      frag.appendChild(li);
    });
    el.parseWarnings.textContent = "";
    el.parseWarnings.appendChild(frag);
    el.parseWarnings.hidden = false;
  }

  function renderSummary(summary) {
    el.parseSummary.textContent = "";
    if (!summary) {
      el.parseSummary.hidden = true;
      return;
    }
    var rows = [
      ["Year", summary.year],
      ["Model", summary.model],
      ["Book", summary.book],
      ["Vehicle ID", summary.vehicleId],
    ];
    var count = 0;
    rows.forEach(function (row) {
      if (!str(row[1])) return;
      var chip = document.createElement("span");
      chip.className = "chip";
      chip.appendChild(document.createTextNode(row[0] + " "));
      var value = document.createElement("span");
      value.textContent = str(row[1]);
      chip.appendChild(value);
      el.parseSummary.appendChild(chip);
      count++;
    });
    el.parseSummary.hidden = count === 0;
  }

  function parseCurl() {
    var text = str(el.curlInput.value).trim();
    clearParseOutput();
    if (!text) {
      el.parseError.textContent = "Paste the cURL request from DevTools first.";
      el.parseError.hidden = false;
      el.curlInput.focus();
      return;
    }
    setButtonBusy(el.parseBtn, true, "Reading…");
    postJSON("/api/request/parse", { text: text })
      .then(function (res) {
        if (!res.ok) {
          el.parseError.textContent = res.error || "Could not read that request.";
          el.parseError.hidden = false;
          renderWarnings(res.warnings);
          return;
        }
        fillParams(res.params);
        if (res.cookies && !str(el.cookieInput.value).trim()) {
          el.cookieInput.value = res.cookies;
          setInline(el.testResult, "ok", "Cookies found in the request and added to step 1.");
        }
        renderSummary(res.summary);
        renderWarnings(res.warnings);
        if (!state.titleTouched) {
          var suggested = suggestTitle(res.summary || {});
          if (suggested) el.titleInput.value = suggested;
        }
        saveDraft();
        toast("Vehicle details filled from PTS.", false);
      })
      .catch(function (err) {
        el.parseError.textContent = err.message;
        el.parseError.hidden = false;
      })
      .then(function () {
        setButtonBusy(el.parseBtn, false);
      });
  }

  /* ---------- job UI ---------- */

  function resetLog() {
    if (!el.logPanel) return;
    el.logPanel.textContent = "";
    var line = document.createElement("div");
    line.className = "log-line log-placeholder";
    line.textContent = "Waiting for the build to start…";
    el.logPanel.appendChild(line);
    state.logCount = 0;
  }

  function appendLog(level, message, at) {
    if (!el.logPanel) return;
    var placeholder = el.logPanel.querySelector(".log-placeholder");
    if (placeholder) el.logPanel.removeChild(placeholder);
    var line = document.createElement("div");
    line.className = "log-line" + (level === "warn" ? " log-warn" : level === "error" ? " log-error" : "");
    var time = document.createElement("span");
    time.className = "log-time";
    var when = typeof at === "number" && at > 0 ? new Date(at) : new Date();
    time.textContent =
      String(when.getHours()).padStart(2, "0") + ":" + String(when.getMinutes()).padStart(2, "0") + ":" + String(when.getSeconds()).padStart(2, "0");
    var body = document.createElement("span");
    body.textContent = str(message);
    line.appendChild(time);
    line.appendChild(body);
    el.logPanel.appendChild(line);
    state.logCount++;
    el.logPanel.scrollTop = el.logPanel.scrollHeight;
  }

  function renderLogs(logs) {
    if (!Array.isArray(logs)) return;
    if (logs.length === state.logCount) return;
    el.logPanel.textContent = "";
    state.logCount = 0;
    if (!logs.length) {
      resetLog();
      return;
    }
    logs.forEach(function (entry) {
      appendLog(entry.level, entry.message, entry.at);
    });
  }

  function resetProgress() {
    el.progressWrap.classList.remove("indeterminate");
    el.progressWrap.setAttribute("aria-valuenow", "0");
    el.progressFill.style.width = "0%";
    el.stageLabel.textContent = "Not started";
    el.progressText.textContent = "";
    el.progressPct.textContent = "";
    el.elapsed.textContent = "";
  }

  function updateProgress(snapshot) {
    var done = Number(snapshot.done) || 0;
    var total = Number(snapshot.total) || 0;
    var running = snapshot.state === "running" || snapshot.state === "queued";

    el.stageLabel.textContent = humanizeStage(snapshot.stage || snapshot.state);
    if (total > 0) {
      var pct = Math.max(0, Math.min(100, Math.round((done / total) * 100)));
      el.progressWrap.classList.remove("indeterminate");
      el.progressFill.style.width = pct + "%";
      el.progressWrap.setAttribute("aria-valuenow", String(pct));
      el.progressText.textContent = done + " of " + total;
      el.progressPct.textContent = pct + "%";
    } else if (running) {
      el.progressWrap.classList.add("indeterminate");
      el.progressFill.style.width = "";
      el.progressWrap.setAttribute("aria-valuenow", "0");
      el.progressText.textContent = str(snapshot.message) || "Working…";
      el.progressPct.textContent = "";
    } else if (snapshot.state === "done") {
      el.progressWrap.classList.remove("indeterminate");
      el.progressFill.style.width = "100%";
      el.progressWrap.setAttribute("aria-valuenow", "100");
      el.progressText.textContent = done > 0 ? done + " of " + total : "Done";
      el.progressPct.textContent = "100%";
    }
    el.liveStatus.textContent =
      humanizeStage(snapshot.stage || snapshot.state) + (total > 0 ? ", " + done + " of " + total : "") + ".";
  }

  function updateSnapshot(snapshot) {
    if (!snapshot) return;
    state.job = snapshot;
    updateProgress(snapshot);
    // A fast job can finish before the event stream connects, so the snapshot
    // carries the log history. renderLogs is idempotent.
    if (snapshot.logs) renderLogs(snapshot.logs);
    if (snapshot.stage) state.lastStage = snapshot.stage;
  }

  function setBusy(busy) {
    state.busy = busy;
    el.buildBtn.disabled = busy;
    el.sampleBtn.disabled = busy;
    el.buildBtn.classList.toggle("is-busy", busy);
  }

  function startTimer(from) {
    stopTimer();
    var start = typeof from === "number" && from > 0 && from <= Date.now() ? from : Date.now();
    state.startTs = start;
    el.elapsed.textContent = "Elapsed " + fmtDuration(Date.now() - start);
    state.tickTimer = setInterval(function () {
      el.elapsed.textContent = "Elapsed " + fmtDuration(Date.now() - state.startTs);
    }, 1000);
  }

  function stopTimer() {
    if (state.tickTimer) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function closeEvents() {
    if (state.es) {
      try {
        state.es.close();
      } catch (err) {
        /* ignore */
      }
      state.es = null;
    }
  }

  function startPolling(jobId) {
    stopPolling();
    state.pollTimer = setInterval(function () {
      getJSON("/api/jobs/" + encodeURIComponent(jobId))
        .then(function (snapshot) {
          if (state.finished || !snapshot) return;
          updateSnapshot(snapshot);
          renderLogs(snapshot.logs);
          if (snapshot.state === "done" || snapshot.state === "error") finish(snapshot);
        })
        .catch(function () {
          /* a single failed poll is not fatal */
        });
    }, POLL_MS);
    // first poll right away
    getJSON("/api/jobs/" + encodeURIComponent(jobId))
      .then(function (snapshot) {
        if (state.finished || !snapshot) return;
        updateSnapshot(snapshot);
        renderLogs(snapshot.logs);
        if (snapshot.state === "done" || snapshot.state === "error") finish(snapshot);
      })
      .catch(function () {});
  }

  function subscribe(jobId) {
    stopPolling();
    closeEvents();
    if (typeof window.EventSource !== "function") {
      startPolling(jobId);
      return;
    }
    var es;
    try {
      es = new EventSource("/api/jobs/" + encodeURIComponent(jobId) + "/events");
    } catch (err) {
      startPolling(jobId);
      return;
    }
    state.es = es;
    var failed = false;

    es.addEventListener("progress", function (event) {
      var snapshot = parseEvent(event);
      if (!snapshot || state.finished) return;
      updateSnapshot(snapshot);
    });

    es.addEventListener("log", function (event) {
      var entry = parseEvent(event);
      if (!entry || state.finished) return;
      appendLog(entry.level, entry.message, entry.at);
    });

    es.addEventListener("done", function (event) {
      var snapshot = parseEvent(event);
      if (!snapshot) snapshot = state.job;
      if (snapshot && !state.finished) finish(snapshot);
      closeEvents();
    });

    es.onerror = function () {
      if (state.finished || failed) return;
      failed = true;
      closeEvents();
      startPolling(jobId);
    };
  }

  function parseEvent(event) {
    try {
      return JSON.parse(event.data);
    } catch (err) {
      return null;
    }
  }

  function showResult(result) {
    el.resultCard.hidden = false;
    el.resultEmpty.hidden = true;
    el.againBtn.hidden = false;
    el.resultFilename.textContent = str(result.filename) || "manual.pdf";
    var bits = [];
    if (result.pages) bits.push(result.pages === 1 ? "1 page" : result.pages + " pages");
    if (result.bytes) bits.push(fmtBytes(result.bytes));
    if (result.durationMs) bits.push(fmtDuration(result.durationMs));
    el.resultMeta.textContent = bits.join(" · ");
    el.downloadBtn.href = result.downloadUrl || "#";
    el.downloadBtn.setAttribute("download", str(result.filename) || "manual.pdf");
  }

  function showJobError(message) {
    el.jobError.textContent = str(message) || "The build failed.";
    el.jobError.hidden = false;
    el.resultCard.hidden = true;
    el.resultEmpty.hidden = false;
    el.againBtn.hidden = false;
  }

  function hideJobError() {
    el.jobError.hidden = true;
    el.jobError.textContent = "";
  }

  function finish(snapshot, resumed) {
    if (state.finished) return;
    state.finished = true;
    stopTimer();
    stopPolling();
    closeEvents();
    setBusy(false);
    updateSnapshot(snapshot);
    el.elapsed.textContent = snapshot.result ? "Built in " + fmtDuration(snapshot.result.durationMs) : "Finished";

    if (snapshot.state === "done" && snapshot.result) {
      hideJobError();
      showResult(snapshot.result);
      el.liveStatus.textContent = "Build finished. Your PDF is ready.";
      toast(resumed ? "Your build finished while you were away." : "Your PDF is ready to download.", false);
      if (!resumed) {
        try {
          byId("step4").scrollIntoView({ block: "start" });
        } catch (err) {
          /* older browsers */
        }
      }
    } else {
      showJobError(snapshot.error || "The build failed.");
      el.liveStatus.textContent = "Build failed. " + str(snapshot.error);
      toast("The build failed. See step 4 for details.", true);
    }
  }

  function prepareJob() {
    forgetJob();
    setUrlJob(null);
    hideJobError();
    el.resultCard.hidden = true;
    el.resultEmpty.hidden = false;
    el.againBtn.hidden = true;
    el.jobError.hidden = true;
    el.progressFill.style.width = "0%";
    el.progressWrap.classList.remove("indeterminate");
    el.stageLabel.textContent = "Starting";
    el.progressText.textContent = "";
    el.progressPct.textContent = "";
    resetLog();
    startTimer();
    state.finished = false;
    state.jobId = null;
    state.job = null;
    setBusy(true);
  }

  function startJob(jobId) {
    state.jobId = jobId;
    rememberJob(jobId, state.startTs);
    setUrlJob(jobId);
    subscribe(jobId);
  }

  /* ---------- resume after a reload ---------- */

  function resumeJob() {
    var linked = urlJobId();
    var saved = linked ? { id: linked, startedAt: 0 } : savedJob();
    if (!saved) return;

    getJSON("/api/jobs/" + encodeURIComponent(saved.id))
      .then(function (snapshot) {
        if (!snapshot) {
          throw new Error("The server sent an empty response.");
        }
        hideJobError();
        state.jobId = saved.id;
        state.finished = false;
        var running = snapshot.state === "running" || snapshot.state === "queued";
        setBusy(running);
        if (running) startTimer(saved.startedAt);
        updateSnapshot(snapshot);
        renderLogs(snapshot.logs);
        setUrlJob(saved.id);
        rememberJob(saved.id, running ? state.startTs : Date.now());

        if (running) {
          subscribe(saved.id);
          toast("Reconnected to your running build.", false);
          return;
        }
        finish(snapshot, true);
      })
      .catch(function () {
        if (linked) {
          showJobError(
            "This build link is not on this server. The build may be gone, or the link is for another server. Start a new build."
          );
          toast("This build link is not on this server.", true);
          return;
        }
        forgetJob();
        toast("The last build is no longer on the server. Start a new build.", true);
      });
  }

  function failStart(err) {
    state.finished = true;
    setBusy(false);
    stopTimer();
    showJobError(err.message);
    toast(err.message, true);
  }

  function buildManual() {
    if (state.busy) return;
    var freeUrl = str(el.freeUrlInput.value).trim();
    if (freeUrl) {
      if (!/^https?:\/\//i.test(freeUrl)) {
        toast("Paste a full PDF link that starts with http:// or https://.", true);
        el.freeUrlInput.focus();
        return;
      }
      saveDraft();
      prepareJob();
      postJSON("/api/jobs", {
        freePdfUrl: freeUrl,
        options: { title: str(el.titleInput.value).trim() },
      })
        .then(function (res) {
          if (!res.jobId) throw new Error("The server did not return a job id.");
          startJob(res.jobId);
        })
        .catch(failStart);
      return;
    }

    var cookies = str(el.cookieInput.value).trim();
    var workshop = el.optWorkshop.checked;
    var wiring = el.optWiring.checked;
    var params = collectParams();
    state.params = params;

    if (!cookies) {
      toast("Add your PTS cookie string in step 1.", true);
      el.cookieInput.focus();
      return;
    }
    if (!workshop && !wiring) {
      toast("Choose the workshop manual, the wiring diagrams, or both.", true);
      return;
    }
    var year = parseInt(params.workshop.modelYear, 10);
    var needsVehicleIds = !(year > 1900 && year < 2003);
    if (needsVehicleIds && (!params.workshop.vehicleId || !params.workshop.book)) {
      toast("Fill the vehicle details first: paste the PTS request or open the advanced parameters.", true);
      var details = document.querySelector(".advanced");
      if (details) details.open = true;
      var field = byId("f_vehicleId");
      if (field) field.focus();
      return;
    }

    saveDraft();
    prepareJob();
    postJSON("/api/jobs", {
      cookies: cookies,
      params: params,
      options: {
        workshop: workshop,
        wiring: wiring,
        testConnection: true,
        title: titleValue(),
      },
    })
      .then(function (res) {
        if (!res.jobId) throw new Error("The server did not return a job id.");
        startJob(res.jobId);
      })
      .catch(failStart);
  }

  function buildSample() {
    if (state.busy) return;
    prepareJob();
    postJSON("/api/demo", { title: titleValue() || "Sample Ford Service Manual" })
      .then(function (res) {
        if (!res.jobId) throw new Error("The server did not return a job id.");
        startJob(res.jobId);
      })
      .catch(failStart);
  }

  function buildAnother() {
    forgetJob();
    setUrlJob(null);
    stopTimer();
    stopPolling();
    closeEvents();
    state.finished = false;
    state.busy = false;
    state.job = null;
    state.jobId = null;
    setBusy(false);
    el.resultCard.hidden = true;
    el.resultEmpty.hidden = false;
    el.againBtn.hidden = true;
    el.jobError.hidden = true;
    resetProgress();
    resetLog();
    el.buildBtn.focus();
    try {
      byId("step2").scrollIntoView({ block: "start" });
    } catch (err) {
      /* ignore */
    }
  }

  /* ---------- wiring ---------- */

  function cacheElements() {
    el.enginePill = byId("enginePill");
    el.engineDot = byId("engineDot");
    el.engineText = byId("engineText");
    el.engineHint = byId("engineHint");
    el.sampleBtn = byId("sampleBtn");
    el.cookieInput = byId("cookieInput");
    el.testBtn = byId("testBtn");
    el.testResult = byId("testResult");
    el.curlInput = byId("curlInput");
    el.parseBtn = byId("parseBtn");
    el.parseError = byId("parseError");
    el.parseSummary = byId("parseSummary");
    el.parseWarnings = byId("parseWarnings");
    el.titleInput = byId("titleInput");
    el.freeUrlInput = byId("freeUrlInput");
    el.optWorkshop = byId("optWorkshop");
    el.optWiring = byId("optWiring");
    el.buildBtn = byId("buildBtn");
    el.elapsed = byId("elapsed");
    el.progressWrap = byId("progressWrap");
    el.progressFill = byId("progressFill");
    el.stageLabel = byId("stageLabel");
    el.progressText = byId("progressText");
    el.progressPct = byId("progressPct");
    el.liveStatus = byId("liveStatus");
    el.logPanel = byId("logPanel");
    el.resultCard = byId("resultCard");
    el.resultFilename = byId("resultFilename");
    el.resultMeta = byId("resultMeta");
    el.downloadBtn = byId("downloadBtn");
    el.resultEmpty = byId("resultEmpty");
    el.againBtn = byId("againBtn");
    el.jobError = byId("jobError");
    el.toast = byId("toast");
    el.formInputs = document.querySelectorAll("[id^='f_']");
  }

  function bind() {
    el.testBtn.addEventListener("click", testConnection);
    el.parseBtn.addEventListener("click", parseCurl);
    el.buildBtn.addEventListener("click", buildManual);
    el.sampleBtn.addEventListener("click", buildSample);
    el.againBtn.addEventListener("click", buildAnother);

    el.titleInput.addEventListener("input", function () {
      state.titleTouched = true;
      saveDraft();
    });
    el.freeUrlInput.addEventListener("input", saveDraft);
    el.optWorkshop.addEventListener("change", saveDraft);
    el.optWiring.addEventListener("change", saveDraft);
    Array.prototype.forEach.call(el.formInputs, function (input) {
      input.addEventListener("input", saveDraft);
    });

    // Enter in the cURL box (with Ctrl/Cmd) reads the request
    el.curlInput.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        parseCurl();
      }
    });

    window.addEventListener("beforeunload", function () {
      closeEvents();
      stopPolling();
    });
  }

  function init() {
    cacheElements();
    bind();
    resetLog();
    resetProgress();
    loadDraft();
    loadStatus();
    resumeJob();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
