/* Ford Free Manual Finder — public page logic (classic script) */
(function () {
  "use strict";

  var state = {
    models: [],
    busy: false,
    workshopManuals: [],
    workshopFilter: "",
    workshopSources: [],
  };

  var el = {};
  var toastTimer = null;

  function byId(id) {
    return document.getElementById(id);
  }

  function str(value) {
    return value === null || value === undefined ? "" : String(value);
  }

  function setText(node, text) {
    if (node) node.textContent = text;
  }

  function setInline(node, kind, message) {
    if (!node) return;
    node.className = "inline-result" + (kind ? " " + kind : "");
    node.textContent = message || "";
  }

  function showError(message) {
    if (!el.finderError) return;
    el.finderError.textContent = message || "";
    el.finderError.hidden = !message;
  }

  function toast(message) {
    if (!el.toast) return;
    el.toast.textContent = message;
    el.toast.className = "toast err";
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.toast.hidden = true;
    }, 4200);
  }

  function getJSON(url) {
    return fetch(url, { headers: { Accept: "application/json" } }).then(
      function (res) {
        return res.text().then(function (text) {
          var data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch (err) {
            data = null;
          }
          if (!res.ok) {
            throw new Error(
              data && data.error
                ? data.error
                : "Request failed (" + res.status + ")."
            );
          }
          if (!data) throw new Error("The server sent an empty response.");
          return data;
        });
      },
      function () {
        throw new Error(
          "Cannot reach the server. Check your connection and try again."
        );
      }
    );
  }

  function postJSON(url, body) {
    return fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    }).then(
      function (res) {
        return res.text().then(function (text) {
          var data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch (err) {
            data = null;
          }
          if (!res.ok) {
            throw new Error(
              data && data.error
                ? data.error
                : "Request failed (" + res.status + ")."
            );
          }
          if (!data) throw new Error("The server sent an empty response.");
          return data;
        });
      },
      function () {
        throw new Error(
          "Cannot reach the server. Check your connection and try again."
        );
      }
    );
  }

  function setBusy(busy, label) {
    state.busy = busy;
    var labelNode = el.findFreeBtn.querySelector("span:last-child");
    var spinner = el.findFreeBtn.querySelector(".spinner");

    if (busy) {
      if (labelNode) {
        el.findFreeBtn.dataset.idleText = labelNode.textContent;
        labelNode.textContent = label || "Looking up\u2026";
      }
      if (!spinner && labelNode) {
        spinner = document.createElement("span");
        spinner.className = "spinner";
        spinner.setAttribute("aria-hidden", "true");
        el.findFreeBtn.insertBefore(spinner, labelNode);
      }
    } else {
      if (spinner) spinner.remove();
      if (labelNode && el.findFreeBtn.dataset.idleText) {
        labelNode.textContent = el.findFreeBtn.dataset.idleText;
      }
    }
    updateFindButton();
  }

  function updateFindButton() {
    el.findFreeBtn.disabled =
      state.busy ||
      !el.freeModelSelect.value ||
      !el.freeYearSelect.value;
  }

  function findModel(name) {
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i].name === name) return state.models[i];
    }
    return null;
  }

  function loadModels() {
    setInline(el.freeFindResult, "muted", "Loading Ford's model list\u2026");
    getJSON("/api/free-manual/models")
      .then(function (data) {
        state.models = data && data.models ? data.models : [];
        if (!state.models.length) {
          throw new Error("Ford's model list is empty. Try again later.");
        }
        populateModels();
        setInline(el.freeFindResult, "", "");
        showError("");
      })
      .catch(function (err) {
        setInline(el.freeFindResult, "err", err.message);
        showError("Could not load Ford's model list. " + err.message);
      });
  }

  function populateModels() {
    var models = state.models.slice().sort(function (a, b) {
      return a.name.localeCompare(b.name);
    });
    el.freeModelSelect.innerHTML = '<option value="">Choose a vehicle</option>';
    models.forEach(function (model) {
      var option = document.createElement("option");
      option.value = model.name;
      option.textContent = model.name;
      el.freeModelSelect.appendChild(option);
    });
    el.freeModelSelect.disabled = false;
  }

  function onModelChange() {
    var model = findModel(str(el.freeModelSelect.value));
    el.freeYearSelect.innerHTML = '<option value="">Choose a year</option>';
    showError("");
    setInline(el.freeFindResult, "", "");

    if (!model) {
      el.freeYearSelect.disabled = true;
      updateFindButton();
      return;
    }

    var years = model.years.slice().sort(function (a, b) {
      return Number(b) - Number(a);
    });
    years.forEach(function (year) {
      var option = document.createElement("option");
      option.value = year;
      option.textContent = year;
      el.freeYearSelect.appendChild(option);
    });
    el.freeYearSelect.disabled = false;
    if (years.length === 1) el.freeYearSelect.value = years[0];
    updateFindButton();
  }

  function showResult(result) {
    var title = str(result.title) || "Ford Owner's Manual";
    el.resultFilename.textContent = title + ".pdf";
    el.resultMeta.textContent =
      "From Ford's public owner-manual library. Opens in a new tab.";
    el.downloadBtn.href = result.url;
    el.resultCard.hidden = false;
    el.resultEmpty.hidden = true;
    el.againBtn.hidden = false;
    showError("");
    try {
      el.resultCard.scrollIntoView({ behavior: "smooth", block: "center" });
    } catch (err) {
      el.resultCard.scrollIntoView();
    }
  }

  function findManual(event) {
    if (event) event.preventDefault();
    if (state.busy) return;

    var model = str(el.freeModelSelect.value).trim();
    var year = str(el.freeYearSelect.value).trim();
    if (!model || !year) {
      var message = "Pick a vehicle and a model year first.";
      setInline(el.freeFindResult, "err", message);
      showError(message);
      (model ? el.freeYearSelect : el.freeModelSelect).focus();
      return;
    }

    showError("");
    setInline(el.freeFindResult, "", "Looking for the manual\u2026");
    setBusy(true, "Looking up\u2026");

    postJSON("/api/free-manual/find", { year: year, model: model })
      .then(function (result) {
        if (!result || !result.url) {
          throw new Error("Ford did not return a PDF for that vehicle.");
        }
        setInline(el.freeFindResult, "ok", "Found it.");
        showResult(result);
      })
      .catch(function (err) {
        setInline(el.freeFindResult, "err", err.message);
        showError(err.message);
        toast(err.message);
        el.resultCard.hidden = true;
        el.resultEmpty.hidden = false;
        el.againBtn.hidden = true;
      })
      .then(function () {
        setBusy(false);
      });
  }

  function resetFinder() {
    el.resultCard.hidden = true;
    el.resultEmpty.hidden = false;
    el.againBtn.hidden = true;
    showError("");
    setInline(el.freeFindResult, "", "");
    try {
      el.freeModelSelect.focus();
    } catch (err) {
      /* ignore */
    }
    try {
      byId("finder").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      byId("finder").scrollIntoView();
    }
  }

  function openDirectLink(event) {
    if (event) event.preventDefault();
    var raw = str(el.freeUrlInput.value).trim();
    if (!raw) {
      setInline(el.linkResult, "err", "Paste a PDF link first.");
      el.freeUrlInput.focus();
      return;
    }

    var url;
    try {
      url = new URL(raw);
    } catch (err) {
      setInline(el.linkResult, "err", "That is not a valid link. Paste the full PDF link.");
      return;
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      setInline(el.linkResult, "err", "The link must start with http:// or https://.");
      return;
    }

    setInline(el.linkResult, "", "Opening the link\u2026");
    var link = document.createElement("a");
    link.href = url.toString();
    link.target = "_blank";
    link.rel = "noreferrer noopener";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setInline(el.linkResult, "ok", "Opened in a new tab.");
  }

  function loadWorkshopManuals() {
    getJSON("/workshop-manuals.json")
      .then(function (data) {
        state.workshopManuals = data && data.manuals ? data.manuals : [];
        if (!state.workshopManuals.length) {
          throw new Error("The workshop manual list is empty.");
        }
        state.workshopFilter = str(el.workshopFilter.value);
        renderWorkshopManuals();
      })
      .catch(function (err) {
        setText(el.workshopCount, "Workshop manuals unavailable");
        el.workshopError.textContent =
          "Could not load the workshop manual list. " + err.message;
        el.workshopError.hidden = false;
      });
  }

  function renderWorkshopManuals() {
    var query = str(state.workshopFilter).trim().toLowerCase();
    var manuals = state.workshopManuals.filter(function (manual) {
      if (!query) return true;
      return (
        (str(manual.title) + " " + str(manual.size) + " " + str(manual.type))
          .toLowerCase()
          .indexOf(query) !== -1
      );
    });

    el.workshopList.innerHTML = "";
    if (!manuals.length) {
      var empty = document.createElement("li");
      empty.className = "empty";
      empty.textContent = "No workshop manuals match that filter.";
      el.workshopList.appendChild(empty);
      setText(el.workshopCount, "0 manuals");
      return;
    }

    manuals.forEach(function (manual) {
      var item = document.createElement("li");
      item.className = "workshop-item";

      var body = document.createElement("div");
      body.className = "workshop-body";
      var title = document.createElement("p");
      title.className = "workshop-title";
      title.textContent = str(manual.title);
      var meta = document.createElement("p");
      meta.className = "muted small";
      meta.textContent = str(manual.size) + " \u00b7 " + str(manual.type);
      body.appendChild(title);
      body.appendChild(meta);

      var button = document.createElement("button");
      button.className = "btn btn-secondary";
      button.type = "button";
      button.textContent = "Download";
      button.addEventListener("click", function () {
        openWorkshopManual(manual);
      });

      item.appendChild(body);
      item.appendChild(button);
      el.workshopList.appendChild(item);
    });

    setText(
      el.workshopCount,
      manuals.length + (manuals.length === 1 ? " manual" : " manuals")
    );
  }

  function allCarManualsSource() {
    for (var i = 0; i < state.workshopSources.length; i++) {
      if (state.workshopSources[i].id === "allcarmanuals") {
        return state.workshopSources[i];
      }
    }
    return {
      id: "allcarmanuals",
      name: "AllCarManuals.com",
      pageUrl: "https://www.allcarmanuals.com/models-Ford.html",
      note: "Downloads come from AllCarManuals.com. Their limit is 3 manuals per visitor. The download may open in a new tab; our site stays open.",
      termsUrl: "https://www.allcarmanuals.com/disclaimer.html",
      termsLabel: "Their terms",
    };
  }

  function setWorkshopNote(source) {
    if (!el.workshopNote) return;
    el.workshopNote.textContent = str(source.note) + " ";
    if (source.termsUrl) {
      var link = document.createElement("a");
      link.href = source.termsUrl;
      link.target = "_blank";
      link.rel = "noreferrer";
      link.textContent = str(source.termsLabel) || "Terms";
      el.workshopNote.appendChild(link);
      el.workshopNote.appendChild(document.createTextNode("."));
    }
  }

  function showWorkshopModal() {
    el.workshopModal.hidden = false;
    document.body.classList.add("modal-open");
    try {
      el.workshopClose.focus();
    } catch (err) {
      /* ignore */
    }
  }

  function openWorkshopManual(manual) {
    var source = allCarManualsSource();
    el.workshopKicker.textContent = source.name;
    el.workshopTitle.textContent = str(manual.title) || "Ford workshop manual";
    setWorkshopNote(source);
    el.workshopSource.href = manual.pageUrl;
    el.workshopSource.textContent = "Open on " + source.name;
    el.workshopFrame.title = str(manual.title) || "AllCarManuals download page";
    el.workshopFrame.src = manual.pageUrl;
    showWorkshopModal();
  }

  function openWorkshopSource(source) {
    el.workshopKicker.textContent = source.name;
    el.workshopTitle.textContent = source.name + " Ford manuals";
    setWorkshopNote(source);
    el.workshopSource.href = source.pageUrl;
    el.workshopSource.textContent = "Open on " + source.name;
    el.workshopFrame.title = source.name + " Ford manuals";
    el.workshopFrame.src = source.pageUrl;
    showWorkshopModal();
  }

  function renderWorkshopSources() {
    if (!el.workshopSourceList) return;
    el.workshopSourceList.innerHTML = "";
    state.workshopSources.forEach(function (source) {
      if (source.id === "allcarmanuals") return;
      var item = document.createElement("li");
      item.className = "source-item";

      var body = document.createElement("div");
      body.className = "source-body";
      var name = document.createElement("p");
      name.className = "source-name";
      name.textContent = str(source.name);
      var note = document.createElement("p");
      note.className = "muted small";
      note.textContent = str(source.note);
      body.appendChild(name);
      body.appendChild(note);

      var button = document.createElement("button");
      button.className = "btn btn-secondary";
      button.type = "button";
      button.textContent = "Open";
      button.addEventListener("click", function () {
        openWorkshopSource(source);
      });

      item.appendChild(body);
      item.appendChild(button);
      el.workshopSourceList.appendChild(item);
    });
  }

  function loadWorkshopSources() {
    getJSON("/workshop-sources.json")
      .then(function (data) {
        state.workshopSources = data && data.sources ? data.sources : [];
        renderWorkshopSources();
      })
      .catch(function () {
        state.workshopSources = [];
      });
  }

  function closeWorkshopModal() {
    el.workshopModal.hidden = true;
    el.workshopFrame.src = "about:blank";
    document.body.classList.remove("modal-open");
    try {
      el.workshopFilter.focus();
    } catch (err) {
      /* ignore */
    }
  }

  function cacheElements() {
    el.finderForm = byId("finderForm");
    el.freeModelSelect = byId("freeModelSelect");
    el.freeYearSelect = byId("freeYearSelect");
    el.findFreeBtn = byId("findFreeBtn");
    el.freeFindResult = byId("freeFindResult");
    el.finderError = byId("finderError");
    el.resultEmpty = byId("resultEmpty");
    el.resultCard = byId("resultCard");
    el.resultFilename = byId("resultFilename");
    el.resultMeta = byId("resultMeta");
    el.downloadBtn = byId("downloadBtn");
    el.againBtn = byId("againBtn");
    el.linkForm = byId("linkForm");
    el.freeUrlInput = byId("freeUrlInput");
    el.linkResult = byId("linkResult");
    el.toast = byId("toast");
    el.workshopFilter = byId("workshopFilter");
    el.workshopCount = byId("workshopCount");
    el.workshopError = byId("workshopError");
    el.workshopList = byId("workshopList");
    el.workshopModal = byId("workshopModal");
    el.workshopKicker = byId("workshopKicker");
    el.workshopTitle = byId("workshopTitle");
    el.workshopNote = byId("workshopNote");
    el.workshopSourceList = byId("workshopSourceList");
    el.workshopFrame = byId("workshopFrame");
    el.workshopSource = byId("workshopSource");
    el.workshopClose = byId("workshopClose");
  }

  function bind() {
    el.finderForm.addEventListener("submit", findManual);
    el.freeModelSelect.addEventListener("change", onModelChange);
    el.freeYearSelect.addEventListener("change", function () {
      showError("");
      setInline(el.freeFindResult, "", "");
      updateFindButton();
    });
    el.againBtn.addEventListener("click", resetFinder);
    el.linkForm.addEventListener("submit", openDirectLink);
    el.workshopFilter.addEventListener("input", function () {
      state.workshopFilter = str(el.workshopFilter.value);
      renderWorkshopManuals();
    });
    el.workshopClose.addEventListener("click", closeWorkshopModal);
    el.workshopModal.addEventListener("click", function (event) {
      if (event.target === el.workshopModal) closeWorkshopModal();
    });
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && !el.workshopModal.hidden) {
        closeWorkshopModal();
      }
    });
  }

  function init() {
    cacheElements();
    bind();
    loadModels();
    loadWorkshopManuals();
    loadWorkshopSources();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
