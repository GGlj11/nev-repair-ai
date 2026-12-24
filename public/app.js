"use strict";

/* ============================================================
   新能源汽车维修案例库 · 前端逻辑
   ============================================================ */

var API_TIMEOUT = 90000; // 与后端 120s 超时配合，前端先断开避免长时间无响应

var state = {
  cases: [],
  filters: { keyword: "", brand: "全部", system: "全部", code: "全部", tag: "全部" },
  currentCase: null,
  images: [],
  analyzing: false,
  initial: null,
  initialBusy: false,
  initialPlainText: "",
  suggestions: [],
  manualFlows: [],
  importedFlows: [],
  chat: [],
  chatBusy: false
};

var appReady = false;
var wake = { running: false, attempts: 0, startedAt: 0, tickTimer: null, waiters: [], gen: 0 };

function $(sel) { return document.querySelector(sel); }
function $all(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }

/* ---------------- 基础工具 ---------------- */
function escapeHtml(text) {
  return String(text == null ? "" : text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toast(message) {
  var el = $("#toast");
  if (!el) return;
  el.textContent = message;
  el.classList.add("is-show");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(function () { el.classList.remove("is-show"); }, 2600);
}

function formatBytes(bytes) {
  if (!bytes) return "0KB";
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + "KB";
  return (bytes / 1024 / 1024).toFixed(1) + "MB";
}

function listOf(value) {
  if (Array.isArray(value)) return value.filter(Boolean);
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

/* ---------------- 网络层 ---------------- */
function apiFetch(path, options) {
  options = options || {};
  var headers = {};
  var body;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }

  var ctrl = window.AbortController ? new AbortController() : null;
  var timer = null;
  var init = {
    method: options.method || "GET",
    headers: headers,
    cache: "no-store"
  };
  if (body) init.body = body;
  if (ctrl) {
    init.signal = ctrl.signal;
    timer = setTimeout(function () { ctrl.abort(); }, options.timeout || API_TIMEOUT);
  }

  return fetch(path, init)
    .then(function (res) {
      if (timer) clearTimeout(timer);
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error(data && data.error ? data.error : "请求失败（HTTP " + res.status + "）");
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    })
    .catch(function (err) {
      if (timer) clearTimeout(timer);
      if (err && err.name === "AbortError") {
        var timeoutErr = new Error("请求超时，服务器响应太慢");
        timeoutErr.code = "TIMEOUT";
        throw timeoutErr;
      }
      if (err && !err.status) {
        err.code = "NETWORK";
      }
      throw err;
    });
}

function friendlyError(err) {
  if (!err) return "未知错误，请稍后重试。";
  if (err.code === "NETWORK") return "网络连接中断，可能是服务器正在唤醒或网络不稳定，已自动重试。";
  if (err.code === "TIMEOUT") return "等太久没收到回复，可能是图片太大或模型繁忙，请换小一点的截图再试。";
  var text = err.message || "请求失败";
  if (/Failed to fetch|NetworkError|Load failed/i.test(text)) {
    return "网络连接失败，请检查网络后重试。";
  }
  return text;
}

/* 网络失败时先唤醒服务，再自动重试一次 */
function withWakeRetry(task) {
  return task().catch(function (err) {
    if (err && err.code === "NETWORK") {
      appReady = false;
      return wakeUp().then(task);
    }
    throw err;
  });
}

/* ---------------- 服务唤醒 ---------------- */
function probeHealth() {
  return new Promise(function (resolve, reject) {
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = setTimeout(function () {
      if (ctrl) ctrl.abort();
      reject(new Error("probe timeout"));
    }, 6000);
    var init = { cache: "no-store" };
    if (ctrl) init.signal = ctrl.signal;
    fetch("/api/health", init)
      .then(function (res) {
        clearTimeout(timer);
        if (!res.ok) throw new Error("健康检查失败");
        return res.json();
      })
      .then(resolve)
      .catch(function (err) { clearTimeout(timer); reject(err); });
  });
}

function setWakeBar(percent) {
  var bar = $("#wakeBar");
  if (bar) bar.style.width = Math.max(6, Math.min(100, percent)) + "%";
}

function setWakeText(text) {
  var el = $("#wakeStatus");
  if (el) el.textContent = text;
}

function updateStatusPill(data) {
  var pill = $("#statusPill");
  var text = $("#statusText");
  if (!pill || !text) return;
  pill.className = "status-pill is-ok";
  text.textContent = "服务在线 · " + (data.model || "模型已就绪");
}

function applyHealth(data) {
  appReady = true;
  updateStatusPill(data);
  if (data && data.key_configured === false) {
    var pill = $("#statusPill");
    if (pill) {
      pill.className = "status-pill is-warn";
      $("#statusText").textContent = "未配置 API Key";
    }
  }
  var waiters = wake.waiters.slice();
  wake.waiters = [];
  waiters.forEach(function (fn) { try { fn(); } catch (e) {} });
}

function startWake(messageText) {
  if (wake.running) return;
  wake.running = true;
  wake.gen += 1;
  wake.attempts = 0;
  wake.startedAt = Date.now();

  var overlay = $("#wakeOverlay");
  if (overlay) {
    // 本地/热启动很快，避免遮罩一闪而过影响观感
    clearTimeout(wake.revealTimer);
    wake.revealTimer = setTimeout(function () {
      if (wake.running) overlay.classList.remove("is-hidden");
    }, 600);
  }
  var retryBtn = $("#wakeRetryBtn");
  if (retryBtn) retryBtn.classList.add("hidden");
  if (messageText) setWakeText(messageText);

  wake.tickTimer = setInterval(function () {
    var timerEl = $("#wakeTimer");
    if (timerEl) timerEl.textContent = Math.round((Date.now() - wake.startedAt) / 1000) + "s";
  }, 500);

  attemptWake();
}

function attemptWake() {
  if (!wake.running) return;
  var gen = wake.gen;
  wake.attempts += 1;
  setWakeText(wake.attempts === 1
    ? "正在连接服务器…"
    : "正在唤醒服务（第 " + wake.attempts + " 次尝试）…");
  setWakeBar(8 + Math.min(70, wake.attempts * 8));

  probeHealth()
    .then(function (data) {
      if (gen !== wake.gen) return;
      wake.running = false;
      if (wake.tickTimer) clearInterval(wake.tickTimer);
      clearTimeout(wake.revealTimer);
      setWakeBar(100);
      setWakeText("服务已就绪，正在加载…");
      applyHealth(data);
      setTimeout(function () {
        var overlay = $("#wakeOverlay");
        if (overlay) overlay.classList.add("is-hidden");
      }, 420);
    })
    .catch(function () {
      if (gen !== wake.gen || !wake.running) return;
      if (wake.attempts >= 8) {
        var retryBtn = $("#wakeRetryBtn");
        if (retryBtn) retryBtn.classList.remove("hidden");
        setWakeText("服务器唤醒较慢，可点“立即重试”，或稍后刷新页面");
      }
      var delay = Math.min(5000, 700 + wake.attempts * 450);
      setTimeout(function () {
        if (gen === wake.gen) attemptWake();
      }, delay);
    });
}

function wakeUp() {
  if (appReady) return Promise.resolve();
  return new Promise(function (resolve) {
    wake.waiters.push(resolve);
    if (!wake.running) startWake("服务唤醒中，请稍候");
  });
}

/* ---------------- 视角切换 ---------------- */
function setView(name) {
  $all(".view").forEach(function (view) {
    view.classList.toggle("is-active", view.id === "view-" + name);
  });
  $all(".nav-btn").forEach(function (btn) {
    btn.classList.toggle("is-active", btn.getAttribute("data-view") === name);
  });
  window.scrollTo({ top: 0, behavior: "smooth" });
  if (name === "cases" && !state.cases.length) loadCases();
  if (name === "diagnose" && !topo.loaded) loadTopology();
  if (name === "diagnose") {
    renderManualFlows();
    updateImportMeta("");
  }
}

/* ---------------- 案例库 ---------------- */
function loadCases() {
  return withWakeRetry(function () {
    return apiFetch("/api/cases");
  }).then(function (data) {
    state.cases = Array.isArray(data.cases) ? data.cases : [];
    updateStats();
    buildFilters();
    renderCases();
  }).catch(function (err) {
    toast(friendlyError(err));
  });
}

function updateStats() {
  var brands = {};
  var systems = {};
  state.cases.forEach(function (item) {
    if (item.brand) brands[item.brand] = 1;
    (item.systems || []).forEach(function (sys) { systems[sys] = 1; });
  });
  var setText = function (id, value) {
    var el = $(id);
    if (el) el.textContent = value;
  };
  setText("#statCases", state.cases.length);
  setText("#statBrands", Object.keys(brands).length);
  setText("#statSystems", Object.keys(systems).length);
}

function collectFacet(key) {
  var map = {};
  var order = [];
  state.cases.forEach(function (item) {
    var values;
    if (key === "code") values = item.codes || [];
    else if (key === "system") values = item.systems || [];
    else if (key === "tag") values = item.tags || [];
    else values = [item[key]];
    values.forEach(function (value) {
      if (!value) return;
      if (!map[value]) { map[value] = 0; order.push(value); }
      map[value] += 1;
    });
  });
  order.sort(function (a, b) {
    if (map[b] !== map[a]) return map[b] - map[a];
    return String(a).localeCompare(String(b), "zh-CN");
  });
  return order;
}

function renderChipGroup(container, values, activeValue, onPick, max) {
  if (!container) return;
  var list = values.slice(0, max || 40);
  var html = ['<button class="chip' + (activeValue === "全部" ? " is-active" : "") + '" data-value="全部" type="button">全部</button>'];
  list.forEach(function (value) {
    html.push('<button class="chip' + (value === activeValue ? " is-active" : "") + '" data-value="' + escapeHtml(value) + '" type="button">' + escapeHtml(value) + "</button>");
  });
  container.innerHTML = html.join("");
  container.onclick = function (event) {
    var btn = event.target.closest(".chip");
    if (!btn) return;
    onPick(btn.getAttribute("data-value"));
  };
}

function buildFilters() {
  renderChipGroup($("#brandChips"), collectFacet("brand"), state.filters.brand, function (value) {
    state.filters.brand = value;
    buildFilters();
    renderCases();
  });
  renderChipGroup($("#systemChips"), collectFacet("system"), state.filters.system, function (value) {
    state.filters.system = value;
    buildFilters();
    renderCases();
  });
  renderChipGroup($("#codeChips"), collectFacet("code"), state.filters.code, function (value) {
    state.filters.code = value;
    buildFilters();
    renderCases();
  }, 14);
  renderChipGroup($("#tagChips"), collectFacet("tag"), state.filters.tag, function (value) {
    state.filters.tag = value;
    buildFilters();
    renderCases();
  }, 16);
}

function matchCase(item) {
  var f = state.filters;
  if (f.brand !== "全部" && item.brand !== f.brand) return false;
  if (f.system !== "全部" && (item.systems || []).indexOf(f.system) === -1) return false;
  if (f.code !== "全部" && (item.codes || []).indexOf(f.code) === -1) return false;
  if (f.tag !== "全部" && (item.tags || []).indexOf(f.tag) === -1) return false;
  if (f.keyword) {
    var haystack = [
      item.title, item.brand, item.model, item.year, item.symptom, item.diagnosis,
      item.topology, item.result, item.safety,
      (item.codes || []).join(" "),
      (item.systems || []).join(" "),
      (item.tags || []).join(" "),
      (item.steps || []).join(" ")
    ].join(" ").toLowerCase();
    if (haystack.indexOf(f.keyword) === -1) return false;
  }
  return true;
}

function renderCases() {
  var grid = $("#caseGrid");
  var empty = $("#casesEmpty");
  if (!grid) return;

  var list = state.cases.filter(matchCase);
  var count = $("#filterCount");
  if (count) count.textContent = "共 " + list.length + " 条案例" + (list.length !== state.cases.length ? "（已筛选，总计 " + state.cases.length + " 条）" : "");

  if (!list.length) {
    grid.innerHTML = "";
    if (empty) empty.classList.remove("hidden");
    return;
  }
  if (empty) empty.classList.add("hidden");

  grid.innerHTML = list.map(function (item) {
    var tags = [];
    if (item.brand) tags.push('<span class="tag tag-brand">' + escapeHtml(item.brand) + "</span>");
    if (item.source === "user") tags.push('<span class="tag tag-user">自建案例</span>');
    (item.systems || []).slice(0, 2).forEach(function (sys) {
      tags.push('<span class="tag tag-sys">' + escapeHtml(sys) + "</span>");
    });
    var codes = (item.codes || []).slice(0, 3).map(function (code) {
      return '<span class="code-pill">' + escapeHtml(code) + "</span>";
    }).join("");
    return [
      '<article class="case-card" data-id="' + escapeHtml(item.id) + '" tabindex="0" role="button">',
      '<div class="card-head">' + tags.join("") + "</div>",
      '<h3 class="card-title">' + escapeHtml(item.title) + "</h3>",
      '<p class="card-symptom">' + escapeHtml(item.symptom) + "</p>",
      '<div class="card-foot">' + codes + '<span class="card-more">查看排查流程 →</span></div>',
      "</article>"
    ].join("");
  }).join("");
}

function openCase(id) {
  var item = null;
  for (var i = 0; i < state.cases.length; i++) {
    if (state.cases[i].id === id) { item = state.cases[i]; break; }
  }
  if (!item) return;
  state.currentCase = item;

  $("#modalKicker").textContent = [item.brand, item.model, item.year].filter(Boolean).join(" · ") || "维修案例";
  $("#modalTitle").textContent = item.title;

  var html = [];
  html.push('<div class="detail-meta">');
  (item.systems || []).forEach(function (sys) { html.push('<span class="tag tag-sys">' + escapeHtml(sys) + "</span>"); });
  (item.codes || []).forEach(function (code) { html.push('<span class="code-pill">' + escapeHtml(code) + "</span>"); });
  (item.tags || []).slice(0, 5).forEach(function (tag) { html.push('<span class="tag">' + escapeHtml(tag) + "</span>"); });
  html.push("</div>");

  html.push('<div class="detail-block"><h3>故障现象</h3><p>' + escapeHtml(item.symptom) + "</p></div>");

  if (item.topology) {
    html.push('<div class="detail-block"><h3>拓扑 / 故障码说明</h3><p>' + escapeHtml(item.topology) + "</p></div>");
  }
  if (item.diagnosis) {
    html.push('<div class="detail-block"><h3>诊断思路</h3><p>' + escapeHtml(item.diagnosis) + "</p></div>");
  }
  if ((item.steps || []).length) {
    html.push('<div class="detail-block"><h3>排查步骤</h3><ol>');
    item.steps.forEach(function (step) { html.push("<li>" + escapeHtml(step) + "</li>"); });
    html.push("</ol></div>");
  }
  if (item.result) {
    html.push('<div class="detail-block"><h3>维修结果</h3><p>' + escapeHtml(item.result) + "</p></div>");
  }
  if (item.safety) {
    html.push('<div class="detail-block safety"><h3>安全注意事项</h3><p>' + escapeHtml(item.safety) + "</p></div>");
  }

  $("#modalBody").innerHTML = html.join("");
  $("#caseModal").classList.remove("hidden");
  document.body.style.overflow = "hidden";
}

function closeCase() {
  $("#caseModal").classList.add("hidden");
  document.body.style.overflow = "";
}

function caseSpeakText(item) {
  if (!item) return "";
  var lines = [item.title];
  if (item.symptom) lines.push("故障现象：" + item.symptom);
  if ((item.steps || []).length) {
    lines.push("排查步骤如下：");
    item.steps.forEach(function (step, index) {
      lines.push("第" + (index + 1) + "步，" + step);
    });
  }
  if (item.result) lines.push("维修结果：" + item.result);
  if (item.safety) lines.push("安全提醒：" + item.safety);
  return lines.join("。");
}

/* ---------------- 图片处理 ---------------- */
function readFileAsDataURL(file) {
  return new Promise(function (resolve, reject) {
    var reader = new FileReader();
    reader.onload = function () { resolve(String(reader.result || "")); };
    reader.onerror = function () { reject(new Error("图片读取失败，请重新选择。")); };
    reader.readAsDataURL(file);
  });
}

/* 压缩到最大宽度 1280、JPEG 0.8、500KB 以内，避免手机原图请求失败 */
function compressImage(dataUrl, maxWidth, quality) {
  return new Promise(function (resolve, reject) {
    var img = new Image();
    img.onload = function () {
      try {
        var sourceWidth = img.naturalWidth || img.width;
        var sourceHeight = img.naturalHeight || img.height;
        if (!sourceWidth || !sourceHeight) throw new Error("图片尺寸无效");

        var targetWidth = Math.min(sourceWidth, maxWidth || 1280);
        var currentQuality = quality || 0.8;
        var maxBytes = 500 * 1024;
        var canvas = document.createElement("canvas");
        var ctx = canvas.getContext("2d");
        var output = "";

        for (var attempt = 0; attempt < 8; attempt++) {
          canvas.width = Math.max(1, Math.round(targetWidth));
          canvas.height = Math.max(1, Math.round(sourceHeight * canvas.width / sourceWidth));
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          output = canvas.toDataURL("image/jpeg", currentQuality);
          var bytes = Math.ceil((output.length - output.indexOf(",") - 1) * 0.75);
          if (bytes <= maxBytes) break;
          if (currentQuality > 0.5) {
            currentQuality = Math.max(0.5, currentQuality - 0.1);
          } else if (targetWidth > 640) {
            targetWidth = Math.max(640, Math.round(targetWidth * 0.85));
          } else {
            break;
          }
        }
        resolve(output);
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = function () { reject(new Error("图片解码失败，请换一张 JPG/PNG 图片。")); };
    img.src = dataUrl;
  });
}

var MAX_IMAGES = 4;

function hasImages() {
  return state.images.length > 0;
}

function totalImageBytes() {
  return state.images.reduce(function (sum, item) { return sum + (item.bytes || 0); }, 0);
}

function renderImageGallery() {
  var gallery = $("#shotGallery");
  if (!gallery) return;
  if (!state.images.length) {
    $("#uploaderPreview").classList.add("hidden");
    $("#uploaderEmpty").classList.remove("hidden");
    $("#previewMeta").textContent = "";
    return;
  }
  $("#uploaderEmpty").classList.add("hidden");
  $("#uploaderPreview").classList.remove("hidden");
  gallery.innerHTML = state.images.map(function (item, index) {
    return '<figure class="shot-item">' +
      '<img src="' + item.dataUrl + '" alt="电路图 ' + (index + 1) + '" />' +
      '<span class="shot-index">' + (index + 1) + "</span>" +
      '<button class="shot-del" type="button" data-img="' + escapeHtml(item.id) + '" aria-label="删除这张图">✕</button>' +
      "</figure>";
  }).join("");
  $("#previewMeta").textContent = "已上传 " + state.images.length + " / " + MAX_IMAGES +
    " 张，合计 " + formatBytes(totalImageBytes());
}

function addImageFile(file) {
  if (!file) return Promise.resolve();
  if (!/^image\//.test(file.type)) {
    toast("请选择图片文件（JPG/PNG）");
    return Promise.resolve();
  }
  if (state.images.length >= MAX_IMAGES) {
    toast("最多上传 " + MAX_IMAGES + " 张，请先删除不用的图");
    return Promise.resolve();
  }
  return readFileAsDataURL(file)
    .then(function (dataUrl) { return compressImage(dataUrl, 1280, 0.8); })
    .then(function (compressed) {
      state.images.push({
        id: "img-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
        dataUrl: compressed,
        bytes: Math.ceil((compressed.length - compressed.indexOf(",") - 1) * 0.75)
      });
      renderImageGallery();
      $("#topoResultError").classList.add("hidden");
    })
    .catch(function (err) {
      toast(friendlyError(err));
    });
}

/* 依次压缩，避免手机连续拍照时内存暴涨 */
function handleImageFiles(fileList) {
  var files = Array.prototype.slice.call(fileList || []);
  if (!files.length) return;
  var chain = Promise.resolve();
  files.forEach(function (file) {
    chain = chain.then(function () { return addImageFile(file); });
  });
  chain.then(function () {
    if (state.images.length >= MAX_IMAGES) toast("已达 " + MAX_IMAGES + " 张上限");
  });
}

function removeImage(id) {
  state.images = state.images.filter(function (item) { return item.id !== id; });
  renderImageGallery();
}

function clearImages() {
  state.images = [];
  renderImageGallery();
  $("#fileInput").value = "";
  $("#cameraInput").value = "";
}

/* ---------------- 拓扑图 + 数据流录入 ---------------- */
var TOPO_STATUS = {
  normal: { label: "正常", cls: "is-normal" },
  fault: { label: "有故障", cls: "is-fault" },
  noresp: { label: "无应答", cls: "is-noresp" },
  unscanned: { label: "未扫描", cls: "is-unscanned" }
};

var topo = {
  loaded: false,
  loading: false,
  presetName: "",
  vehicle: {},
  presetVehicle: {},
  legend: [],
  segments: [],
  templates: {},
  samples: {},
  preset: {},
  baseline: {},
  activeId: "",
  drawer: null
};

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value == null ? null : value));
}

function statusMeta(status) {
  return TOPO_STATUS[status] || TOPO_STATUS.unscanned;
}

function findNode(id) {
  for (var i = 0; i < topo.segments.length; i++) {
    var seg = topo.segments[i];
    for (var j = 0; j < seg.nodes.length; j++) {
      if (seg.nodes[j].id === id) return { segment: seg, node: seg.nodes[j] };
    }
  }
  return null;
}

function flowRows(node) {
  if (!Array.isArray(node.dataFlow)) node.dataFlow = [];
  return node.dataFlow;
}

/* 只有填了数值的行才算“已录入数据流” */
function filledRows(node) {
  return flowRows(node).filter(function (row) {
    return row && String(row.value == null ? "" : row.value).trim() !== "";
  });
}

/* ---------------- 现场状态本地记忆（刷新后不回落预置故障状态） ---------------- */
var TOPO_STORE_KEY = "nev.topology.v4";
var TOPO_STORE_LEGACY_KEYS = ["nev.topology.v3", "nev.topology.v2", "nev.topology.v1"];
var LEGACY_VCU_NAMES = ["加速踏板开度", "请求扭矩", "实际扭矩"];
var LEGACY_BMS_NAMES = ["单体最高电压", "单体最低电压", "主正继电器请求"];
var LEGACY_OBC_NAMES = ["CP 占空比", "工作状态（OBC）", "充电使能状态"];
var BMS_EXTRA_ROWS = [
  { name: "底端荷电状态(SOC)最低温度", value: "16", unit: "℃", range: "-40...160", note: "原图 16℃" },
  { name: "底端荷电状态(SOC)最高电压", value: "3.257", unit: "V", range: "0...5，磷酸铁锂单节约 3.0~3.65V", note: "原图 3.257V" },
  { name: "底端荷电状态(SOC)最低电压", value: "3.248", unit: "V", range: "0...5，磷酸铁锂单节约 3.0~3.65V", note: "原图 3.248V" },
  { name: "顶端荷电状态(SOC)最高温度", value: "27", unit: "℃", range: "-40...160", note: "原图 27℃" },
  { name: "顶端荷电状态(SOC)最低温度", value: "27", unit: "℃", range: "-40...160", note: "原图 27℃" },
  { name: "顶端荷电状态(SOC)最高电压", value: "3.752", unit: "V", range: "0...5，满充顶端约 3.6~3.75V，偏高需关注", note: "原图 3.752V" },
  { name: "顶端荷电状态(SOC)最低电压", value: "3.422", unit: "V", range: "0...5，磷酸铁锂单节约 3.0~3.65V", note: "原图 3.422V" },
  { name: "DL指标", value: "8407", unit: "-", range: "诊断/记录指标", note: "原图 8407" },
  { name: "记录时间", value: "17053114", unit: "-", range: "记录时间/时间码", note: "原图 17053114" }
];

function defaultChargeMode(name) {
  return String(name || "").toUpperCase() === "BMS" ? "ac" : "unplugged";
}
var topoStoreTimer = null;

function saveTopoState() {
  if (!topo.loaded) return;
  try {
    var payload = {
      savedAt: Date.now(),
      vehicle: readVehicleInputs(),
      manualFlows: state.manualFlows,
      importedFlows: state.importedFlows,
      nodes: []
    };
    topo.segments.forEach(function (seg) {
      seg.nodes.forEach(function (node) {
        payload.nodes.push({
          id: node.id,
          status: node.status,
          faultCount: node.faultCount || 0,
          codes: node.codes || [],
          note: node.note || "",
          chargeMode: node.chargeMode || "unplugged",
          moduleAnalysis: node.moduleAnalysis || null,
          dataFlow: node.dataFlow || []
        });
      });
    });
    localStorage.setItem(TOPO_STORE_KEY, JSON.stringify(payload));
  } catch (err) {
    /* 隐私模式或超出配额时忽略，不影响正常使用 */
  }
}

function saveTopoStateSoon() {
  if (topoStoreTimer) clearTimeout(topoStoreTimer);
  topoStoreTimer = setTimeout(saveTopoState, 400);
}

function restoreTopoState() {
  var raw = null;
  var migrated = false;
  try {
    raw = localStorage.getItem(TOPO_STORE_KEY);
    if (!raw) {
      for (var i = 0; i < TOPO_STORE_LEGACY_KEYS.length && !raw; i++) {
        raw = localStorage.getItem(TOPO_STORE_LEGACY_KEYS[i]);
        if (raw) migrated = true;
      }
    }
  } catch (err) { return false; }
  if (!raw) return false;
  var saved = null;
  try { saved = JSON.parse(raw); } catch (err) { return false; }
  if (!saved || !Array.isArray(saved.nodes) || !saved.nodes.length) return false;

  // 旧版 VCU 7 项 / BMS 15 项示例：清空该模块数据流，打开时自动载入新版完整数据
  saved.nodes.forEach(function (item) {
    if (!item) return;
    var upper = String(item.name || "").toUpperCase();
    if (!Array.isArray(item.dataFlow)) return;
    if (upper === "VCU") {
      var legacyVcu = item.dataFlow.some(function (row) {
        return row && LEGACY_VCU_NAMES.indexOf(String(row.name || "").trim()) >= 0;
      });
      if (legacyVcu) item.dataFlow = [];
      return;
    }
    if (upper === "BMS") {
      var legacyBms = item.dataFlow.length <= 20 && item.dataFlow.some(function (row) {
        return row && LEGACY_BMS_NAMES.indexOf(String(row.name || "").trim()) >= 0;
      });
      if (legacyBms) {
        item.dataFlow = [];
        item.chargeMode = "ac";
        return;
      }
      // 已有 BMS 数据但缺少新增 9 项时自动补齐，保留用户已有修改
      BMS_EXTRA_ROWS.forEach(function (extra) {
        var exists = item.dataFlow.some(function (row) {
          return row && String(row.name || "").trim() === extra.name;
        });
        if (!exists) item.dataFlow.push(Object.assign({}, extra));
      });
      return;
    }
    if (upper === "OBC") {
      var legacyObc = item.dataFlow.length <= 25 && item.dataFlow.some(function (row) {
        return row && LEGACY_OBC_NAMES.indexOf(String(row.name || "").trim()) >= 0;
      });
      if (legacyObc) {
        item.dataFlow = [];
        item.chargeMode = "unplugged";
      }
    }
  });

  var map = {};
  saved.nodes.forEach(function (item) {
    if (item && item.id) map[item.id] = item;
  });

  var restored = 0;
  topo.segments.forEach(function (seg) {
    seg.nodes.forEach(function (node) {
      var item = map[node.id];
      if (!item) return;
      if (TOPO_STATUS[item.status]) node.status = item.status;
      node.faultCount = Math.max(0, parseInt(item.faultCount, 10) || 0);
      node.codes = Array.isArray(item.codes) ? item.codes.slice() : [];
      node.note = item.note || "";
      node.chargeMode = item.chargeMode || "unplugged";
      node.moduleAnalysis = item.moduleAnalysis || null;
      node.dataFlow = Array.isArray(item.dataFlow) ? cloneJson(item.dataFlow) : [];
      restored += 1;
    });
  });

  if (saved.vehicle) applyVehicleInputs(saved.vehicle);
  state.manualFlows = Array.isArray(saved.manualFlows) ? saved.manualFlows : [];
  state.importedFlows = Array.isArray(saved.importedFlows) ? saved.importedFlows : [];
  renderManualFlows();
  updateImportMeta("本地记忆");

  if (migrated) saveTopoState();

  return restored > 0;
}

function loadTopology() {
  if (topo.loaded || topo.loading) return Promise.resolve();
  topo.loading = true;
  return withWakeRetry(function () {
    return apiFetch("/api/topology");
  }).then(function (data) {
    var preset = data.topology || {};
    topo.presetName = preset.presetName || "";
    topo.vehicle = preset.vehicle || {};
    topo.presetVehicle = cloneJson(preset.vehicle || {});
    topo.legend = preset.legend || [];
    topo.templates = preset.flowTemplates || {};
    topo.samples = preset.flowSamples || {};
    topo.scenarios = preset.flowScenarios || {};
    topo.segments = (preset.segments || []).map(function (seg) {
      return {
        id: seg.id,
        name: seg.name,
        role: seg.role || "",
        nodes: (seg.nodes || []).map(function (node) {
          return {
            id: node.id,
            name: node.name,
            status: TOPO_STATUS[node.status] ? node.status : "unscanned",
            faultCount: Number(node.faultCount) || 0,
            codes: Array.isArray(node.codes) ? node.codes.slice() : [],
            dataFlow: Array.isArray(node.dataFlow) ? cloneJson(node.dataFlow) : [],
            note: node.note || ""
          };
        })
      };
    });
    topo.preset = snapshotTopo();
    topo.baseline = snapshotTopo();
    topo.loaded = true;
    applyVehicleInputs(topo.vehicle);
    var restored = restoreTopoState();
    renderTopology();
    if (restored) toast("已恢复上次现场状态（重置拓扑可清空）");
  }).catch(function (err) {
    toast("拓扑预设加载失败：" + friendlyError(err));
  }).then(function () {
    topo.loading = false;
  });
}

function snapshotTopo() {
  var map = {};
  topo.segments.forEach(function (seg) {
    seg.nodes.forEach(function (node) {
      map[node.id] = {
        status: node.status,
        faultCount: node.faultCount,
        codes: node.codes.slice(),
        dataFlow: cloneJson(node.dataFlow),
        note: node.note
      };
    });
  });
  return map;
}

/* 车辆信息：输入框 ↔ topo.vehicle 双向同步 */
function applyVehicleInputs(vehicle) {
  var v = vehicle || {};
  var nameInput = $("#inputVehicleName");
  if (nameInput) {
    nameInput.value = v.name || [v.brand, v.model, v.year].filter(Boolean).join(" ");
  }
  var vinInput = $("#inputVin");
  if (vinInput) vinInput.value = v.vin || "";
  var verInput = $("#inputDiagVersion");
  if (verInput) verInput.value = v.diagVersion || "";
  var totalInput = $("#inputFaultTotal");
  if (totalInput) totalInput.value = v.faultCodeTotal != null ? String(v.faultCodeTotal) : "0";
}

function readVehicleInputs() {
  var name = $("#inputVehicleName") ? $("#inputVehicleName").value.trim() : "";
  var parts = name.split(/\s+/).filter(Boolean);
  var yearMatch = name.match(/(19|20)\d{2}/);
  var totalValue = $("#inputFaultTotal") ? parseInt($("#inputFaultTotal").value, 10) : 0;

  topo.vehicle = {
    name: name,
    brand: parts[0] || "",
    model: parts.slice(1).join(" "),
    year: yearMatch ? yearMatch[0] : "",
    vin: $("#inputVin") ? $("#inputVin").value.trim() : "",
    diagVersion: $("#inputDiagVersion") ? $("#inputDiagVersion").value.trim() : "",
    faultCodeTotal: isNaN(totalValue) || totalValue < 0 ? 0 : totalValue
  };
  return topo.vehicle;
}

function renderTopology() {
  var presetBtn = $("#btnPresetTopo");
  if (presetBtn) {
    presetBtn.textContent = "载入诊断仪原图示例";
    presetBtn.title = topo.presetName || "载入 IPB/BSC 1、DMCU 2 的故障演示状态";
  }

  renderTopoLegend();
  renderTopoBoard();
  updateTopoCounters();
}

function renderTopoLegend() {
  var box = $("#topoLegend");
  if (!box) return;
  var legend = topo.legend.length ? topo.legend : [
    { label: "正常", color: "#35c46a", desc: "通信正常，无故障码" },
    { label: "有故障", color: "#ff8c28", desc: "模块内存储故障码" },
    { label: "无应答", color: "#3a3f47", desc: "扫描不到，查供电/搭铁/CAN/模块" },
    { label: "未扫描", color: "#8b949e", desc: "本次扫描未覆盖" }
  ];
  box.innerHTML = legend.map(function (item) {
    return '<span class="legend-item"><i class="legend-dot" style="background:' + escapeHtml(item.color) + '"></i>' +
      escapeHtml(item.label) +
      '<span style="color:#77848f"> · ' + escapeHtml(item.desc || "") + "</span></span>";
  }).join("");
}

function renderTopoBoard() {
  var board = $("#topoBoard");
  if (!board) return;
  if (!topo.segments.length) {
    board.innerHTML = '<p class="flow-empty">拓扑数据加载中…</p>';
    return;
  }
  board.innerHTML = topo.segments.map(function (seg) {
    var nodes = seg.nodes.map(function (node) {
      var meta = statusMeta(node.status);
      var badge = node.status === "fault" && node.faultCount > 0
        ? '<span class="node-badge">' + escapeHtml(node.faultCount) + "</span>"
        : "";
      var flows = filledRows(node).length;
      var flowFlag = flows ? '<span class="node-flow">流' + flows + "</span>" : "";
      return '<button class="topo-node ' + meta.cls + (topo.activeId === node.id ? " is-active" : "") +
        '" data-node="' + escapeHtml(node.id) + '" type="button" title="' +
        escapeHtml(node.name + " · " + meta.label) + '">' +
        '<span class="node-dot"></span><span class="node-name">' + escapeHtml(node.name) + "</span>" +
        badge + flowFlag + "</button>";
    }).join("");
    return '<div class="topo-row"><div class="topo-rail"><span class="rail-name">' + escapeHtml(seg.name) + "</span>" +
      '<span class="rail-role">' + escapeHtml(seg.role) + '</span></div><div class="topo-nodes">' + nodes + "</div></div>";
  }).join("");
}

function updateTopoCounters() {
  var changed = 0;
  var flowTotal = 0;
  var faultSum = 0;
  topo.segments.forEach(function (seg) {
    seg.nodes.forEach(function (node) {
      var def = topo.baseline[node.id];
      if (def) {
        if (def.status !== node.status ||
          def.faultCount !== node.faultCount ||
          (def.codes || []).join(",") !== (node.codes || []).join(",")) {
          changed += 1;
        }
      }
      flowTotal += filledRows(node).length;
      if (node.status === "fault") faultSum += Number(node.faultCount) || 0;
    });
  });
  topo.faultSum = faultSum;
  var changedEl = $("#topoChanged");
  if (changedEl) changedEl.textContent = changed + " 个";
  var flowEl = $("#topoFlowCount");
  if (flowEl) flowEl.textContent = flowTotal + " 项";
}

var CHARGE_MODES = {
  unplugged: "未插充电枪",
  ac: "插上交流充电枪",
  dc: "插上直流充电枪"
};

function chargeModeLabel(mode) {
  return CHARGE_MODES[mode] || CHARGE_MODES.unplugged;
}

function scenarioOf(name, mode) {
  var group = topo.scenarios && topo.scenarios[name];
  if (!group) return null;
  var rows = group[mode];
  return Array.isArray(rows) && rows.length ? rows : null;
}

function templateOf(name) {
  return topo.templates[name] || topo.templates.default || [];
}

/* ---------------- 模块编辑抽屉 ---------------- */
function openNodeDrawer(id) {
  var found = findNode(id);
  if (!found) return;
  topo.activeId = id;
  topo.drawer = {
    id: id,
    name: found.node.name,
    segment: found.segment.name,
    status: found.node.status,
    faultCount: found.node.faultCount || 0,
    codesText: (found.node.codes || []).join(", "),
    note: found.node.note || "",
    chargeMode: found.node.chargeMode || defaultChargeMode(found.node.name),
    analysis: found.node.moduleAnalysis ? cloneJson(found.node.moduleAnalysis) : null,
    dataFlow: cloneJson(flowRows(found.node))
  };

  $("#drawerTitle").textContent = found.node.name;
  $("#drawerKicker").textContent = found.segment.name + " · " + found.segment.role;
  $("#drawerFaultCount").value = topo.drawer.faultCount;
  $("#drawerCodes").value = topo.drawer.codesText;
  $("#drawerNote").value = topo.drawer.note;

  var names = templateOf(found.node.name).map(function (row) { return row.name; }).filter(Boolean);
  $("#drawerFlowTip").textContent = names.length
    ? "参考参数：" + names.join(" / ") + "。可增删任意行，没数值的行不会提交。"
    : "可自由填写任意参数名与数值。";

  // 打开即自动载入当前工况的完整参考数据流（无数据或旧版 VCU 7 项时）
  var hasRows = topo.drawer.dataFlow.some(function (row) {
    return row && String(row.value == null ? "" : row.value).trim() !== "";
  });
  var legacyVcu = found.node.name.toUpperCase() === "VCU" && topo.drawer.dataFlow.some(function (row) {
    return row && LEGACY_VCU_NAMES.indexOf(String(row.name || "").trim()) >= 0;
  });
  if (!hasRows || legacyVcu) {
    var preset = scenarioOf(found.node.name, topo.drawer.chargeMode) ||
      topo.samples[found.node.name] || templateOf(found.node.name);
    if (preset && preset.length) {
      found.node.dataFlow = cloneJson(preset);
      found.node.chargeMode = topo.drawer.chargeMode;
      topo.drawer.dataFlow = cloneJson(preset);
      saveTopoState();
    }
  }

  renderStatusPicker();
  renderChargeModePicker();
  renderFlowRows();
  renderModuleAnalysis();
  renderTopoBoard();
  $("#nodeDrawer").classList.remove("hidden");
  document.body.style.overflow = "hidden";
}

/* ---------------- 单模块 AI 分析 ---------------- */
function setModuleAiHtml(html) {
  var el = $("#moduleAiBody");
  if (el) el.innerHTML = html;
}

function moduleAnalysisText() {
  var a = topo.drawer && topo.drawer.analysis;
  if (!a || a.loading || a.error) return "";
  var s = a.structured || {};
  if (!s || !Object.keys(s).length) return a.raw || "";
  var lines = [];
  lines.push("【" + topo.drawer.name + "】工况：" + chargeModeLabel(a.chargeMode || (topo.drawer && topo.drawer.chargeMode)));
  if (s.overall) lines.push("结论：" + s.overall);
  if (s.summary) lines.push("摘要：" + s.summary);
  (s.abnormalItems || []).forEach(function (item) {
    lines.push("- 异常 " + (item.parameter || "") + " " + (item.value || "") +
      (item.reference ? "（参考：" + item.reference + "）" : "") +
      "：" + (item.reason || item.judgement || ""));
  });
  (s.contradictions || []).forEach(function (t) { lines.push("- 矛盾：" + t); });
  (s.causes || []).forEach(function (t) { lines.push("- 可能原因：" + t); });
  (s.nextSteps || []).forEach(function (t, i) { lines.push((i + 1) + ". " + t); });
  if (s.safety) lines.push("安全：" + s.safety);
  return lines.join("\n");
}

function renderModuleAnalysis() {
  if (!topo.drawer) return;
  var a = topo.drawer.analysis;
  if (!a) {
    setModuleAiHtml('<p class="module-ai-idle">选择工况后点“载入示例”会自动分析当前模块；手动改完数据可点“重新分析当前模块”。</p>');
    return;
  }
  if (a.loading) {
    setModuleAiHtml('<p class="module-ai-loading">AI 正在分析 ' + escapeHtml(topo.drawer.name) + '…</p>');
    return;
  }
  if (a.error) {
    setModuleAiHtml('<p class="module-ai-error">当前模块分析失败，可稍后重试。</p>' +
      (a.message ? '<p class="module-ai-sub">' + escapeHtml(a.message) + "</p>" : ""));
    return;
  }

  var s = a.structured || {};
  if (!s || !Object.keys(s).length) {
    setModuleAiHtml('<pre class="module-ai-raw">' + escapeHtml(a.raw || "模型未返回结构化内容") + "</pre>");
    return;
  }

  var html = [];
  html.push('<div class="module-ai-head">' +
    '<span class="module-ai-badge">' + escapeHtml(chargeModeLabel(a.chargeMode)) + "</span>" +
    '<span class="module-ai-overall is-' + escapeHtml(s.overall === "正常" ? "ok" : (s.overall === "数据不足" ? "na" : "bad")) + '">' +
    escapeHtml(s.overall || "结论未知") + "</span></div>");
  if (s.summary) html.push('<p class="module-ai-summary">' + escapeHtml(s.summary) + "</p>");
  if ((s.abnormalItems || []).length) {
    html.push('<p class="module-ai-label">异常 / 矛盾项</p><ul class="module-ai-list">');
    s.abnormalItems.forEach(function (item) {
      html.push("<li><b>" + escapeHtml(item.parameter || "") + "</b> " + escapeHtml(String(item.value || "")) +
        (item.reference ? '<span class="module-ai-ref">参考 ' + escapeHtml(item.reference) + "</span>" : "") +
        "：" + escapeHtml(item.reason || item.judgement || "") + "</li>");
    });
    html.push("</ul>");
  }
  if ((s.contradictions || []).length) {
    html.push('<p class="module-ai-label">工况矛盾点</p><ul class="module-ai-list">');
    s.contradictions.forEach(function (t) { html.push("<li>" + escapeHtml(t) + "</li>"); });
    html.push("</ul>");
  }
  if ((s.causes || []).length) {
    html.push('<p class="module-ai-label">可能原因</p><ul class="module-ai-list">');
    s.causes.forEach(function (t) { html.push("<li>" + escapeHtml(t) + "</li>"); });
    html.push("</ul>");
  }
  if ((s.nextSteps || []).length) {
    html.push('<p class="module-ai-label">下一步</p><ol class="module-ai-list">');
    s.nextSteps.forEach(function (t) { html.push("<li>" + escapeHtml(t) + "</li>"); });
    html.push("</ol>");
  }
  if (s.safety) html.push('<p class="module-ai-safety">' + escapeHtml(s.safety) + "</p>");
  setModuleAiHtml(html.join(""));
}

function runModuleAnalysis() {
  if (!topo.drawer) return;
  var rows = topo.drawer.dataFlow.filter(function (row) {
    return row && String(row.value == null ? "" : row.value).trim() !== "";
  });
  if (!rows.length) {
    toast("先填写至少一项数据流（可点“载入示例”）");
    return;
  }

  var codes = $("#drawerCodes").value.split(/[,，、;；\s]+/).filter(Boolean);
  var faultCount = parseInt($("#drawerFaultCount").value, 10);

  topo.drawer.analysis = { loading: true, chargeMode: topo.drawer.chargeMode };
  renderModuleAnalysis();

  apiFetch("/api/analyze-module", {
    method: "POST",
    timeout: 130000,
    body: {
      vehicle: readVehicleInputs(),
      module: {
        name: topo.drawer.name,
        segment: topo.drawer.segment,
        status: topo.drawer.status,
        faultCount: isNaN(faultCount) || faultCount < 0 ? 0 : faultCount,
        codes: codes,
        note: $("#drawerNote").value.trim()
      },
      chargeMode: topo.drawer.chargeMode,
      dataFlow: rows.map(function (row) {
        return {
          name: String(row.name || "").trim(),
          value: String(row.value == null ? "" : row.value).trim(),
          unit: String(row.unit || "").trim(),
          range: String(row.range || "").trim(),
          note: String(row.note || "").trim()
        };
      })
    }
  }).then(function (data) {
    if (!topo.drawer) return;
    topo.drawer.analysis = {
      chargeMode: topo.drawer.chargeMode,
      at: Date.now(),
      structured: data.structured || null,
      raw: data.raw || ""
    };
    renderModuleAnalysis();
    toast("当前模块分析完成");
  }).catch(function (err) {
    if (!topo.drawer) return;
    topo.drawer.analysis = { error: true, message: err && err.message ? err.message : "网络异常" };
    renderModuleAnalysis();
  });
}

function renderChargeModePicker() {
  if (!topo.drawer) return;
  var mode = topo.drawer.chargeMode || "unplugged";
  Array.prototype.forEach.call(document.querySelectorAll("#chargeModePicker .charge-opt"), function (btn) {
    btn.classList.toggle("is-on", btn.getAttribute("data-mode") === mode);
  });
  var tip = $("#drawerFlowTip");
  if (tip) {
    tip.textContent = "当前工况：" + chargeModeLabel(mode) + "。已自动载入当前工况完整参考数据流（" +
      topo.drawer.dataFlow.length + " 项），可直接修改数值。";
  }
}

function renderStatusPicker() {
  if (!topo.drawer) return;
  Array.prototype.forEach.call(document.querySelectorAll("#statusPicker .status-opt"), function (btn) {
    btn.classList.toggle("is-on", btn.getAttribute("data-status") === topo.drawer.status);
  });
}

function renderFlowRows() {
  var table = $("#flowTable");
  if (!table || !topo.drawer) return;
  var rows = topo.drawer.dataFlow;
  if (!rows.length) rows.push({ name: "", value: "", unit: "", range: "", note: "" });

  table.innerHTML = rows.map(function (row, index) {
    return '<div class="flow-row" data-row="' + index + '">' +
      '<input class="flow-input" data-field="name" placeholder="参数名" value="' + escapeHtml(row.name || "") + '" />' +
      '<input class="flow-input" data-field="value" placeholder="实测值" inputmode="decimal" value="' + escapeHtml(row.value == null ? "" : row.value) + '" />' +
      '<input class="flow-input" data-field="unit" placeholder="单位" value="' + escapeHtml(row.unit || "") + '" />' +
      '<input class="flow-input" data-field="range" placeholder="正常范围/参考值" value="' + escapeHtml(row.range || "") + '" />' +
      '<input class="flow-input" data-field="note" placeholder="备注" value="' + escapeHtml(row.note || "") + '" />' +
      '<button class="flow-del" type="button" data-del="' + index + '" aria-label="删除这一行">✕</button>' +
      "</div>";
  }).join("");
}

function saveDrawer() {
  if (!topo.drawer) return;
  var found = findNode(topo.drawer.id);
  if (!found) return closeDrawer();

  var node = found.node;
  node.status = topo.drawer.status;
  node.chargeMode = topo.drawer.chargeMode || "unplugged";

  var count = parseInt($("#drawerFaultCount").value, 10);
  node.faultCount = isNaN(count) || count < 0 ? 0 : count;

  node.codes = $("#drawerCodes").value
    .split(/[,，、;；\s]+/)
    .map(function (code) { return code.trim().toUpperCase(); })
    .filter(Boolean);

  node.note = $("#drawerNote").value.trim();
  node.moduleAnalysis = topo.drawer.analysis && !topo.drawer.analysis.loading
    ? cloneJson(topo.drawer.analysis)
    : (found.node.moduleAnalysis || null);
  node.dataFlow = topo.drawer.dataFlow
    .filter(function (row) {
      return row && (String(row.name || "").trim() || String(row.value || "").trim() ||
        String(row.range || "").trim() || String(row.note || "").trim());
    })
    .map(function (row) {
      return {
        name: String(row.name || "").trim(),
        value: String(row.value == null ? "" : row.value).trim(),
        unit: String(row.unit || "").trim(),
        range: String(row.range || "").trim(),
        note: String(row.note || "").trim()
      };
    });

  closeDrawer();
  renderTopology();
  saveTopoState();
  toast(node.name + " 已更新");
}

function closeDrawer() {
  topo.activeId = "";
  topo.drawer = null;
  var drawer = $("#nodeDrawer");
  if (drawer) drawer.classList.add("hidden");
  document.body.style.overflow = "";
  renderTopoBoard();
}

/* 真正的干净重置：全部节点正常、清角标、清故障码、清数据流、故障总数归 0 */
function resetTopology() {
  if (!topo.loaded) return;
  if (topo.drawer) closeDrawer();

  topo.segments.forEach(function (seg) {
    seg.nodes.forEach(function (node) {
      node.status = "normal";
      node.faultCount = 0;
      node.codes = [];
      node.dataFlow = [];
      node.note = "";
    });
  });

  var totalInput = $("#inputFaultTotal");
  if (totalInput) totalInput.value = "0";
  if (topo.vehicle) topo.vehicle.faultCodeTotal = 0;

  topo.baseline = snapshotTopo();
  renderTopology();
  $("#topoResult").classList.add("hidden");
  $("#topoResultError").classList.add("hidden");
  $("#topoResultIdle").classList.remove("hidden");
  saveTopoState();
  toast("拓扑已重置为无故障初始状态");
}

/* 仅此按钮会恢复 IPB/BSC 1、DMCU 2 的诊断仪原图演示状态 */
function loadPresetTopology() {
  if (!topo.loaded) return;
  if (topo.drawer) closeDrawer();

  topo.segments.forEach(function (seg) {
    seg.nodes.forEach(function (node) {
      var def = topo.preset[node.id];
      if (!def) return;
      node.status = def.status;
      node.faultCount = def.faultCount;
      node.codes = def.codes.slice();
      node.dataFlow = [];
      node.note = "";
    });
  });

  topo.vehicle = cloneJson(topo.presetVehicle);
  applyVehicleInputs(topo.vehicle);
  readVehicleInputs();

  topo.baseline = snapshotTopo();
  renderTopology();
  $("#topoResult").classList.add("hidden");
  $("#topoResultError").classList.add("hidden");
  $("#topoResultIdle").classList.remove("hidden");
  saveTopoState();
  toast("已载入诊断仪原图示例（IPB/BSC 1、DMCU 2）");
}

function clearAllFlows() {
  if (!topo.loaded) return;
  if (topo.drawer) closeDrawer();
  var count = 0;
  topo.segments.forEach(function (seg) {
    seg.nodes.forEach(function (node) {
      count += filledRows(node).length;
      node.dataFlow = [];
    });
  });
  renderTopology();
  saveTopoState();
  toast(count ? "已清空 " + count + " 项数据流" : "当前没有已录入的数据流");
}

function importSampleFlows() {
  if (!topo.loaded) return;
  var hit = 0;
  topo.segments.forEach(function (seg) {
    seg.nodes.forEach(function (node) {
      var sample = topo.samples[node.name];
      if (Array.isArray(sample) && sample.length) {
        node.dataFlow = cloneJson(sample);
        hit += sample.length;
      }
    });
  });
  renderTopology();
  saveTopoState();
  toast(hit ? "已导入 " + hit + " 项示例数据流（含压差、IGBT 温度等异常项）" : "没有可导入的示例");
}

/* ---------------- 初次诊断 + 手动数据流 ---------------- */
function emptyManualRow(module, name, unit, note, range) {
  return {
    module: module || "",
    name: name || "",
    value: "",
    unit: unit || "",
    range: range || "",
    note: note || ""
  };
}

function renderManualFlows() {
  var box = $("#manualFlowRows");
  if (!box) return;
  if (!state.manualFlows.length) {
    box.innerHTML = '<p class="empty-tip">还没有手动数据流。点“按初次 AI 建议生成输入行”，或“＋ 手动加一行”。</p>';
    saveTopoStateSoon();
    return;
  }
  var head = '<div class="flow-row flow-row-head">' +
    "<span>模块</span><span>参数</span><span>实测值</span><span>单位</span><span>参考范围</span><span>备注</span><span></span></div>";
  box.innerHTML = head + state.manualFlows.map(function (row, index) {
    return '<div class="flow-row" data-row="' + index + '">' +
      '<input data-field="module" value="' + escapeHtml(row.module) + '" placeholder="OBC" />' +
      '<input data-field="name" value="' + escapeHtml(row.name) + '" placeholder="CP 电压" />' +
      '<input data-field="value" value="' + escapeHtml(row.value == null ? "" : row.value) + '" placeholder="请输入" />' +
      '<input data-field="unit" value="' + escapeHtml(row.unit) + '" placeholder="V" />' +
      '<input data-field="range" value="' + escapeHtml(row.range || "") + '" placeholder="约 6V" />' +
      '<input data-field="note" value="' + escapeHtml(row.note) + '" placeholder="备注" />' +
      '<button class="icon-btn flow-del" type="button" data-del="' + index + '" aria-label="删除这一行">✕</button>' +
      "</div>";
  }).join("");
  saveTopoStateSoon();
}

function generateFlowRowsFromSuggestions() {
  var suggestions = state.suggestions || [];
  if (!suggestions.length) {
    toast("先做一次“初次诊断 AI”，才有建议清单");
    return;
  }
  var added = 0;
  suggestions.forEach(function (group) {
    var items = group.items || [];
    items.forEach(function (item) {
      var name = item.name || item.param || "";
      if (!name) return;
      state.manualFlows.push(emptyManualRow(group.module || "", name, item.unit || "",
        "", item.normalRange || ""));
      added += 1;
    });
  });
  renderManualFlows();
  toast(added ? "已按建议生成 " + added + " 行，只需填数值" : "建议清单里没有可用参数");
}

/* ---------------- 数据储存：建议数据流模板 ---------------- */
var FLOW_TEMPLATE_KEY = "nev.flowTemplates.v1";

function loadFlowTemplates() {
  try {
    var raw = localStorage.getItem(FLOW_TEMPLATE_KEY);
    var list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch (err) {
    return [];
  }
}

function persistFlowTemplates(list) {
  try {
    localStorage.setItem(FLOW_TEMPLATE_KEY, JSON.stringify(list));
    return true;
  } catch (err) {
    toast("保存失败：本地存储不可用或已满");
    return false;
  }
}

function templateRowsFromSuggestions(groups) {
  var rows = [];
  (groups || []).forEach(function (group) {
    (group.items || []).forEach(function (item) {
      var name = item.name || item.param || "";
      if (!name) return;
      rows.push({
        module: group.module || "",
        name: name,
        unit: item.unit || "",
        range: item.normalRange || "",
        note: "",
        value: ""
      });
    });
  });
  return rows;
}

function flowTemplateSignature(rows) {
  return (rows || []).map(function (row) { return row.module + "|" + row.name; }).join(";");
}

function flowTemplateStamp() {
  var d = new Date();
  function pad(n) { return n < 10 ? "0" + n : "" + n; }
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " +
    pad(d.getHours()) + ":" + pad(d.getMinutes());
}

function currentVehicleLabel() {
  var v = readVehicleInputs();
  return (v.name || "").trim() || "未命名车型";
}

function autoTemplateName() {
  return currentVehicleLabel() + "-初次诊断建议数据流-" + flowTemplateStamp();
}

function saveFlowTemplate(customName, silent) {
  var rows = state.manualFlows.length
    ? state.manualFlows.map(function (row) {
      return {
        module: row.module || "",
        name: row.name || "",
        unit: row.unit || "",
        range: row.range || "",
        note: row.note || "",
        value: ""
      };
    })
    : templateRowsFromSuggestions(state.suggestions);
  rows = rows.filter(function (row) { return row.name; });
  if (!rows.length) {
    if (!silent) toast("还没有可保存的参数行，先生成或手动添加数据流");
    return null;
  }
  var list = loadFlowTemplates();
  var name = (customName || "").trim() || autoTemplateName();
  var template = {
    id: "tpl_" + Date.now(),
    name: name,
    vehicle: currentVehicleLabel(),
    condition: ($("#topoSymptom") ? $("#topoSymptom").value.trim() : ""),
    rows: rows,
    createdAt: flowTemplateStamp(),
    updatedAt: flowTemplateStamp()
  };
  list.unshift(template);
  if (!persistFlowTemplates(list)) return null;
  renderFlowTemplateSelect(template.id);
  if (!silent) toast("已保存到数据储存：" + name + "（" + rows.length + " 项参数）");
  return template;
}

function maybeAutoSaveFlowTemplate(groups) {
  var rows = templateRowsFromSuggestions(groups);
  if (!rows.length) return;
  var sig = flowTemplateSignature(rows);
  var exists = loadFlowTemplates().some(function (item) {
    return flowTemplateSignature(item.rows) === sig;
  });
  if (exists) return;
  saveFlowTemplate("", true);
  renderFlowTemplateSelect();
  toast("建议参数已自动存入数据储存，可随时直接调配");
}

function renderFlowTemplateSelect(selectId) {
  var sel = $("#flowTemplateSelect");
  if (!sel) return;
  var list = loadFlowTemplates();
  var keep = selectId || sel.value;
  sel.innerHTML = '<option value="">选择已保存的数据流模板…</option>' + list.map(function (item) {
    return '<option value="' + escapeHtml(item.id) + '">' + escapeHtml(item.name) +
      "（" + (item.rows || []).length + " 项）</option>";
  }).join("");
  if (keep && list.some(function (item) { return item.id === keep; })) sel.value = keep;
  var tip = $("#flowStoreTip");
  if (tip) tip.textContent = list.length
    ? "已保存 " + list.length + " 份模板，可直接调配，无需再次请求 AI"
    : "保存后刷新页面也不会丢，可直接调配，无需再次请求 AI";
}

function selectedFlowTemplate() {
  var sel = $("#flowTemplateSelect");
  if (!sel || !sel.value) {
    toast("请先在下拉框选择一个已保存的模板");
    return null;
  }
  var hit = loadFlowTemplates().filter(function (item) { return item.id === sel.value; })[0];
  if (!hit) toast("该模板已不存在，请刷新列表");
  return hit || null;
}

function applySelectedFlowTemplate() {
  var tpl = selectedFlowTemplate();
  if (!tpl) return;
  var existKeys = {};
  state.manualFlows.forEach(function (row) {
    existKeys[(row.module || "") + "|" + row.name] = true;
  });
  var added = 0;
  (tpl.rows || []).forEach(function (row) {
    if (!row.name) return;
    var key = (row.module || "") + "|" + row.name;
    if (existKeys[key]) return;
    state.manualFlows.push(emptyManualRow(row.module, row.name, row.unit, row.note, row.range));
    existKeys[key] = true;
    added += 1;
  });
  renderManualFlows();
  toast("已从储存调配 " + (tpl.rows || []).length + " 项参数" + (added < (tpl.rows || []).length ? "（已保留你填过的实测值）" : "") + "，请填写实测值");
}

function overwriteSelectedFlowTemplate() {
  var tpl = selectedFlowTemplate();
  if (!tpl) return;
  var rows = state.manualFlows.filter(function (row) { return row.name; }).map(function (row) {
    return {
      module: row.module || "",
      name: row.name || "",
      unit: row.unit || "",
      range: row.range || "",
      note: row.note || "",
      value: ""
    };
  });
  if (!rows.length) {
    toast("当前没有可覆盖的参数行");
    return;
  }
  var list = loadFlowTemplates();
  list.forEach(function (item) {
    if (item.id !== tpl.id) return;
    item.rows = rows;
    item.updatedAt = flowTemplateStamp();
  });
  if (!persistFlowTemplates(list)) return;
  renderFlowTemplateSelect(tpl.id);
  toast("已覆盖更新模板：" + tpl.name + "（" + rows.length + " 项参数）");
}

function deleteSelectedFlowTemplate() {
  var sel = $("#flowTemplateSelect");
  if (!sel || !sel.value) {
    toast("请先在下拉框选择一个已保存的模板");
    return;
  }
  var list = loadFlowTemplates();
  var hit = list.filter(function (item) { return item.id === sel.value; })[0];
  if (!hit) return;
  if (!window.confirm("确定删除模板「" + hit.name + "」吗？删除后无法恢复。")) return;
  list = list.filter(function (item) { return item.id !== hit.id; });
  if (!persistFlowTemplates(list)) return;
  renderFlowTemplateSelect();
  toast("已删除模板：" + hit.name);
}

function parseFlowText(text) {
  var rows = [];
  String(text || "").split(/\r?\n/).forEach(function (line) {
    var raw = line.trim();
    if (!raw) return;
    if (/^(模块|module)\s*[,，|\t]/i.test(raw) && /参数|param|name/i.test(raw)) return;

    var parts;
    if (raw.indexOf("|") >= 0) parts = raw.split("|");
    else if (raw.indexOf("\t") >= 0) parts = raw.split("\t");
    else if (raw.indexOf(",") >= 0) parts = raw.split(",");
    else if (raw.indexOf("，") >= 0) parts = raw.split("，");
    else if (raw.indexOf("=") >= 0) {
      var sides = raw.split("=");
      var left = sides[0].trim().split(/\s+/);
      var module = left.length > 1 ? left.shift() : "";
      var row = emptyManualRow(module, left.join(" "), "", "");
      row.value = sides.slice(1).join("=").trim();
      rows.push(row);
      return;
    } else {
      parts = raw.split(/\s+/);
    }

    parts = parts.map(function (item) { return item.trim(); });
    if (parts.length === 1) {
      rows.push(emptyManualRow("", parts[0], "", ""));
      return;
    }
    var hasRange = parts.length >= 6;
    rows.push(emptyManualRow(parts[0], parts[1], parts[3] || "",
      hasRange ? (parts[5] || "") : (parts[4] || ""), hasRange ? (parts[4] || "") : ""));
    rows[rows.length - 1].value = parts[2] || "";
  });
  return rows;
}

function addParsedFlows(rows, label) {
  var valid = rows.filter(function (row) { return row.name; });
  if (!valid.length) {
    toast("没解析出数据流，请按“模块|参数|数值|单位|备注”格式填写");
    return;
  }
  state.manualFlows = state.manualFlows.concat(valid);
  renderManualFlows();
  toast("已添加 " + valid.length + (label ? " 条" + label : " 条数据流"));
}

function fillPasteDemo() {
  $("#manualFlowPaste").value = [
    "OBC|CP 占空比|26.7|%|16A 桩约 26.7%|16A 桩",
    "OBC|CP 电压|6.0|V|插枪前 9V 握手后约 6V|握手正常",
    "OBC|交流侧电压|220|V|198~242V|",
    "OBC|直流侧电流|0|A|未充电 0A|无输出",
    "BMS|压差|380|mV|<50mV 良好，>150mV 异常|偏大",
    "BMS|主正继电器请求|闭合||充电时应闭合|",
    "BMS|主正继电器实际|断开||应与请求一致|与请求不一致",
    "VCU|充电允许标志位|允许||插枪充电时允许|",
    "VCU|档位|P||P/R/N/D|"
  ].join("\n");
}

/* ---------- 数据流导入（JSON / CSV / TXT） ---------- */
function normalizeImportRows(list) {
  var rows = [];
  (list || []).forEach(function (item) {
    if (!item || typeof item !== "object") return;
    var module = item.module || item["模块"] || "";
    var name = item.name || item.param || item["参数"] || item["参数名称"] || "";
    var value = item.value != null ? item.value : (item["数值"] != null ? item["数值"] : (item["实测值"] != null ? item["实测值"] : ""));
    var unit = item.unit || item["单位"] || "";
    var range = item.range || item.normalRange || item["参考范围"] || item["正常范围"] || item["参考值"] || "";
    var note = item.note || item.remark || item["备注"] || "";
    if (!name) return;
    rows.push({
      module: String(module || ""),
      name: String(name),
      value: String(value),
      unit: String(unit),
      range: String(range),
      note: String(note)
    });
  });
  return rows;
}

function parseImportText(text) {
  var raw = String(text || "").trim();
  if (!raw) return [];
  if (raw.charAt(0) === "[" || raw.charAt(0) === "{") {
    try {
      var parsed = JSON.parse(raw);
      var list = Array.isArray(parsed) ? parsed : (parsed.flows || parsed.rows || parsed.data || []);
      return normalizeImportRows(Array.isArray(list) ? list : []);
    } catch (err) {
      toast("JSON 解析失败，请检查格式");
      return [];
    }
  }
  return parseFlowText(raw);
}

function setImportedFlows(rows, source) {
  if (!rows.length) {
    toast("没有解析出可用的数据流");
    return;
  }
  state.importedFlows = state.importedFlows.concat(rows);
  updateImportMeta(source);
  saveTopoStateSoon();
  toast("已导入 " + rows.length + " 条数据流");
}

function updateImportMeta(source) {
  var meta = $("#flowImportMeta");
  if (!meta) return;
  if (!state.importedFlows.length) {
    meta.textContent = "尚未导入数据流";
    return;
  }
  var modules = {};
  state.importedFlows.forEach(function (row) { if (row.module) modules[row.module] = 1; });
  meta.textContent = "已导入 " + state.importedFlows.length + " 条数据流" +
    (Object.keys(modules).length ? "（涉及 " + Object.keys(modules).join(" / ") + "）" : "") +
    (source ? " · 来源：" + source : "") + " · 会一起提交分析";
}

function readFlowFile(file) {
  if (!file) return;
  var reader = new FileReader();
  reader.onload = function () {
    var rows = parseImportText(reader.result);
    if (rows.length) setImportedFlows(rows, file.name || "文件");
  };
  reader.onerror = function () { toast("文件读取失败，请换一个文件试试"); };
  reader.readAsText(file);
}

var FLOW_IMPORT_SAMPLE = [
  "模块,参数,实测值,单位,参考范围,备注",
  "OBC,CP 占空比,26.7,%,16A 桩约 26.7%,16A 桩",
  "OBC,CP 电压,6.0,V,插枪前 9V 握手后约 6V,握手完成",
  "OBC,交流侧电压,220,V,198~242V（220V±10%）,",
  "OBC,直流侧电流,0,A,未充电 0A；充电时随功率上升,无输出",
  "OBC,工作状态（OBC）,S2断开,,未充电 S2 断开；充电时 S2 闭合,正常充电应为 S2 闭合",
  "OBC,充电使能状态,允许,,允许,",
  "BMS,单体最高电压,3.31,V,磷酸铁锂 3.0~3.65V,",
  "BMS,单体最低电压,3.28,V,磷酸铁锂 3.0~3.65V,",
  "BMS,压差,30,mV,<50mV 良好；>150mV 异常,",
  "BMS,绝缘电阻,780,kΩ,>500Ω/V（400V 对应 >200kΩ）,",
  "BMS,主正继电器请求,闭合,,充电时应闭合,",
  "BMS,主正继电器实际,断开,,应与请求一致,与请求不一致",
  "BMS,充电允许状态,允许,,允许,",
  "BMS,充电电流,0,A,未充电 0A,",
  "VCU,充电允许标志位,允许,,插枪充电时允许,",
  "VCU,充电请求状态,有请求,,插枪后应有请求,",
  "VCU,档位,P,,P/R/N/D,"
].join("\n");

/* ---------- 初次诊断 ---------- */
function submitInitialDiagnosis() {
  if (state.initialBusy) return;
  if (!topo.loaded) {
    toast("拓扑还没加载完成，请稍候再试");
    return;
  }
  state.initialBusy = true;
  state.initialPlainText = "";
  var btn = $("#btnInitialDiagnose");
  btn.disabled = true;
  btn.textContent = "AI 初诊中…";
  $("#initialError").classList.add("hidden");
  $("#initialResult").classList.add("hidden");
  $("#initialLoading").classList.remove("hidden");

  var payload = buildTopoPayload("initial");
  payload.circuitImages = [];
  payload.circuitImage = "";
  payload.image = "";

  withWakeRetry(function () {
    return apiFetch("/api/analyze-topology", { method: "POST", timeout: 115000, body: payload });
  }).then(function (data) {
    $("#initialLoading").classList.add("hidden");
    state.initial = data;
    renderInitialResult(data);
    var box = $("#initialResult");
    if (box && box.scrollIntoView) box.scrollIntoView({ behavior: "smooth", block: "start" });
  }).catch(function (err) {
    $("#initialLoading").classList.add("hidden");
    var box = $("#initialError");
    box.classList.remove("hidden");
    box.innerHTML = "<strong>初次诊断没成功：</strong><br>" + escapeHtml(friendlyError(err));
  }).then(function () {
    state.initialBusy = false;
    btn.disabled = false;
    btn.textContent = "初次诊断 AI（先让 AI 告诉你要读哪些数据流）";
  });
}

var SUMMARY_MODULES = ["OBC", "VCU", "BMS"];

// 初次诊断结果上方的简易摘要：按 OBC / VCU / BMS 各取 2~4 条重点
function buildInitialSummary(groups) {
  var cards = [];
  SUMMARY_MODULES.forEach(function (mod) {
    var hit = null;
    (groups || []).forEach(function (group) {
      if (hit) return;
      if (String(group.module || "").toUpperCase().indexOf(mod) >= 0) hit = group;
    });
    if (!hit || !(hit.items || []).length) return;
    cards.push({ module: mod, items: (hit.items || []).slice(0, 4) });
  });
  if (!cards.length) return "";
  var html = '<section class="res-block"><h3>充电系统快速摘要（OBC / VCU / BMS）</h3><div class="summary-grid">';
  cards.forEach(function (card) {
    html += '<div class="summary-card summary-' + card.module.toLowerCase() + '">' +
      '<p class="summary-title">' + card.module + "</p><ul>";
    card.items.forEach(function (item) {
      html += "<li>" + escapeHtml(item.name || "") +
        (item.normalRange ? '<span class="summary-range">' + escapeHtml(item.normalRange) + "</span>" : "") +
        "</li>";
    });
    html += "</ul></div>";
  });
  html += '</div><p class="summary-hint">先看这三块的重点参数，下面还有完整清单可逐项录入。</p></section>';
  return html;
}

function renderInitialResult(data) {
  var box = $("#initialResultBody");
  var model = $("#initialModel");
  if (model) model.textContent = "模型：" + (data.model || "未知");
  var s = data.structured || {};
  var html = "";

  if (s.direction && s.direction.length) {
    html += '<section class="res-block"><h3>初步故障方向</h3><ul>';
    s.direction.forEach(function (item) { html += "<li>" + escapeHtml(String(item)) + "</li>"; });
    html += "</ul></section>";
  }

  var judge = s.judgement || {};
  if (judge.withCodes || judge.noCodes || judge.noResponse) {
    html += '<section class="res-block"><h3>三类问题分别怎么查</h3>';
    if (judge.withCodes) html += '<p class="judge-line"><b>有故障码：</b>' + escapeHtml(judge.withCodes) + "</p>";
    if (judge.noCodes) html += '<p class="judge-line"><b>无故障码但数据流可疑：</b>' + escapeHtml(judge.noCodes) + "</p>";
    if (judge.noResponse) html += '<p class="judge-line"><b>无应答 / 未扫描：</b>' + escapeHtml(judge.noResponse) + "</p>";
    html += "</section>";
  }

  var groups = s.suggestedFlows || [];
  html += buildInitialSummary(groups);
  if (groups.length) {
    html += '<section class="res-block"><h3>建议读取的数据流清单</h3>';
    groups.forEach(function (group) {
      html += '<div class="suggest-group"><p class="suggest-module">' + escapeHtml(group.module || "通用") + "</p>" +
        '<div class="table-wrap"><table class="res-table"><thead><tr><th>参数</th><th>单位</th><th>正常范围 / 观察点</th></tr></thead><tbody>';
      (group.items || []).forEach(function (item) {
        html += "<tr><td>" + escapeHtml(item.name || "") + "</td><td>" + escapeHtml(item.unit || "-") +
          "</td><td>" + escapeHtml(item.normalRange || item.why || "-") + "</td></tr>";
      });
      html += "</tbody></table></div></div>";
    });
    html += "</section>";
    state.suggestions = groups;
    maybeAutoSaveFlowTemplate(groups);
  } else {
    state.suggestions = [];
  }

  if (s.priority && s.priority.length) {
    html += '<section class="res-block"><h3>建议排查顺序</h3><ol>';
    s.priority.forEach(function (item) { html += "<li>" + escapeHtml(String(item)) + "</li>"; });
    html += "</ol></section>";
  }

  if (data.raw && !groups.length) {
    html += '<section class="res-block"><h3>AI 原文</h3><pre class="raw-text">' + escapeHtml(data.raw) + "</pre></section>";
  }

  html += '<p class="next-step-tip">' + escapeHtml(s.nextStepTip || "请把读取到的数据流填到下方“按 AI 建议输入数据流”，再点“再次 AI 分析”。") + "</p>";

  if (s.safety && s.safety.length) {
    html += '<section class="res-block safety-block"><h3>高压安全提醒</h3><ul>';
    s.safety.forEach(function (item) { html += "<li>" + escapeHtml(String(item)) + "</li>"; });
    html += "</ul></section>";
  }

  var plain = [];
  if (s.direction && s.direction.length) plain.push("初步方向：" + s.direction.join("；"));
  groups.forEach(function (group) {
    var names = (group.items || []).map(function (item) {
      return (item.name || "") + (item.normalRange ? "（" + item.normalRange + "）" : "");
    }).filter(Boolean);
    if (names.length) plain.push((group.module || "通用") + "：建议读取 " + names.join("、"));
  });
  if (s.priority && s.priority.length) plain.push("建议排查顺序：" + s.priority.join("；"));
  plain.push(s.nextStepTip || "请把读取到的数据流填到下方，再点再次 AI 分析");
  state.initialPlainText = plain.join("。");

  box.innerHTML = html;
  $("#initialResult").classList.remove("hidden");
}

/* ---------------- 拓扑综合分析 ---------------- */
function collectNodePayload() {
  var nodes = [];
  topo.segments.forEach(function (seg) {
    seg.nodes.forEach(function (node) {
      nodes.push({
        segment: seg.name,
        name: node.name,
        status: node.status,
        faultCount: node.faultCount || 0,
        codes: node.codes || [],
        note: node.note || "",
        chargeMode: node.chargeMode || "unplugged",
        dataFlow: filledRows(node).map(function (row) {
          return {
            name: row.name || "",
            value: String(row.value),
            unit: row.unit || "",
            range: row.range || "",
            note: row.note || ""
          };
        })
      });
    });
  });
  return nodes;
}

function manualFlowPayload() {
  return state.manualFlows.filter(function (row) {
    return row.name && String(row.value).trim() !== "";
  }).map(function (row) {
    return {
      module: row.module || "",
      name: row.name || "",
      value: String(row.value),
      unit: row.unit || "",
      range: row.range || "",
      note: row.note || "",
      source: "manual"
    };
  });
}

function importedFlowPayload() {
  return state.importedFlows.map(function (row) {
    return {
      module: row.module || "",
      name: row.name || "",
      value: String(row.value),
      unit: row.unit || "",
      range: row.range || "",
      note: row.note || "",
      source: "import"
    };
  });
}

function buildTopoPayload(stage) {
  return {
    stage: stage || "deep",
    vehicle: readVehicleInputs(),
    nodes: collectNodePayload(),
    notes: {
      symptom: $("#topoSymptom").value.trim(),
      codes: $("#topoCodes").value.trim(),
      history: $("#topoHistory").value.trim()
    },
    manualFlows: manualFlowPayload(),
    importedFlows: importedFlowPayload(),
    circuitImages: state.images.map(function (item) { return item.dataUrl; }),
    circuitImage: state.images.length ? state.images[0].dataUrl : "",
    image: state.images.length ? state.images[0].dataUrl : ""
  };
}

function submitTopoAnalysis() {
  if (state.analyzing) return;
  if (!topo.loaded) {
    toast("拓扑还没加载完成，请稍候再试");
    return;
  }

  state.analyzing = true;
  var buttons = [$("#btnAnalyzeTopo2"), $("#btnAnalyzeTopo3")].filter(Boolean);
  buttons.forEach(function (btn) {
    btn.disabled = true;
    btn.textContent = "分析中，请稍候…";
  });

  $("#topoResultIdle").classList.add("hidden");
  $("#topoResult").classList.add("hidden");
  $("#topoResultError").classList.add("hidden");
  $("#topoResultLoading").classList.remove("hidden");
  $("#topoLoadingText").textContent = hasImages()
    ? "正在识别 " + state.images.length + " 张电路图 / 线束图，并结合拓扑与数据流分析…"
    : "未上传电路图，正在基于拓扑与数据流分析…";

  var flowCount = 0;
  topo.segments.forEach(function (seg) {
    seg.nodes.forEach(function (node) { flowCount += filledRows(node).length; });
  });
  var manualCount = manualFlowPayload().length;
  var importCount = importedFlowPayload().length;
  if (!flowCount && !manualCount && !importCount) {
    toast("还没录入数据流，AI 可能只能给通用思路");
  }

  withWakeRetry(function () {
    return apiFetch("/api/analyze-topology", {
      method: "POST",
      timeout: 115000,
      body: buildTopoPayload("deep")
    });
  }).then(function (data) {
    $("#topoResultLoading").classList.add("hidden");
    state.topoResult = data;
    renderTopoResult(data);
    var panel = $("#topoResultPanel");
    if (panel && panel.scrollIntoView) {
      panel.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }).catch(function (err) {
    $("#topoResultLoading").classList.add("hidden");
    $("#topoResultIdle").classList.remove("hidden");
    var box = $("#topoResultError");
    box.classList.remove("hidden");
    box.innerHTML = "<strong>分析没成功：</strong><br>" + escapeHtml(friendlyError(err)) +
      '<br><span style="color:#b9a08c">建议：先不传截图、只提交数据流会更快；若提示缺少数据，请在对应模块里补录。</span>';
  }).then(function () {
    state.analyzing = false;
    buttons.forEach(function (btn) {
      btn.disabled = false;
      btn.textContent = "再次 AI 分析（结合数据流）";
    });
  });
}

function judgeClass(text) {
  var value = String(text || "");
  if (/缺失|缺少|未提供|未知/.test(value)) return "is-miss";
  if (/异常|超限|超范围|偏大|偏小|不平|过低|过高|失效/.test(value)) return "is-bad";
  if (/临界|注意|可疑|偏差/.test(value)) return "is-mid";
  if (/正常|良好|合理/.test(value)) return "is-ok";
  return "is-miss";
}

function renderTopoResult(data) {
  var box = $("#topoResultBody");
  var model = $("#topoResultModel");
  if (model) model.textContent = "模型：" + (data.model || "未知");

  var s = data.structured;
  if (!s) {
    box.innerHTML = '<div class="res-block"><div class="res-h">模型原始输出</div><div class="res-text">' +
      escapeHtml(data.raw || "模型没有返回可解析的内容。") + "</div></div>";
    $("#topoResult").classList.remove("hidden");
    return;
  }

  var html = [];
  var section = 1;

  // 电路图是否参与
  if (data.imageUsed === false) {
    if (hasImages()) {
      html.push('<div class="quality-warn"><strong>电路图未参与识别</strong><p>' +
        escapeHtml(data.imageNote || "本次结论仅基于拓扑状态与数据流。") + "</p></div>");
    } else {
      html.push('<div class="res-tip">未上传电路图，本次仅基于拓扑状态与数据流分析。</div>');
    }
  } else if (data.imageUsed) {
    html.push('<div class="res-tip">已结合上传的电路图 / 线束图 / 针脚图进行分析。</div>');
  }

  // 1. 拓扑摘要
  html.push('<div class="res-block"><div class="res-h"><span class="idx">' + section + "</span>拓扑状态摘要</div>");
  if (s.confidence) {
    html.push('<div style="margin-bottom:8px"><span class="mini-tag is-cream">置信度：' +
      escapeHtml(String(s.confidence)) + "</span></div>");
  }
  html.push('<div class="res-text">' + escapeHtml(s.topologySummary || "模型未给出拓扑摘要。") + "</div></div>");
  section += 1;

  // 2. 数据流异常
  var abnormal = Array.isArray(s.abnormalData) ? s.abnormalData : [];
  html.push('<div class="res-block"><div class="res-h"><span class="idx">' + section + "</span>数据流异常点识别</div>");
  if (!abnormal.length) {
    html.push('<div class="res-text">暂无明确超范围的数据项，或提交的数据流不足。可先按下方“还需读取的数据流”补充后再分析。</div>');
  } else {
    html.push('<div style="overflow-x:auto"><table class="res-table"><thead><tr>' +
      "<th>模块</th><th>参数</th><th>数值</th><th>判断</th><th>依据</th>" +
      "</tr></thead><tbody>");
    abnormal.forEach(function (row) {
      html.push('<tr><td class="td-mod">' + escapeHtml(row.module || "-") + "</td>" +
        "<td>" + escapeHtml(row.parameter || "-") + "</td>" +
        "<td>" + escapeHtml(row.value || "-") + "</td>" +
        '<td><span class="judge ' + judgeClass(row.judgement) + '">' + escapeHtml(row.judgement || "-") + "</span></td>" +
        "<td>" + escapeHtml(row.reason || "") + "</td></tr>");
    });
    html.push("</tbody></table></div>");
  }
  html.push("</div>");
  section += 1;

  // 2.5 电路图排查点
  var circuit = s.circuitAnalysis && typeof s.circuitAnalysis === "object" ? s.circuitAnalysis : {};
  var circuitPoints = Array.isArray(s.circuitPoints)
    ? s.circuitPoints
    : (Array.isArray(circuit.points) ? circuit.points : []);
  var circuitFindings = listOf(s.circuitFindings).length ? listOf(s.circuitFindings) : listOf(circuit.findings);

  if (circuitPoints.length || circuitFindings.length) {
    html.push('<div class="res-block"><div class="res-h"><span class="idx">' + section + "</span>电路图排查点（供电 / 搭铁 / 保险 / 针脚）</div>");
    if (circuitFindings.length) {
      html.push('<ul style="display:grid;gap:5px;color:#a7b3c2;font-size:13px;margin-bottom:10px">');
      circuitFindings.forEach(function (item) { html.push("<li>" + escapeHtml(item) + "</li>"); });
      html.push("</ul>");
    }
    if (circuitPoints.length) {
      html.push('<div style="overflow-x:auto"><table class="res-table"><thead><tr>' +
        "<th>模块</th><th>电路 / 元件</th><th>针脚</th><th>测什么</th><th>正常值</th><th>异常判断</th>" +
        "</tr></thead><tbody>");
      circuitPoints.forEach(function (row) {
        html.push('<tr><td class="td-mod">' + escapeHtml(row.module || "-") + "</td>" +
          "<td>" + escapeHtml(row.circuit || row.component || "-") + "</td>" +
          '<td class="td-mod">' + escapeHtml(row.pin || "-") + "</td>" +
          "<td>" + escapeHtml(row.test || "-") + "</td>" +
          "<td>" + escapeHtml(row.normal || "-") + "</td>" +
          "<td>" + escapeHtml(row.abnormal || "-") + "</td></tr>");
      });
      html.push("</tbody></table></div>");
    } else if (s.circuitAnalysis && s.circuitAnalysis.readable === false) {
      html.push('<div class="res-text">电路图信息不足，未能定位具体针脚。建议补拍：图号/页码清晰、包含连接器编号与针脚编号、避免反光。</div>');
    }
    html.push("</div>");
    section += 1;
  }

  // 3. 有故障码模块
  var faults = Array.isArray(s.faultModules) ? s.faultModules : [];
  if (faults.length) {
    html.push('<div class="res-block"><div class="res-h"><span class="idx">' + section + "</span>有故障码的模块怎么查</div><div class=\"hypo-list\">");
    faults.forEach(function (item) {
      var codes = listOf(item.codes).map(function (code) {
        return '<span class="code-pill">' + escapeHtml(code) + "</span>";
      }).join(" ");
      var checks = listOf(item.checks).map(function (check) {
        return "<li>" + escapeHtml(check) + "</li>";
      }).join("");
      html.push('<div class="hypo-item"><div class="hypo-mod">' + escapeHtml(item.module || "模块") + " " + codes + "</div>" +
        (item.focus ? '<div class="hypo-line"><b>重点：</b>' + escapeHtml(item.focus) + "</div>" : "") +
        (checks ? '<ul style="margin-top:6px;display:grid;gap:4px;color:#a7b3c2;font-size:13px">' + checks + "</ul>" : "") +
        "</div>");
    });
    html.push("</div></div>");
    section += 1;
  }

  // 4. 无故障码但数据流异常
  var noCode = Array.isArray(s.noCodeFaults) ? s.noCodeFaults : [];
  if (noCode.length) {
    html.push('<div class="res-block"><div class="res-h"><span class="idx">' + section + "</span>无故障码但数据流异常</div><div class=\"hypo-list\">");
    noCode.forEach(function (item) {
      html.push('<div class="hypo-item"><div class="hypo-mod">' + escapeHtml(item.module || "模块") + "</div>" +
        (item.hypothesis ? '<div class="hypo-line"><b>可能机理：</b>' + escapeHtml(item.hypothesis) + "</div>" : "") +
        (item.evidence ? '<div class="hypo-line"><b>数据流依据：</b>' + escapeHtml(item.evidence) + "</div>" : "") +
        (item.verify ? '<div class="hypo-line"><b>如何验证：</b>' + escapeHtml(item.verify) + "</div>" : "") +
        "</div>");
    });
    html.push("</div></div>");
    section += 1;
  }

  // 5. 无应答/未扫描
  var noResp = Array.isArray(s.noResponse) ? s.noResponse : [];
  if (noResp.length) {
    html.push('<div class="res-block"><div class="res-h"><span class="idx">' + section + "</span>无应答 / 未扫描判断</div><div class=\"hypo-list\">");
    noResp.forEach(function (item) {
      html.push('<div class="hypo-item"><div class="hypo-mod">' + escapeHtml(item.module || "模块") +
        (item.segment ? " · " + escapeHtml(item.segment) : "") + "</div>" +
        (item.likely ? '<div class="hypo-line"><b>最可能：</b>' + escapeHtml(item.likely) + "</div>" : "") +
        (item.verify ? '<div class="hypo-line"><b>排除顺序：</b>' + escapeHtml(item.verify) + "</div>" : "") +
        "</div>");
    });
    html.push("</div></div>");
    section += 1;
  }

  // 6. 优先级
  var priority = Array.isArray(s.priority) ? s.priority : [];
  if (priority.length) {
    html.push('<div class="res-block"><div class="res-h"><span class="idx">' + section + "</span>故障优先级判断</div><ul class=\"priority-list\">");
    priority.forEach(function (item, index) {
      html.push('<li><span class="priority-order">' + escapeHtml(item.order || index + 1) + "</span><div>" +
        '<div class="priority-target">' + escapeHtml(item.target || "") + "</div>" +
        '<div class="priority-reason">' + escapeHtml(item.reason || "") + "</div></div></li>");
    });
    html.push("</ul></div>");
    section += 1;
  }

  // 7. 分步流程
  var steps = Array.isArray(s.steps) ? s.steps : [];
  if (steps.length) {
    html.push('<div class="res-block"><div class="res-h"><span class="idx">' + section + "</span>分步排查流程</div><ol class=\"step-list\">");
    steps.forEach(function (step, index) {
      html.push("<li><span class=\"step-title\">" +
        escapeHtml(step.title || "步骤 " + (step.step || index + 1)) + "</span>" +
        '<span class="step-detail">' + escapeHtml(step.detail || "") + "</span></li>");
    });
    html.push("</ol></div>");
    section += 1;
  }

  // 8. 还需读取的数据流
  var nextData = listOf(s.nextData);
  if (nextData.length) {
    html.push('<div class="res-block"><div class="res-h"><span class="idx">' + section + "</span>建议继续读取的数据流 / 测试</div><div class=\"mini-tags\">");
    nextData.forEach(function (item) {
      html.push('<span class="mini-tag is-cream">' + escapeHtml(item) + "</span>");
    });
    html.push("</div></div>");
    section += 1;
  }

  // 9. 相似案例
  var relatedHtml = relatedCasesHtml(listOf(s.relatedCaseTags));
  if (relatedHtml) {
    html.push('<div class="res-block"><div class="res-h"><span class="idx">' + section + "</span>相似维修案例推荐</div>" + relatedHtml + "</div>");
    section += 1;
  }

  // 10. 高压安全
  var safety = listOf(s.safety);
  if (safety.length) {
    html.push('<div class="res-block"><div class="res-h"><span class="idx">' + section + "</span>高压安全提醒</div>" +
      '<ul style="display:grid;gap:6px;color:#ffb3b3;font-size:13px">');
    safety.forEach(function (item) { html.push("<li>" + escapeHtml(item) + "</li>"); });
    html.push("</ul></div>");
    section += 1;
  }

  // 11. 缺失信息
  var missing = listOf(s.missingInfo);
  if (missing.length) {
    html.push('<div class="quality-warn"><strong>信息不足，以下内容需要补充后结论才可靠</strong><ul>');
    missing.forEach(function (item) { html.push("<li>" + escapeHtml(item) + "</li>"); });
    html.push("</ul></div>");
  }

  box.innerHTML = html.join("");
  $("#topoResult").classList.remove("hidden");

  Array.prototype.forEach.call(box.querySelectorAll(".case-card"), function (card) {
    card.addEventListener("click", function () {
      openCase(card.getAttribute("data-id"));
    });
  });
}

function relatedCasesHtml(tags) {
  if (!tags.length || !state.cases.length) return "";
  var related = state.cases.map(function (item) {
    var haystack = [item.title, item.brand, (item.tags || []).join(" "), (item.systems || []).join(" "), (item.codes || []).join(" ")].join(" ");
    var score = 0;
    tags.forEach(function (tag) {
      if (tag && haystack.indexOf(tag) !== -1) score += 1;
    });
    return { item: item, score: score };
  }).filter(function (entry) { return entry.score > 0; })
    .sort(function (a, b) { return b.score - a.score; })
    .slice(0, 3)
    .map(function (entry) { return entry.item; });

  if (!related.length) return "";
  return '<div class="case-grid" style="grid-template-columns:1fr">' + related.map(function (item) {
    return '<article class="case-card" data-id="' + escapeHtml(item.id) + '" tabindex="0" role="button">' +
      '<div class="card-head"><span class="tag tag-brand">' + escapeHtml(item.brand) + "</span>" +
      (item.codes || []).slice(0, 2).map(function (code) {
        return '<span class="code-pill">' + escapeHtml(code) + "</span>";
      }).join("") +
      '</div><h3 class="card-title">' + escapeHtml(item.title) + "</h3>" +
      '<p class="card-symptom">' + escapeHtml(item.symptom) + "</p></article>";
  }).join("") + "</div>";
}

function topoSpeechText() {
  var data = state.topoResult;
  var s = data && data.structured;
  if (!s) {
    var body = $("#topoResultBody");
    return body ? String(body.innerText || "").slice(0, 1800) : "";
  }
  var lines = [];
  if (s.topologySummary) lines.push("拓扑状态摘要：" + s.topologySummary);
  if (Array.isArray(s.priority) && s.priority.length) {
    lines.push("排查优先级：");
    s.priority.forEach(function (item, index) {
      lines.push("第" + (index + 1) + "优先，" + (item.target || "") + "。原因：" + (item.reason || ""));
    });
  }
  if (Array.isArray(s.steps) && s.steps.length) {
    lines.push("排查步骤：");
    s.steps.forEach(function (step, index) {
      lines.push("第" + (index + 1) + "步，" + (step.title || "") + "。" + (step.detail || ""));
    });
  }
  if (Array.isArray(s.safety) && s.safety.length) {
    lines.push("安全提醒：" + s.safety.join("。"));
  }
  return lines.join("。");
}

function analysisPlainText() {
  var body = $("#topoResultBody");
  if (!body) return "";
  return (body.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
}

function copyText(text, okMessage) {
  if (!text) { toast("没有可复制的内容"); return; }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(function () {
      toast(okMessage || "已复制");
    }).catch(function () {
      fallbackCopy(text, okMessage);
    });
    return;
  }
  fallbackCopy(text, okMessage);
}

function fallbackCopy(text, okMessage) {
  var area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  try {
    document.execCommand("copy");
    toast(okMessage || "已复制");
  } catch (err) {
    toast("复制失败，请手动选择文本");
  }
  document.body.removeChild(area);
}

/* ---------------- 语音播报 ---------------- */
var speechToken = 0;
var speaking = false;

function pickZhVoice() {
  var synth = window.speechSynthesis;
  if (!synth) return null;
  var voices = synth.getVoices() || [];
  for (var i = 0; i < voices.length; i++) {
    if (/^zh/i.test(voices[i].lang) || /Xiaoxiao|Ting|Huihui|Yaoyao|Kangkang|Sinji/i.test(voices[i].name)) {
      return voices[i];
    }
  }
  return null;
}

function chunkText(text, size) {
  var normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  var chunks = [];
  var buffer = "";
  var parts = normalized.match(/[^。！？；!?;：:]+[。！？；!?;：:]?/g) || [normalized];
  parts.forEach(function (part) {
    if (!part) return;
    if ((buffer + part).length <= size) {
      buffer += part;
      return;
    }
    if (buffer) chunks.push(buffer);
    if (part.length <= size) {
      buffer = part;
    } else {
      for (var i = 0; i < part.length; i += size) {
        chunks.push(part.slice(i, i + size));
      }
      buffer = "";
    }
  });
  if (buffer) chunks.push(buffer);
  return chunks;
}

function stopSpeech() {
  speechToken += 1;
  speaking = false;
  if ("speechSynthesis" in window) {
    try { window.speechSynthesis.cancel(); } catch (err) {}
  }
}

/* 移动端语音引擎需用户手势解锁 */
function unlockSpeech() {
  if (!("speechSynthesis" in window)) return;
  try {
    var synth = window.speechSynthesis;
    if (synth.paused) synth.resume();
    var u = new SpeechSynthesisUtterance(" ");
    u.lang = "zh-CN";
    u.volume = 0;
    synth.speak(u);
  } catch (err) {}
}

function speak(text) {
  if (!("speechSynthesis" in window)) {
    toast("当前浏览器不支持语音播报，请用 Chrome / Safari / Edge");
    return;
  }
  if (!text) {
    toast("没有可播报的内容");
    return;
  }
  var synth = window.speechSynthesis;
  var token = ++speechToken;
  try { synth.cancel(); } catch (err) {}
  if (synth.paused) { try { synth.resume(); } catch (err) {} }

  var chunks = chunkText(text, 80);
  if (!chunks.length) return;
  var voice = pickZhVoice();
  speaking = true;
  var index = 0;

  function next() {
    if (token !== speechToken) return;
    if (index >= chunks.length) { speaking = false; return; }
    var part = chunks[index++];
    var utter = new SpeechSynthesisUtterance(part);
    utter.lang = "zh-CN";
    utter.rate = 1;
    utter.pitch = 1;
    utter.volume = 1;
    var current = voice || pickZhVoice();
    if (current) utter.voice = current;

    var advanced = false;
    function advance() {
      if (advanced) return;
      advanced = true;
      setTimeout(function () { if (token === speechToken) next(); }, 40);
    }
    utter.onend = advance;
    utter.onerror = advance;
    try {
      synth.speak(utter);
    } catch (err) {
      advance();
      return;
    }
    setTimeout(function () {
      if (token !== speechToken || advanced) return;
      if (synth.speaking || synth.pending) return;
      try {
        if (synth.paused) synth.resume();
        synth.speak(utter);
      } catch (err) {}
    }, 600);
  }

  next();
  toast("开始播报，可再次点击按钮停止");
}

function toggleSpeak(text) {
  if (speaking) {
    stopSpeech();
    toast("已停止播报");
    return;
  }
  speak(text);
}

/* ---------------- AI 问诊 ---------------- */
function chatContext() {
  return {
    brand: $("#cBrand").value.trim(),
    model: $("#cModel").value.trim(),
    codes: $("#cCodes").value.trim(),
    symptom: $("#cSymptom").value.trim(),
    data: $("#cData").value.trim()
  };
}

function appendMessage(role, text, isError) {
  var log = $("#chatLog");
  var wrap = document.createElement("div");
  wrap.className = "msg " + (role === "user" ? "msg-user" : "msg-ai") + (isError ? " msg-error" : "");

  var bubble = document.createElement("div");
  bubble.className = "msg-bubble";

  var paragraph = document.createElement("p");
  paragraph.textContent = text;
  bubble.appendChild(paragraph);

  if (role === "assistant" && !isError) {
    var actions = document.createElement("div");
    actions.className = "msg-actions";
    var speakBtn = document.createElement("button");
    speakBtn.className = "btn btn-line btn-mini";
    speakBtn.type = "button";
    speakBtn.textContent = "播报";
    speakBtn.addEventListener("click", function () { toggleSpeak(text); });
    actions.appendChild(speakBtn);
    bubble.appendChild(actions);
  }

  wrap.appendChild(bubble);
  log.appendChild(wrap);
  log.scrollTop = log.scrollHeight;
}

function sendChat(text) {
  if (state.chatBusy) return;
  var content = String(text || "").trim();
  if (!content) {
    toast("先说说车的情况或你的问题");
    return;
  }

  state.chat.push({ role: "user", content: content });
  appendMessage("user", content);
  $("#chatInput").value = "";
  setChatBusy(true);

  withWakeRetry(function () {
    return apiFetch("/api/chat", {
      method: "POST",
      body: { messages: state.chat.slice(-12), context: chatContext() }
    });
  }).then(function (data) {
    var reply = data.reply || "";
    state.chat.push({ role: "assistant", content: reply });
    appendMessage("assistant", reply);
    if ($("#autoSpeak").checked) speak(reply);
  }).catch(function (err) {
    appendMessage("assistant", friendlyError(err) + "\n可稍后重试，或先到「诊断图分析」上传截图。", true);
  }).then(function () {
    setChatBusy(false);
  });
}

function setChatBusy(busy) {
  state.chatBusy = busy;
  var status = $("#chatStatus");
  var btn = $("#sendBtn");
  if (status) status.classList.toggle("hidden", !busy);
  if (btn) {
    btn.disabled = busy;
    btn.textContent = busy ? "思考中…" : "发送";
  }
}

function clearChat() {
  stopSpeech();
  state.chat = [];
  var log = $("#chatLog");
  log.innerHTML = [
    '<div class="msg msg-ai"><div class="msg-bubble">',
    "<p>会话已清空。请重新描述车型、故障现象与故障码，我会重新问诊。</p>",
    "</div></div>"
  ].join("");
  toast("会话已清空");
}

/* ---------------- 高压安全清单 ---------------- */
var CHECKLIST = [
  "确认作业人员持证，且有一人监护，无关人员已撤离",
  "车辆置于 P 挡、拉紧驻车制动、车轮加挡块",
  "关闭点火，断开 12V 蓄电池负极",
  "拔下高压维修开关（Service Disconnect），妥善保管",
  "等待 5~10 分钟，让高压电容充分放电（按厂家要求）",
  "佩戴 1000V 绝缘手套（使用前充气检查无破损）、绝缘鞋、护目镜",
  "使用符合量程的万用表在高压端子验电，确认无电压",
  "作业区设置隔离带与“高压危险”警示标识",
  "使用绝缘工具，摘下手表、戒指等金属饰品",
  "作业完成后按顺序复位：维修开关 → 12V 负极 → 清码 → 绝缘检测 → 路试"
];

var STORAGE_KEY = "nev-safety-checklist-v1";

function readChecklistState() {
  try {
    var raw = localStorage.getItem(STORAGE_KEY);
    var parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return [];
  }
}

function saveChecklistState(list) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list)); } catch (err) {}
}

function renderChecklist() {
  var box = $("#safetyChecklist");
  if (!box) return;
  var checked = readChecklistState();
  box.innerHTML = CHECKLIST.map(function (item, index) {
    var done = checked.indexOf(index) !== -1;
    return '<li class="' + (done ? "is-done" : "") + '" data-index="' + index + '">' +
      '<input type="checkbox" ' + (done ? "checked" : "") + ' />' +
      "<span>" + escapeHtml(item) + "</span></li>";
  }).join("");
  updateChecklistCount(checked.length);
}

function updateChecklistCount(doneCount) {
  var el = $("#checklistCount");
  if (el) el.textContent = doneCount + " / " + CHECKLIST.length + " 项已完成";
}

function toggleChecklist(index) {
  var checked = readChecklistState();
  var pos = checked.indexOf(index);
  if (pos === -1) checked.push(index);
  else checked.splice(pos, 1);
  saveChecklistState(checked);
  renderChecklist();
}

/* ---------------- 新增案例 ---------------- */
function submitNewCase(event) {
  event.preventDefault();
  var title = $("#nTitle").value.trim();
  var symptom = $("#nSymptom").value.trim();
  var note = $("#newCaseNote");

  if (!title || !symptom) {
    note.textContent = "标题和故障现象必填。";
    note.style.color = "#ff9d9d";
    return;
  }

  var payload = {
    title: title,
    brand: $("#nBrand").value.trim() || "其他",
    model: $("#nModel").value.trim(),
    year: $("#nYear").value.trim(),
    systems: $("#nSystems").value.trim(),
    symptom: symptom,
    codes: $("#nCodes").value.trim(),
    topology: $("#nTopology").value.trim(),
    diagnosis: $("#nDiagnosis").value.trim(),
    steps: $("#nSteps").value.split(/\r?\n/).filter(function (line) { return line.trim(); }),
    result: $("#nResult").value.trim(),
    safety: $("#nSafety").value.trim(),
    tags: $("#nTags").value.trim()
  };

  var btn = $("#saveCaseBtn");
  btn.disabled = true;
  btn.textContent = "保存中…";
  note.textContent = "";

  withWakeRetry(function () {
    return apiFetch("/api/cases", { method: "POST", body: payload });
  }).then(function (data) {
    note.textContent = data.notice || "已保存";
    note.style.color = "#7ee2a3";
    $("#newCaseForm").reset();
    state.cases.unshift(data.case);
    updateStats();
    buildFilters();
    renderCases();
    toast("案例已加入案例库");
    state.filters = { keyword: "", brand: "全部", system: "全部", code: "全部", tag: "全部" };
    $("#searchInput").value = "";
    buildFilters();
    renderCases();
    setView("cases");
    openCase(data.case.id);
  }).catch(function (err) {
    note.textContent = friendlyError(err);
    note.style.color = "#ff9d9d";
  }).then(function () {
    btn.disabled = false;
    btn.textContent = "保存案例";
  });
}

/* ---------------- 事件绑定 ---------------- */
function bindEvents() {
  // 导航
  $all(".nav-btn").forEach(function (btn) {
    btn.addEventListener("click", function () { setView(btn.getAttribute("data-view")); });
  });
  $all("[data-goto]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      unlockSpeech();
      setView(btn.getAttribute("data-goto"));
    });
  });

  // 唤醒手动重试
  var retryBtn = $("#wakeRetryBtn");
  if (retryBtn) {
    retryBtn.addEventListener("click", function () {
      retryBtn.classList.add("hidden");
      wake.gen += 1;
      wake.running = true;
      wake.attempts = 0;
      wake.startedAt = Date.now();
      if (wake.tickTimer) clearInterval(wake.tickTimer);
      wake.tickTimer = setInterval(function () {
        var timerEl = $("#wakeTimer");
        if (timerEl) timerEl.textContent = Math.round((Date.now() - wake.startedAt) / 1000) + "s";
      }, 500);
      attemptWake();
    });
  }

  // 搜索与筛选
  var searchInput = $("#searchInput");
  var searchTimer = null;
  searchInput.addEventListener("input", function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      state.filters.keyword = searchInput.value.trim().toLowerCase();
      renderCases();
    }, 180);
  });

  function resetFilters() {
    state.filters = { keyword: "", brand: "全部", system: "全部", code: "全部", tag: "全部" };
    searchInput.value = "";
    buildFilters();
    renderCases();
  }
  $("#resetFilterBtn").addEventListener("click", resetFilters);
  $("#emptyResetBtn").addEventListener("click", resetFilters);

  // 案例卡片点击
  $("#caseGrid").addEventListener("click", function (event) {
    var card = event.target.closest(".case-card");
    if (card) openCase(card.getAttribute("data-id"));
  });
  $("#caseGrid").addEventListener("keydown", function (event) {
    if (event.key !== "Enter" && event.key !== " ") return;
    var card = event.target.closest(".case-card");
    if (card) { event.preventDefault(); openCase(card.getAttribute("data-id")); }
  });

  // 弹层关闭
  $("#modalCloseBtn").addEventListener("click", closeCase);
  $("#modalCloseBtn2").addEventListener("click", closeCase);
  $("#caseModal").addEventListener("click", function (event) {
    if (event.target.getAttribute("data-close") === "1") closeCase();
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
      if (!$("#caseModal").classList.contains("hidden")) closeCase();
    }
  });
  $("#modalSpeakBtn").addEventListener("click", function () {
    var text = caseSpeakText(state.currentCase);
    unlockSpeech();
    toggleSpeak(text);
  });

  // 拓扑节点：点击打开编辑抽屉
  $("#topoBoard").addEventListener("click", function (event) {
    var nodeBtn = event.target.closest(".topo-node");
    if (nodeBtn) openNodeDrawer(nodeBtn.getAttribute("data-node"));
  });

  // 抽屉：状态切换
  $("#statusPicker").addEventListener("click", function (event) {
    var btn = event.target.closest(".status-opt");
    if (!btn || !topo.drawer) return;
    topo.drawer.status = btn.getAttribute("data-status");
    renderStatusPicker();
  });

  // 抽屉：数据流表格输入 / 删除
  $("#flowTable").addEventListener("input", function (event) {
    var input = event.target;
    if (!input.classList.contains("flow-input") || !topo.drawer) return;
    var rowEl = input.closest(".flow-row");
    if (!rowEl) return;
    var index = Number(rowEl.getAttribute("data-row"));
    var field = input.getAttribute("data-field");
    if (!topo.drawer.dataFlow[index]) return;
    topo.drawer.dataFlow[index][field] = input.value;
  });
  $("#flowTable").addEventListener("click", function (event) {
    var del = event.target.closest(".flow-del");
    if (!del || !topo.drawer) return;
    topo.drawer.dataFlow.splice(Number(del.getAttribute("data-del")), 1);
    renderFlowRows();
  });

  $("#btnAddFlowRow").addEventListener("click", function () {
    if (!topo.drawer) return;
    topo.drawer.dataFlow.push({ name: "", value: "", unit: "", range: "", note: "" });
    renderFlowRows();
    var table = $("#flowTable");
    var lastValue = table.querySelector(".flow-row:last-child .flow-input");
    if (lastValue) lastValue.focus();
  });

  $("#chargeModePicker").addEventListener("click", function (event) {
    var btn = event.target.closest(".charge-opt");
    if (!btn || !topo.drawer) return;
    var mode = btn.getAttribute("data-mode") || "unplugged";
    if (mode === topo.drawer.chargeMode) return;
    topo.drawer.chargeMode = mode;

    var rows = scenarioOf(topo.drawer.name, mode);
    if (rows) {
      topo.drawer.dataFlow = cloneJson(rows);
      topo.drawer.analysis = null;
      renderFlowRows();
      renderModuleAnalysis();
      toast("已切换为“" + chargeModeLabel(mode) + "”，整套载入该工况正常数据");
    }
    renderChargeModePicker();
  });

  $("#btnReanalyzeModule").addEventListener("click", runModuleAnalysis);
  $("#btnCopyModuleAi").addEventListener("click", function () {
    var text = moduleAnalysisText();
    if (!text) {
      toast("还没有可复制的模块分析结果");
      return;
    }
    copyText(text, "模块分析结果已复制");
  });

  $("#drawerSaveBtn").addEventListener("click", saveDrawer);
  $("#drawerCancelBtn").addEventListener("click", closeDrawer);
  $("#drawerCloseBtn").addEventListener("click", closeDrawer);
  $("#nodeDrawer").addEventListener("click", function (event) {
    if (event.target.getAttribute("data-close") === "1") closeDrawer();
  });

  // 拓扑工具栏
  $("#btnPresetTopo").addEventListener("click", function () {
    if (!topo.loaded) { toast("拓扑还没加载完成"); return; }
    loadPresetTopology();
  });
  $("#btnResetTopo").addEventListener("click", resetTopology);

  // 车辆信息手动输入（故障总数由用户控制，不随节点自动覆盖）
  ["#inputVehicleName", "#inputVin", "#inputDiagVersion", "#inputFaultTotal"].forEach(function (sel) {
    var el = $(sel);
    if (el) el.addEventListener("input", function () {
      readVehicleInputs();
      saveTopoStateSoon();
    });
  });
  $("#btnCountFaults").addEventListener("click", function () {
    updateTopoCounters();
    var sum = topo.faultSum || 0;
    var totalInput = $("#inputFaultTotal");
    if (totalInput) totalInput.value = String(sum);
    readVehicleInputs();
    toast("已按节点故障角标统计：共 " + sum + " 个");
  });
  $("#btnClearFlows").addEventListener("click", clearAllFlows);
  $("#btnLoadSamples").addEventListener("click", importSampleFlows);
  $("#btnAnalyzeTopo2").addEventListener("click", submitTopoAnalysis);
  $("#btnAnalyzeTopo3").addEventListener("click", submitTopoAnalysis);
  $("#btnInitialDiagnose").addEventListener("click", submitInitialDiagnosis);

  $("#btnGenFlowRows").addEventListener("click", generateFlowRowsFromSuggestions);
  $("#btnSaveFlowTemplate").addEventListener("click", function () {
    var nameInput = $("#flowTemplateName");
    var saved = saveFlowTemplate(nameInput ? nameInput.value.trim() : "", false);
    if (saved && nameInput) nameInput.value = "";
  });
  $("#btnApplyFlowTemplate").addEventListener("click", applySelectedFlowTemplate);
  $("#btnOverwriteFlowTemplate").addEventListener("click", overwriteSelectedFlowTemplate);
  $("#btnDeleteFlowTemplate").addEventListener("click", deleteSelectedFlowTemplate);
  renderFlowTemplateSelect();
  $("#btnAddFlowRow").addEventListener("click", function () {
    state.manualFlows.push(emptyManualRow("", "", "", ""));
    renderManualFlows();
    var rows = $all("#manualFlowRows .flow-row[data-row]");
    var last = rows[rows.length - 1];
    var firstInput = last && last.querySelector('input[data-field="module"]');
    if (firstInput) firstInput.focus();
  });
  $("#btnClearManualFlows").addEventListener("click", function () {
    state.manualFlows = [];
    renderManualFlows();
    toast("手动数据流已清空");
  });
  $("#manualFlowRows").addEventListener("input", function (event) {
    var input = event.target.closest("input[data-field]");
    if (!input) return;
    var wrap = input.closest(".flow-row");
    var index = Number(wrap.getAttribute("data-row"));
    var row = state.manualFlows[index];
    if (!row) return;
    row[input.getAttribute("data-field")] = input.value;
    saveTopoStateSoon();
  });
  $("#manualFlowRows").addEventListener("click", function (event) {
    var del = event.target.closest("[data-del]");
    if (!del) return;
    state.manualFlows.splice(Number(del.getAttribute("data-del")), 1);
    renderManualFlows();
  });
  $("#btnParsePaste").addEventListener("click", function () {
    addParsedFlows(parseFlowText($("#manualFlowPaste").value));
    $("#manualFlowPaste").value = "";
  });
  $("#btnPasteDemo").addEventListener("click", fillPasteDemo);

  $("#btnPickFlowFile").addEventListener("click", function () { $("#flowFileInput").click(); });
  $("#flowFileInput").addEventListener("change", function (event) {
    readFlowFile(event.target.files && event.target.files[0]);
    event.target.value = "";
  });
  $("#btnParseImport").addEventListener("click", function () {
    var rows = parseImportText($("#flowImportPaste").value);
    if (rows.length) {
      setImportedFlows(rows, "粘贴文本");
      $("#flowImportPaste").value = "";
    } else {
      toast("没解析出数据流，请检查格式");
    }
  });
  $("#btnImportFlowSample").addEventListener("click", function () {
    setImportedFlows(parseImportText(FLOW_IMPORT_SAMPLE), "示例（插枪不充电）");
  });
  $("#btnClearImportedFlows").addEventListener("click", function () {
    state.importedFlows = [];
    updateImportMeta("");
    saveTopoStateSoon();
    toast("导入的数据流已清空");
  });

  $("#btnSpeakInitial").addEventListener("click", function () {
    unlockSpeech();
    toggleSpeak(state.initialPlainText || "还没有初次诊断结果");
  });
  $("#btnCopyInitial").addEventListener("click", function () {
    if (!state.initialPlainText) { toast("还没有初次诊断结果"); return; }
    copyText(state.initialPlainText, "初次诊断结果已复制");
  });

  $("#btnSpeakTopo").addEventListener("click", function () {
    unlockSpeech();
    toggleSpeak(topoSpeechText());
  });
  $("#btnCopyTopo").addEventListener("click", function () {
    copyText(topoSpeechText() || analysisPlainText(), "分析结果已复制");
  });

  // 电路图上传（最多 4 张）
  $("#pickFileBtn").addEventListener("click", function () { $("#fileInput").click(); });
  $("#pickCameraBtn").addEventListener("click", function () { $("#cameraInput").click(); });
  $("#addMoreBtn").addEventListener("click", function () { $("#fileInput").click(); });
  $("#dropZone").addEventListener("click", function (event) {
    if (event.target.closest("button")) return;
    $("#fileInput").click();
  });
  $("#fileInput").addEventListener("change", function (event) {
    handleImageFiles(event.target.files);
    event.target.value = "";
  });
  $("#cameraInput").addEventListener("change", function (event) {
    handleImageFiles(event.target.files);
    event.target.value = "";
  });
  $("#clearImagesBtn").addEventListener("click", clearImages);
  $("#shotGallery").addEventListener("click", function (event) {
    var del = event.target.closest(".shot-del");
    if (del) removeImage(del.getAttribute("data-img"));
  });

  // 拖拽上传（支持多张）
  var dropZone = $("#dropZone");
  ["dragenter", "dragover"].forEach(function (type) {
    dropZone.addEventListener(type, function (event) {
      event.preventDefault();
      dropZone.classList.add("is-drag");
    });
  });
  ["dragleave", "drop"].forEach(function (type) {
    dropZone.addEventListener(type, function (event) {
      event.preventDefault();
      dropZone.classList.remove("is-drag");
    });
  });
  dropZone.addEventListener("drop", function (event) {
    handleImageFiles(event.dataTransfer && event.dataTransfer.files);
  });

  // Esc 关闭抽屉
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && !$("#nodeDrawer").classList.contains("hidden")) closeDrawer();
  });

  // 问诊
  $("#sendBtn").addEventListener("click", function () {
    unlockSpeech();
    sendChat($("#chatInput").value);
  });
  $("#chatInput").addEventListener("keydown", function (event) {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      sendChat($("#chatInput").value);
    }
  });
  $("#chatInput").addEventListener("focus", unlockSpeech, { once: true });
  $("#quickRow").addEventListener("click", function (event) {
    var chip = event.target.closest(".quick-chip");
    if (chip) {
      unlockSpeech();
      sendChat(chip.textContent.trim());
    }
  });
  $("#clearChatBtn").addEventListener("click", clearChat);

  // 安全清单
  $("#safetyChecklist").addEventListener("click", function (event) {
    var li = event.target.closest("li");
    if (!li) return;
    event.preventDefault();
    toggleChecklist(Number(li.getAttribute("data-index")));
  });
  $("#resetChecklistBtn").addEventListener("click", function () {
    saveChecklistState([]);
    renderChecklist();
  });

  // 新增案例
  $("#newCaseForm").addEventListener("submit", submitNewCase);
}

/* ---------------- 启动 ---------------- */
function boot() {
  renderChecklist();
  bindEvents();
  $("#statusPill").className = "status-pill is-warn";
  $("#statusText").textContent = "连接中";

  startWake("正在连接服务器…");

  wakeUp().then(function () {
    loadCases();
    loadTopology();
    // 若地址栏带 #diagnose 之类的锚点，直接切过去
    var hash = (location.hash || "").replace("#", "");
    if (["cases", "diagnose", "chat", "safety", "newcase"].indexOf(hash) !== -1) {
      setView(hash);
    }
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot);
} else {
  boot();
}
