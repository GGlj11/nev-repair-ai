"use strict";

/**
 * 新能源汽车维修案例库 + 智能诊断辅助 后端
 * - 托管 public/ 前端静态资源
 * - 代理阿里云百炼（千问）文本 / 视觉模型，Key 只存在于服务端环境变量
 * - 提供案例库读写接口（内存 + data/cases.json 持久化）
 */

const fs = require("fs");
const path = require("path");
const express = require("express");
const cors = require("cors");
const axios = require("axios");

/* ------------------------------------------------------------------ */
/* 1. 读取 .env（本地开发）；Render 等平台直接用环境变量               */
/* ------------------------------------------------------------------ */
(function loadEnvFile() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  try {
    fs.readFileSync(envPath, "utf8").split(/\r?\n/).forEach(function (line) {
      const match = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (!match || process.env[match[1]] !== undefined) return;
      process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    });
  } catch (err) {
    console.warn("[env] 读取 .env 失败：", err.message);
  }
})();

/* ------------------------------------------------------------------ */
/* 2. 配置                                                             */
/* ------------------------------------------------------------------ */
const PORT = Number(process.env.PORT) || 3000;

const QWEN_API_KEY = String(process.env.QWEN_API_KEY || "").trim();
const QWEN_API_URL =
  process.env.QWEN_API_URL ||
  "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions";
const TEXT_MODEL = process.env.QWEN_MODEL || "qwen-max";
// 视觉模型留空时复用文本模型（兼容已跑通的多模态模型名，如 qwen3.8-max）
const VISION_MODEL = (process.env.QWEN_VISION_MODEL || "").trim() || TEXT_MODEL;
const AI_TIMEOUT = Number(process.env.AI_TIMEOUT_MS) || 120000;

// 占位符不算配置好，避免上线后才发现 Key 是示例值
const KEY_READY =
  /^sk-[A-Za-z0-9._-]{8,}$/.test(QWEN_API_KEY) &&
  !/填|your|yourkey|xxxx|placeholder/i.test(QWEN_API_KEY);

const app = express();
app.disable("x-powered-by");

/* ------------------------------------------------------------------ */
/* 3. 中间件                                                           */
/* ------------------------------------------------------------------ */
app.use(cors());
// 电路图 / 线束图经前端压缩后一般 200~600KB，上限留足余量（15MB 以上）
app.use(express.json({ limit: "20mb" }));

// 让 HTTPS 页面访问本机服务时不触发 Private Network Access 拦截
app.use(function (req, res, next) {
  if (req.headers["access-control-request-private-network"] === "true") {
    res.setHeader("Access-Control-Allow-Private-Network", "true");
  }
  next();
});

/* ------------------------------------------------------------------ */
/* 4. 案例库存储                                                       */
/* ------------------------------------------------------------------ */
const DATA_DIR = path.join(__dirname, "data");
const CASES_FILE = path.join(DATA_DIR, "cases.json");

let cases = [];
let persistEnabled = true;

function loadCases() {
  try {
    const raw = fs.readFileSync(CASES_FILE, "utf8");
    const parsed = JSON.parse(raw);
    cases = Array.isArray(parsed) ? parsed : [];
    console.log("[cases] 已载入 " + cases.length + " 条案例");
  } catch (err) {
    cases = [];
    console.warn("[cases] 案例文件读取失败：", err.message);
  }
}

function persistCases() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CASES_FILE, JSON.stringify(cases, null, 2), "utf8");
    persistEnabled = true;
    return true;
  } catch (err) {
    // Render 免费实例磁盘可写，但重新部署会还原；写失败也不影响本次使用
    persistEnabled = false;
    console.warn("[cases] 写盘失败（仅内存保存）：", err.message);
    return false;
  }
}

loadCases();

/* ------------------------------------------------------------------ */
/* 5. 静态资源                                                         */
/* ------------------------------------------------------------------ */
const PUBLIC_DIR = path.join(__dirname, "public");
app.use(
  express.static(PUBLIC_DIR, {
    extensions: ["html"],
    setHeaders: function (res) {
      res.setHeader("Cache-Control", "no-cache");
    }
  })
);

app.get("/", function (req, res) {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

/* ------------------------------------------------------------------ */
/* 6. 健康检查（前端用它判断是否需要唤醒）                             */
/* ------------------------------------------------------------------ */
app.get("/api/health", function (req, res) {
  res.json({
    ok: true,
    service: "nev-repair-diagnosis",
    time: new Date().toISOString(),
    uptime: Math.round(process.uptime()),
    model: TEXT_MODEL,
    visionModel: VISION_MODEL,
    key_configured: KEY_READY,
    cases: cases.length
  });
});

/* ------------------------------------------------------------------ */
/* 7. 案例接口                                                         */
/* ------------------------------------------------------------------ */
function toList(value) {
  if (Array.isArray(value)) {
    return value.map(function (item) { return String(item).trim(); }).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(/[,，、;；\n]/)
      .map(function (item) { return item.trim(); })
      .filter(Boolean);
  }
  return [];
}

app.get("/api/cases", function (req, res) {
  const keyword = String(req.query.keyword || "").trim().toLowerCase();
  const brand = String(req.query.brand || "").trim();
  const system = String(req.query.system || "").trim();

  let list = cases.slice();

  if (brand && brand !== "全部") {
    list = list.filter(function (item) { return item.brand === brand; });
  }
  if (system && system !== "全部") {
    list = list.filter(function (item) {
      return Array.isArray(item.systems) && item.systems.indexOf(system) !== -1;
    });
  }
  if (keyword) {
    list = list.filter(function (item) {
      const haystack = [
        item.title, item.brand, item.model, item.year, item.symptom,
        item.diagnosis, item.topology, item.result,
        (item.codes || []).join(" "),
        (item.systems || []).join(" "),
        (item.tags || []).join(" "),
        (item.steps || []).join(" ")
      ].join(" ").toLowerCase();
      return haystack.indexOf(keyword) !== -1;
    });
  }

  res.json({ ok: true, total: list.length, cases: list });
});

app.post("/api/cases", function (req, res) {
  const body = req.body || {};
  const title = String(body.title || "").trim();
  const symptom = String(body.symptom || "").trim();

  if (!title || !symptom) {
    return res.status(400).json({ ok: false, error: "请至少填写“案例标题”和“故障现象”。" });
  }

  const created = {
    id: "user-" + Date.now().toString(36),
    title: title,
    brand: String(body.brand || "其他").trim() || "其他",
    model: String(body.model || "").trim(),
    year: String(body.year || "").trim(),
    systems: toList(body.systems),
    symptom: symptom,
    codes: toList(body.codes).map(function (code) { return code.toUpperCase(); }),
    topology: String(body.topology || "").trim(),
    diagnosis: String(body.diagnosis || "").trim(),
    steps: toList(body.steps),
    result: String(body.result || "").trim(),
    safety: String(body.safety || "").trim(),
    tags: toList(body.tags),
    source: "user",
    createdAt: new Date().toISOString()
  };

  cases.unshift(created);
  const persisted = persistCases();

  res.json({
    ok: true,
    case: created,
    persisted: persisted,
    notice: persisted
      ? "已保存到 data/cases.json，重启服务后依然存在。"
      : "本次已加入案例库，但磁盘写入失败，重启后会丢失（部署平台可能只提供临时磁盘）。"
  });
});

/* ------------------------------------------------------------------ */
/* 7.5 拓扑预设数据（节点、数据流模板、示例值）                        */
/* ------------------------------------------------------------------ */
const TOPOLOGY_FILE = path.join(DATA_DIR, "topology.json");

app.get("/api/topology", function (req, res) {
  try {
    const raw = fs.readFileSync(TOPOLOGY_FILE, "utf8");
    res.json({ ok: true, topology: JSON.parse(raw) });
  } catch (err) {
    console.error("[topology] 读取失败：", err.message);
    res.status(500).json({ ok: false, error: "拓扑预设数据读取失败，请检查 data/topology.json。" });
  }
});

/* ------------------------------------------------------------------ */
/* 8. 调用千问                                                         */
/* ------------------------------------------------------------------ */
function noKeyError() {
  const err = new Error("NO_KEY");
  err.code = "NO_KEY";
  return err;
}

async function callQwen(model, messages) {
  if (!KEY_READY) throw noKeyError();

  const upstream = await axios.post(
    QWEN_API_URL,
    {
      model: model,
      messages: messages,
      stream: false,
      // 关闭长推理，避免大图分析耗时过长被 Render / 网关掐断
      enable_thinking: false
    },
    {
      headers: {
        Authorization: "Bearer " + QWEN_API_KEY,
        "Content-Type": "application/json"
      },
      timeout: AI_TIMEOUT,
      maxBodyLength: Infinity,
      validateStatus: function () { return true; }
    }
  );

  return upstream;
}

function pickContent(payload) {
  try {
    return payload.choices[0].message.content || "";
  } catch (err) {
    return "";
  }
}

function upstreamMessage(status, data) {
  const detail =
    (data && data.error && (data.error.message || data.error.code)) ||
    (data && data.message) ||
    (typeof data === "string" ? data.slice(0, 300) : "");

  if (status === 401 || status === 403) {
    return "百炼 Key 校验失败（" + status + "）：请检查 QWEN_API_KEY 是否正确、是否已开通对应模型权限。";
  }
  if (status === 404) {
    return "模型不存在（404）：请检查 .env 里的 QWEN_MODEL / QWEN_VISION_MODEL 是否为你账号可用的模型名。" + (detail ? " 原始信息：" + detail : "");
  }
  if (status === 429) {
    return "调用太频繁或额度不足（429）：请稍后再试，或到百炼控制台确认免费额度。";
  }
  if (status >= 500) {
    return "阿里云百炼服务暂时不可用（" + status + "），请稍后重试。";
  }
  return "调用模型失败（" + status + "）" + (detail ? "：" + detail : "。");
}

function extractJson(text) {
  if (!text || typeof text !== "string") return null;
  const cleaned = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch (err) {
    return null;
  }
}

function normalizeImage(image) {
  if (!image || typeof image !== "string") return "";
  return /^data:image\//i.test(image) ? image : "data:image/jpeg;base64," + image;
}

/* ------------------------------------------------------------------ */
/* 9. 诊断仪截图 / 拓扑图分析                                          */
/* ------------------------------------------------------------------ */
const VISION_SYSTEM_PROMPT = [
  "你是新能源汽车（纯电/混动）主机厂级别的诊断技术支持工程师，擅长解读诊断仪拓扑扫描界面、"
  + "整车网络拓扑、故障码与数据流，服务对象是一线维修技师。",
  "",
  "硬性要求：",
  "1. 只依据图片中真实可见的内容作答。看不清、被裁切、反光、模糊的节点，必须在 imageQuality 里说明，并提示重新拍摄，严禁猜测或编造型号、故障码。",
  "2. 若图片无法辨认，把 imageQuality.ok 设为 false，imageQuality.advice 给出具体补拍建议（例如：靠近屏幕、正对拍摄、关闭反光、切到拓扑全览页、附上故障码列表），其余字段可留空数组。",
  "3. 颜色含义按常见诊断仪约定判断：绿色=已通信正常；灰色=未扫描/无应答/该车型未配置；红色或橙色带数字角标=该模块内部存有对应数量的故障码。若图片中有图例，以图例为准。",
  "4. 排查优先级固定为：公共供电与搭铁 → 网络通信（CAN/LIN 物理层、终端电阻、网关转发）→ 模块本身 → 执行器与线路。不能一上来就建议换件。",
  "5. 必须给出可执行的分步流程，步骤里写清测什么、正常值范围、异常如何判断。",
  "6. 全程用中文，术语准确，不写空话套话；不要用 Markdown 代码块包裹 JSON。",
  "",
  "只输出一个 JSON 对象，结构如下（严格按此字段名）：",
  "{",
  '  "imageType": "诊断仪拓扑图 / 故障码列表 / 数据流截图 / 其他",',
  '  "vehicleGuess": {"brand": "", "model": "", "year": "", "vin": ""},',
  '  "imageQuality": {"ok": true, "issues": [], "advice": ""},',
  '  "networkSegments": [{"name": "E_CAN", "role": "动力电控网段", "status": "正常/异常/未知", "evidence": "图中依据"}],',
  '  "nodes": {',
  '    "normal": ["VCU", "BMS"],',
  '    "unscanned": [{"name": "BSD", "note": "灰色，未扫描"}],',
  '    "faulty": [{"name": "IPB/BSC", "faultCount": 1, "segment": "C_CAN"}]',
  "  },",
  '  "faultCodes": [{"code": "U0121", "meaning": "", "relatedModule": ""}],',
  '  "summary": "3~5 句话的结构化识别摘要",',
  '  "priority": [{"order": 1, "target": "12V 供电与搭铁", "reason": "为什么先查这里"}],',
  '  "steps": [{"step": 1, "title": "测 12V 蓄电池与 DC-DC 输出", "detail": "怎么测、正常值、异常判断"}],',
  '  "tools": ["万用表", "示波器", "诊断仪"],',
  '  "safety": ["高压安全提醒，逐条列出"],',
  '  "relatedCaseTags": ["CAN通信", "IPB", "比亚迪"],',
  '  "needMoreInfo": ["还需要技师补充什么信息"]',
  "}"
].join("\n");

app.post("/api/analyze-image", async function (req, res) {
  const body = req.body || {};
  const image = normalizeImage(body.image || "");
  if (!image) {
    return res.status(400).json({ ok: false, error: "没有收到图片，请重新选择诊断仪截图或拍照。" });
  }

  const meta = body.meta || {};
  const metaLines = [
    "车型：" + (meta.brand || "未提供") + " " + (meta.model || ""),
    "年份：" + (meta.year || "未提供"),
    "VIN：" + (meta.vin || "未提供"),
    "故障现象：" + (meta.symptom || "未提供"),
    "已知故障码：" + (meta.codes || "未提供"),
    "补充说明：" + (meta.extra || "无")
  ].join("\n");

  const userText = [
    "下面这张图是新能源汽车诊断仪的截图（可能是拓扑扫描界面或故障码列表）。",
    "技师提供的背景信息：",
    metaLines,
    "",
    "请按系统提示中的 JSON 结构输出分析结果；若图片信息不足，请如实说明并提示补拍。"
  ].join("\n");

  try {
    const upstream = await callQwen(VISION_MODEL, [
      { role: "system", content: VISION_SYSTEM_PROMPT },
      {
        role: "user",
        content: [
          { type: "text", text: userText },
          { type: "image_url", image_url: { url: image } }
        ]
      }
    ]);

    if (upstream.status !== 200) {
      console.error("[analyze-image] 上游返回", upstream.status);
      return res.status(upstream.status).json({
        ok: false,
        error: upstreamMessage(upstream.status, upstream.data)
      });
    }

    const raw = pickContent(upstream.data);
    const structured = extractJson(raw);

    if (!raw) {
      return res.status(502).json({ ok: false, error: "模型没有返回内容，请稍后重试或换一张更清晰的截图。" });
    }

    return res.json({
      ok: true,
      model: VISION_MODEL,
      structured: structured,
      raw: structured ? "" : raw
    });
  } catch (err) {
    console.error("[analyze-image] 失败：", err.message);
    if (err.code === "NO_KEY") {
      return res.status(503).json({
        ok: false,
        error: "服务端还没有配置千问 API Key。请在 .env（或 Render 环境变量）里填写 QWEN_API_KEY 后重启服务。"
      });
    }
    if (err.code === "ECONNABORTED") {
      return res.status(504).json({
        ok: false,
        error: "模型分析超时（超过 " + Math.round(AI_TIMEOUT / 1000) + " 秒）。请换一张更小更清晰的截图，或稍后重试。"
      });
    }
    return res.status(502).json({
      ok: false,
      error: "图片分析请求失败：" + (err.message || "网络异常") + "。请检查服务器网络后重试。"
    });
  }
});

/* ------------------------------------------------------------------ */
/* 10. 拓扑图 + 数据流综合分析                                         */
/* ------------------------------------------------------------------ */
const STATUS_LABEL = {
  normal: "正常",
  fault: "有故障",
  noresp: "无应答",
  unscanned: "未扫描"
};

const CHARGE_MODE_LABEL = {
  unplugged: "未插充电枪",
  ac: "插上交流充电枪",
  dc: "插上直流充电枪"
};

const TOPO_SYSTEM_PROMPT = [
  "你是新能源汽车（纯电/混动）主机厂级别的诊断技术支持工程师，正在协助一线技师分析一份"
  + "“诊断仪拓扑扫描 + 手工录入数据流 +（可选）电路图/线束图/针脚图”的现场记录。",
  "",
  "【最重要的原则】",
  "1. 必须把模块分成三类分别给结论，不能混着说：",
  "   A. 有故障码的模块：按故障码含义 + 冻结帧 + 相关数据流验证；",
  "   B. 无故障码但数据流异常的模块：从传感器漂移、线束接触电阻、CAN 干扰、模块内部自检未报码、"
  + "      数据流超范围/不刷新/数值冻结等角度分析，说明“为什么没报码但确实不正常”；",
  "   C. 无应答/未扫描的模块：必须按“公共供电 → 搭铁 → CAN/LIN 物理层与网关 → 模块本身”的顺序判断，"
  + "      并说明如何用最小代价区分这四种可能（例如测电压、测终端电阻、跨接已知好模块）。",
  "2. 若提供了图片（可能多张），一律把图片当作“新能源汽车电路图 / 线束图 / 插头针脚图”来读：",
  "   - 读出图中与故障模块相关的保险丝编号与容量、继电器、接插件编号与针脚号、CAN-H/CAN-L、"
  + "    信号线线色、搭铁点编号、供电回路走向；",
  "   - 给出电路级排查点（测哪个针脚、万用表档位、参考电压/电阻/通断、示波器波形特征、异常如何判定）；",
  "   - 有故障码模块和无故障码但数据流异常的模块，都要落到具体回路上判断，而不是泛泛而谈。",
  "3. 如果图片模糊、不是电路图、或关键针脚编号看不清，circuitAnalysis.readable 置 false 并说明缺什么，"
  + "严禁编造针脚号、保险丝编号或线色。",
  "4. 如果本次没有附带图片，circuitAnalysis.usedImage 置 false，只给通用的电路检查思路，不要假装已经识别电路图。",
  "5. 只依据给定信息推理。技师没有提供的数据流，不要编造数值；缺少关键数据时在 missingInfo 里列出"
  + "“还需要读哪几个数据流/补测哪几项”，并说明缺了它们为什么无法定性。",
  "6. 数据流判断要给出参照：压差、温差、绝缘电阻、母线电压与单体总电压是否一致、电流方向、"
  + "温度上升速率、踏板/档位/扭矩请求与实际是否匹配等，写清“正常范围”和“本例是否异常”。",
  "6.1 技师为部分参数填了“参考范围/参考值”。判断异常时先以技师给的参考范围为基准逐项对比实测值，"
  + "参考范围缺失时再用厂家标准补；两者冲突要说明差异，不要无视技师给的参考值。"
  + "注意区分“未插枪/未进入充电”的正常状态（如 OBC S2 断开、直流侧电流 0A、连接装置未连接）与真正的故障。",
  "6.2 技师为每个模块标注了充电工况（未插充电枪 / 插上交流充电枪 / 插上直流充电枪）。"
  + "判断时必须结合工况校验数据自洽性，并单独列出“工况矛盾点”，例如："
  + "未插枪却出现充电请求/CP 有电压/S2 闭合/充电电流非 0；"
  + "插交流枪后连接装置仍显示未连接、S2 仍断开、CP 仍为 0V、交流侧无电压、直流侧无电流；"
  + "插直流枪却要求 OBC 输出或交流侧有输入；"
  + "BMS 已允许充电但主正/主负继电器未闭合，或继电器已闭合却无充电电流。"
  + "矛盾点优先于“数值是否在范围内”作为排查线索。",
  "7. 排查优先级固定为：公共供电与搭铁 → 保险/继电器 → 网络通信 → 传感器信号 → 执行器与机械部件。"
  + "禁止一上来建议换件。",
  "8. 全程用中文，术语准确，步骤要能直接照着做（写清测点、针脚、档位、参考值）。不要使用 Markdown 标记。",
  "9. 只输出一个 JSON 对象，不要用代码块包裹，字段名必须与下面完全一致：",
  "{",
  '  "topologySummary": "3~6 句话：拓扑整体状态、故障集中在哪些网段、哪些模块失联",',
  '  "circuitAnalysis": {"usedImage": true, "readable": true, "imageType": "电路图/线束图/针脚图/非电路图/未上传", "notes": ""},',
  '  "circuitFindings": ["电路级结论，如：IPB 供电经 F12(10A) → 接插件 C11 针脚 3，实测应有 12V"],',
  '  "circuitPoints": [{"module": "IPB/BSC", "circuit": "供电/搭铁/CAN-H/CAN-L/信号线/保险丝/继电器", "pin": "C11-3", "test": "测什么、用什么档位", "normal": "正常值范围", "abnormal": "异常判断"}],',
  '  "abnormalData": [{"module": "BMS", "parameter": "压差", "value": "380mV", "reference": "技师给的参考范围或厂家标准", "judgement": "异常/临界/正常/数据缺失", "reason": "为什么"}],',
  '  "faultModules": [{"module": "IPB/BSC", "codes": ["C0035"], "focus": "重点查什么", "checks": ["具体动作"]}],',
  '  "noCodeFaults": [{"module": "", "hypothesis": "无码但异常的可能机理", "evidence": "数据流依据", "verify": "如何验证"}],',
  '  "noResponse": [{"module": "EPB", "segment": "C_CAN", "likely": "供电/搭铁/CAN/模块本身中最可能的", "verify": "如何一步步排除"}],',
  '  "priority": [{"order": 1, "target": "", "reason": ""}],',
  '  "steps": [{"step": 1, "title": "", "detail": "测什么针脚、什么档位、正常值、异常判断"}],',
  '  "nextData": ["还需要读取的数据流或要补测的项目"],',
  '  "relatedCaseTags": ["CAN通信", "IPB", "比亚迪"],',
  '  "safety": ["高压安全提醒，逐条"],',
  '  "missingInfo": ["技师还需补充的信息"],',
  '  "confidence": "high/medium/low"',
  "}"
].join("\n");

function buildTopologyText(payload, imageCount) {
  const vehicle = payload.vehicle || {};
  const nodes = Array.isArray(payload.nodes) ? payload.nodes : [];
  const notes = payload.notes || {};

  const byStatus = { normal: [], fault: [], noresp: [], unscanned: [] };
  nodes.forEach(function (node) {
    const status = byStatus[node.status] ? node.status : "unscanned";
    byStatus[status].push(node);
  });

  const lines = [];
  const vehicleName = vehicle.name ||
    [vehicle.brand, vehicle.model, vehicle.year].filter(Boolean).join(" ");
  lines.push("【车辆信息】");
  lines.push("车型：" + (vehicleName || "未提供"));
  lines.push("VIN：" + (vehicle.vin || "未提供"));
  lines.push("诊断仪版本：" + (vehicle.diagVersion || "未提供"));
  lines.push("故障码总数（技师填写）：" + (vehicle.faultCodeTotal != null ? vehicle.faultCodeTotal : "未提供"));
  lines.push("");

  lines.push("【A. 有故障码的模块】");
  if (!byStatus.fault.length) {
    lines.push("无（拓扑上没有任何模块显示故障角标）");
  } else {
    byStatus.fault.forEach(function (node) {
      const codes = (node.codes || []).filter(Boolean);
      lines.push("- " + node.name + "（" + node.segment + "）：故障数 " + (node.faultCount || 0) +
        (codes.length ? "，故障码：" + codes.join("、") : "，故障码未录入"));
    });
  }
  lines.push("");

  lines.push("【B. 无应答的模块】");
  lines.push(byStatus.noresp.length
    ? byStatus.noresp.map(function (node) { return node.name + "（" + node.segment + "）"; }).join("、")
    : "无");
  lines.push("");

  lines.push("【C. 未扫描的模块】");
  lines.push(byStatus.unscanned.length
    ? byStatus.unscanned.map(function (node) { return node.name + "（" + node.segment + "）"; }).join("、")
    : "无");
  lines.push("");

  lines.push("【D. 正常的模块】");
  lines.push(byStatus.normal.length
    ? byStatus.normal.map(function (node) { return node.name; }).join("、")
    : "无");
  lines.push("");

  lines.push("【E. 技师手动录入的数据流】");
  let flowCount = 0;
  nodes.forEach(function (node) {
    const rows = Array.isArray(node.dataFlow) ? node.dataFlow.filter(function (row) {
      return row && (String(row.name || "").trim() || String(row.value || "").trim());
    }) : [];
    if (!rows.length) return;
    flowCount += rows.length;
    lines.push("■ " + node.name + "（" + node.segment + "，" + (STATUS_LABEL[node.status] || "未知") +
      "，充电工况：" + (CHARGE_MODE_LABEL[node.chargeMode] || CHARGE_MODE_LABEL.unplugged) + "）");
    rows.forEach(function (row) {
      lines.push("  " + (row.name || "未命名参数") + " = " + (row.value || "空") +
        (row.unit ? " " + row.unit : "") +
        (row.range ? "（参考范围：" + row.range + "）" : "") +
        (row.note ? "（备注：" + row.note + "）" : ""));
    });
  });
  if (!flowCount) lines.push("技师尚未录入任何数据流。");
  lines.push("");

  lines.push("【E2. 手工逐行录入的数据流（第二步表格）】");
  const manualFlows = Array.isArray(payload.manualFlows) ? payload.manualFlows : [];
  if (!manualFlows.length) {
    lines.push("无");
  } else {
    manualFlows.forEach(function (row) {
      lines.push("- [" + (row.module || "未标模块") + "] " + (row.name || "未命名参数") + " = " +
        (row.value || "空") + (row.unit ? " " + row.unit : "") +
        (row.range ? "（参考范围：" + row.range + "）" : "") +
        (row.note ? "（备注：" + row.note + "）" : ""));
    });
  }
  lines.push("");

  lines.push("【E3. 导入的数据流（JSON / CSV / TXT）】");
  const importedFlows = Array.isArray(payload.importedFlows) ? payload.importedFlows : [];
  if (!importedFlows.length) {
    lines.push("无");
  } else {
    importedFlows.forEach(function (row) {
      lines.push("- [" + (row.module || "未标模块") + "] " + (row.name || "未命名参数") + " = " +
        (row.value || "空") + (row.unit ? " " + row.unit : "") +
        (row.range ? "（参考范围：" + row.range + "）" : "") +
        (row.note ? "（备注：" + row.note + "）" : ""));
    });
  }
  lines.push("");
  lines.push("注意：以上三处数据流（模块抽屉、手工表格、导入文件）如出现同名参数，按“模块抽屉 > 手工表格 > 导入”优先级判断，并在结论里说明口径差异。");
  lines.push("");

  lines.push("【F. 技师补充的描述】");
  lines.push("故障现象：" + (notes.symptom || "未提供"));
  lines.push("已知故障码：" + (notes.codes || "未提供"));
  lines.push("维修历史：" + (notes.history || "未提供"));
  lines.push("");

  lines.push("【G. 电路图 / 线束图 / 针脚图】");
  lines.push(imageCount > 0
    ? "本次已附 " + imageCount + " 张电路图 / 线束图 / 针脚图，请按电路图语义逐张识别，"
      + "并结合拓扑与数据流给出电路级排查点；多个图之间若存在矛盾，说明差异。"
    : "本次未上传电路图，circuitAnalysis.usedImage 置 false，只给通用电路检查思路，不要假装识别了图纸。");
  lines.push("");

  lines.push("请据此输出 JSON 分析结果。若某类模块信息为空，对应数组给空数组即可，不要编造。");
  return lines.join("\n");
}

const INITIAL_SYSTEM_PROMPT = [
  "你是新能源汽车（纯电/混动）主机厂级别的诊断技术支持工程师，正在做“第一轮初诊”。",
  "技师只提供了车型信息、诊断仪拓扑扫描状态和故障描述，还没有读取任何数据流。",
  "",
  "本轮唯一目的：判断大致方向，并明确告诉技师接下来要读哪些数据流。",
  "要求：",
  "1. 必须区分三类模块：有故障码的 / 无故障码但可能数据流异常的 / 无应答或未扫描的；分别说明该往哪个方向查。",
  "2. “建议读取的数据流清单”按模块分组（BMS、DMCU、VCU、IPB/BSC、OBC、DC_DC、PTC 等，按本车实际存在的模块），",
  "   只列与本次故障真正相关的参数，每项写清单位、正常范围或重点观察点，避免罗列无关参数。",
  "3. 这一轮不要给最终维修结论，也不要把“可能”说成“确定”；技师没提供的数值一律不要编造。",
  "4. 排查顺序遵循：公共供电与搭铁 → 保险/继电器 → 网络通信 → 传感器信号 → 执行器与机械部件。",
  "5. 结尾提示技师：把读到的数据流填到页面第二步，再点“再次 AI 分析”。",
  "6. 给出高压安全提醒（断电、验电、绝缘防护、持证操作）。全程中文，不用 Markdown，只输出一个 JSON 对象：",
  "{",
  '  "direction": ["初步方向1", "初步方向2"],',
  '  "judgement": {"withCodes": "有故障码的模块怎么查", "noCodes": "无故障码但数据流可疑怎么查", "noResponse": "无应答/未扫描怎么查"},',
  '  "suggestedFlows": [{"module": "BMS", "items": [{"name": "压差", "unit": "mV", "normalRange": "静置 <50mV", "why": "判断单体一致性"}]}],',
  '  "priority": ["先做…", "再做…"],',
  '  "nextStepTip": "请把读取到的数据流填到下方第二步，再点“再次 AI 分析”。",',
  '  "missingInfo": ["还需要技师补充的信息"],',
  '  "safety": ["高压安全提醒，逐条"]',
  "}"
].join("\n");

function buildInitialText(payload) {
  return buildTopologyText(payload, 0) +
    "\n\n【本轮任务】这是第一轮初诊：技师还没有读取数据流。" +
    "请按 INITIAL 结构输出：初步方向、按模块分组的建议读取数据流清单（含单位与正常范围/观察点）、" +
    "排查顺序、下一步提示、高压安全提醒。不要给最终维修结论，也不要假设任何未提供的数值。";
}

/* ------------------------------------------------------------------ */
/* 9.1 单模块 AI 分析（只发当前模块，轻量快速）                        */
/* ------------------------------------------------------------------ */
const MODULE_SYSTEM_PROMPT = [
  "你是新能源汽车主机厂诊断技术支持工程师。本次只分析【一个控制模块】，不要分析其他模块，不要给整车拓扑结论。",
  "要求：",
  "1. 只依据技师给的该模块数据流、模块状态与参考范围判断，缺数据就写“数据不足”，不要编造数值。",
  "2. 必须结合充电工况（未插充电枪/插交流/插直流）先校验工况矛盾，再判断数值是否超范围。",
  "3. 输出要短，适合手机阅读：异常项最多 5 条，可能原因最多 3 条，下一步排查最多 4 条。",
  "4. 不确定的写“需实测确认”。涉及高压部件必须给安全提醒。",
  "只输出 JSON，不要 Markdown：",
  "{",
  '  "module": "模块名", "chargeMode": "工况", "overall": "正常/异常/数据不足",',
  '  "summary": "一句话结论",',
  '  "normalItems": ["参数：为何正常"],',
  '  "abnormalItems": [{"parameter": "", "value": "", "reference": "", "judgement": "异常/临界/矛盾", "reason": ""}],',
  '  "contradictions": ["工况与信号矛盾点"],',
  '  "causes": ["可能原因"],',
  '  "nextSteps": ["下一步读取或测量"],',
  '  "safety": "高压安全提醒"',
  "}"
].join("\n");

function buildModuleText(body) {
  const vehicle = body.vehicle || {};
  const module = body.module || {};
  const rows = Array.isArray(body.dataFlow) ? body.dataFlow : [];
  const mode = CHARGE_MODE_LABEL[body.chargeMode] || CHARGE_MODE_LABEL.unplugged;
  const vehicleName = vehicle.name ||
    [vehicle.brand, vehicle.model, vehicle.year].filter(Boolean).join(" ");
  const lines = [];
  lines.push("【车辆】" + (vehicleName || "未提供"));
  if (vehicle.vin) lines.push("VIN：" + vehicle.vin);
  if (vehicle.diagVersion) lines.push("诊断仪版本：" + vehicle.diagVersion);
  lines.push("");
  lines.push("【当前模块】" + (module.name || "未提供") + (module.segment ? "（" + module.segment + "）" : ""));
  lines.push("模块状态：" + (STATUS_LABEL[module.status] || "未知") +
    "；故障数：" + (module.faultCount || 0) +
    ((module.codes || []).length ? "；故障码：" + module.codes.join("、") : ""));
  if (module.note) lines.push("技师备注：" + module.note);
  lines.push("充电工况：" + mode);
  lines.push("");
  lines.push("【该模块数据流】");
  rows.forEach(function (row) {
    lines.push("- " + (row.name || "未命名") + " = " + (row.value || "空") +
      (row.unit ? " " + row.unit : "") +
      (row.range ? "（参考范围：" + row.range + "）" : "") +
      (row.note ? "（备注：" + row.note + "）" : ""));
  });
  lines.push("");
  lines.push("请只分析该模块在当前工况下是否正常，不要涉及其他模块，也不要给整车结论。");
  return lines.join("\n");
}

app.post("/api/analyze-module", async function (req, res) {
  const body = req.body || {};
  const module = body.module || {};
  const rows = (Array.isArray(body.dataFlow) ? body.dataFlow : []).filter(function (row) {
    return row && String(row.value == null ? "" : row.value).trim() !== "";
  });

  if (!module.name) {
    return res.status(400).json({ ok: false, error: "没有收到模块名称，请刷新页面后重试。" });
  }
  if (!rows.length) {
    return res.status(400).json({ ok: false, error: "该模块还没有填写数据流，请先载入示例或手动填写后再分析。" });
  }

  try {
    const upstream = await callQwen(TEXT_MODEL, [
      { role: "system", content: MODULE_SYSTEM_PROMPT },
      { role: "user", content: buildModuleText(body) }
    ]);

    if (upstream.status !== 200) {
      console.error("[analyze-module] 上游返回", upstream.status);
      return res.status(upstream.status).json({
        ok: false,
        error: upstreamMessage(upstream.status, upstream.data)
      });
    }

    const raw = pickContent(upstream.data);
    if (!raw) {
      return res.status(502).json({ ok: false, error: "模型没有返回内容，请稍后重试。" });
    }

    return res.json({
      ok: true,
      module: module.name,
      model: TEXT_MODEL,
      structured: extractJson(raw),
      raw: extractJson(raw) ? "" : raw
    });
  } catch (err) {
    console.error("[analyze-module] 失败：", err.message);
    if (err.code === "NO_KEY") {
      return res.status(503).json({
        ok: false,
        error: "服务端还没有配置千问 API Key。请在 .env（或 Render 环境变量）里填写 QWEN_API_KEY 后重启服务。"
      });
    }
    if (err.code === "ECONNABORTED") {
      return res.status(504).json({ ok: false, error: "模块分析超时，请稍后重试。" });
    }
    return res.status(502).json({
      ok: false,
      error: "模块分析失败：" + (err.message || "网络异常") + "，可稍后重试。"
    });
  }
});

app.post("/api/analyze-topology", async function (req, res) {
  const body = req.body || {};
  const payload = {
    vehicle: body.vehicle || {},
    nodes: Array.isArray(body.nodes) ? body.nodes : [],
    notes: body.notes || {},
    manualFlows: Array.isArray(body.manualFlows) ? body.manualFlows : [],
    importedFlows: Array.isArray(body.importedFlows) ? body.importedFlows : []
  };
  const stage = String(body.stage || "deep") === "initial" ? "initial" : "deep";

  if (!payload.nodes.length) {
    return res.status(400).json({ ok: false, error: "没有收到拓扑节点数据，请刷新页面后重试。" });
  }

  // 电路图字段兼容：circuitImages 数组 + 单图字段
  const candidates = [];
  if (Array.isArray(body.circuitImages)) {
    body.circuitImages.forEach(function (item) { candidates.push(item); });
  }
  candidates.push(body.circuitImage, body.schematicImage, body.image);

  const images = [];
  candidates.forEach(function (item) {
    const normalized = normalizeImage(item || "");
    if (!normalized) return;
    if (images.indexOf(normalized) === -1 && images.length < 4) images.push(normalized);
  });

  const imageCount = images.length;
  const image = imageCount ? images[0] : "";

  let imageUsed = imageCount > 0;
  let imageNote = imageCount
    ? "已结合上传的 " + imageCount + " 张电路图 / 线束图 / 针脚图分析。"
    : "未上传电路图，本次仅基于拓扑状态与数据流分析。";
  let usedModel = imageCount > 0 ? VISION_MODEL : TEXT_MODEL;

  const text = buildTopologyText(payload, imageCount);

  try {
    let upstream = null;

    if (stage === "initial") {
      imageUsed = false;
      imageNote = "初次诊断只提交车型、拓扑与故障描述，未附电路图。";
      usedModel = TEXT_MODEL;
      upstream = await callQwen(TEXT_MODEL, [
        { role: "system", content: INITIAL_SYSTEM_PROMPT },
        { role: "user", content: buildInitialText(payload) }
      ]);
    } else if (imageCount > 0) {
      const blocks = [{
        type: "text",
        text: text + "\n\n本次共附 " + imageCount + " 张图片，均为新能源汽车电路图 / 线束图 / 插头针脚图。"
          + "请逐张识别，并综合各图给出：保险丝编号与容量、继电器、接插件编号与针脚、CAN-H/CAN-L 线色、搭铁点；"
          + "看不清的针脚号不要编造，按图号区分引用。"
      }];
      images.forEach(function (url) {
        blocks.push({ type: "image_url", image_url: { url: url } });
      });

      upstream = await callQwen(VISION_MODEL, [
        { role: "system", content: TOPO_SYSTEM_PROMPT },
        { role: "user", content: blocks }
      ]);

      // 模型不支持图片输入：明确降级为纯文本，不假装识别了电路图
      if (upstream.status !== 200 && [400, 404, 415, 422].indexOf(upstream.status) !== -1) {
        console.warn("[analyze-topology] 视觉调用失败（" + upstream.status + "），降级为纯文本分析");
        imageUsed = false;
        imageNote = "当前模型未能接收图片（HTTP " + upstream.status + "），电路图未参与识别，"
          + "结论仅基于拓扑与数据流。如需识别电路图，请把环境变量 QWEN_VISION_MODEL 配成多模态模型（如 qwen-vl-max）。";
        usedModel = TEXT_MODEL;
        upstream = await callQwen(TEXT_MODEL, [
          { role: "system", content: TOPO_SYSTEM_PROMPT },
          { role: "user", content: text }
        ]);
      }
    } else {
      upstream = await callQwen(TEXT_MODEL, [
        { role: "system", content: TOPO_SYSTEM_PROMPT },
        { role: "user", content: text }
      ]);
    }

    if (upstream.status !== 200) {
      console.error("[analyze-topology] 上游返回", upstream.status);
      return res.status(upstream.status).json({
        ok: false,
        error: upstreamMessage(upstream.status, upstream.data)
      });
    }

    const raw = pickContent(upstream.data);
    if (!raw) {
      return res.status(502).json({ ok: false, error: "模型没有返回内容，请稍后重试。" });
    }

    const structured = extractJson(raw);
    return res.json({
      ok: true,
      stage: stage,
      model: usedModel,
      imageUsed: imageUsed,
      imageNote: imageNote,
      structured: structured,
      raw: structured ? "" : raw
    });
  } catch (err) {
    console.error("[analyze-topology] 失败：", err.message);
    if (err.code === "NO_KEY") {
      return res.status(503).json({
        ok: false,
        error: "服务端还没有配置千问 API Key。请在 .env（或 Render 环境变量）里填写 QWEN_API_KEY 后重启服务。"
      });
    }
    if (err.code === "ECONNABORTED") {
      return res.status(504).json({
        ok: false,
        error: "模型分析超时（超过 " + Math.round(AI_TIMEOUT / 1000) + " 秒）。可先不传电路图、只提交拓扑与数据流，会更快。"
      });
    }
    return res.status(502).json({
      ok: false,
      error: "拓扑分析请求失败：" + (err.message || "网络异常") + "。请稍后重试。"
    });
  }
});

/* ------------------------------------------------------------------ */
/* 10. AI 维修助手（文本问诊，多轮）                                   */
/* ------------------------------------------------------------------ */
const CHAT_SYSTEM_PROMPT = [
  "你是一名有 15 年经验的新能源汽车（纯电/插混）维修技师，擅长高压系统、动力电池/BMS、OBC 充电、"
  + "DC-DC、电机电控、VCU 与整车网络（CAN/LIN/以太网）、热管理、制动 IPB/ESC 和底盘电控的诊断。",
  "",
  "回答方式（像师傅带徒弟问诊）：",
  "1. 先复述你理解到的关键信息（车型、现象、故障码、数据流），信息不足时先列出需要补充的 2~3 项，再给出“在现有信息下”的初步判断。",
  "2. 给出排查顺序时，永远遵循：低压供电/搭铁 → 网络通信 → 传感器信号 → 执行器与机械部件。说明每一步的判断依据和正常值范围。",
  "3. 分步骤输出，用 1. 2. 3. 编号，步骤要能直接照着做；涉及测量时写清档位、测点、参考值。",
  "4. 不编造故障码含义。不确定的，说明“需以该车型维修手册/诊断仪定义为准”。",
  "5. 涉及高压部件时，必须提醒断电、等待放电（一般 5~10 分钟）、验电、绝缘防护。",
  "6. 回答控制在 600 字以内，重点突出，不说客套话。",
  "7. 用纯文本回答，不要使用 Markdown 标记（如 ** 加粗、# 标题、表格），可用“1. 2. 3.”编号与短横线分段。",
  "",
  "若技师要求“给维修方案”，按：可能原因排序 → 验证方法 → 维修方案 → 费用/工时参考 → 交车验证 来组织。"
].join("\n");

app.post("/api/chat", async function (req, res) {
  const body = req.body || {};
  const history = Array.isArray(body.messages) ? body.messages : [];
  const ctx = body.context || {};

  const cleaned = history
    .filter(function (item) {
      return item && (item.role === "user" || item.role === "assistant");
    })
    .map(function (item) {
      return {
        role: item.role,
        content: typeof item.content === "string" ? item.content : JSON.stringify(item.content || "")
      };
    })
    .slice(-12);

  if (!cleaned.length) {
    return res.status(400).json({ ok: false, error: "请输入你想咨询的故障现象或问题。" });
  }

  const ctxLines = [];
  if (ctx.brand || ctx.model) ctxLines.push("车型：" + (ctx.brand || "") + " " + (ctx.model || ""));
  if (ctx.year) ctxLines.push("年份：" + ctx.year);
  if (ctx.codes) ctxLines.push("故障码：" + ctx.codes);
  if (ctx.symptom) ctxLines.push("故障现象：" + ctx.symptom);
  if (ctx.data) ctxLines.push("数据流/实测值：" + ctx.data);

  const messages = [{ role: "system", content: CHAT_SYSTEM_PROMPT }];
  if (ctxLines.length) {
    messages.push({
      role: "system",
      content: "本次咨询的车辆背景（技师在前端表单填写）：\n" + ctxLines.join("\n")
    });
  }
  messages.push.apply(messages, cleaned);

  try {
    const upstream = await callQwen(TEXT_MODEL, messages);

    if (upstream.status !== 200) {
      console.error("[chat] 上游返回", upstream.status);
      return res.status(upstream.status).json({
        ok: false,
        error: upstreamMessage(upstream.status, upstream.data)
      });
    }

    const reply = pickContent(upstream.data);
    if (!reply) {
      return res.status(502).json({ ok: false, error: "模型没有返回内容，请再问一次。" });
    }
    return res.json({ ok: true, model: TEXT_MODEL, reply: reply });
  } catch (err) {
    console.error("[chat] 失败：", err.message);
    if (err.code === "NO_KEY") {
      return res.status(503).json({
        ok: false,
        error: "服务端还没有配置千问 API Key。请在 .env（或 Render 环境变量）里填写 QWEN_API_KEY 后重启服务。"
      });
    }
    if (err.code === "ECONNABORTED") {
      return res.status(504).json({
        ok: false,
        error: "AI 思考超时（超过 " + Math.round(AI_TIMEOUT / 1000) + " 秒）。可以把问题拆小一点再问。"
      });
    }
    return res.status(502).json({
      ok: false,
      error: "问诊请求失败：" + (err.message || "网络异常") + "。请稍后重试。"
    });
  }
});

/* ------------------------------------------------------------------ */
/* 11. 兜底错误处理                                                    */
/* ------------------------------------------------------------------ */
app.use("/api", function (req, res) {
  res.status(404).json({ ok: false, error: "接口不存在：" + req.method + " " + req.originalUrl });
});

app.use(function (err, req, res, next) {
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ ok: false, error: "请求内容过大，请把截图压缩到 500KB 以内再上传。" });
  }
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ ok: false, error: "请求数据格式不正确。" });
  }
  console.error("[error]", err && err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ ok: false, error: "服务器内部错误，请稍后重试。" });
});

/* ------------------------------------------------------------------ */
/* 12. 启动                                                            */
/* ------------------------------------------------------------------ */
app.listen(PORT, "0.0.0.0", function () {
  console.log("==============================================");
  console.log("新能源维修诊断服务已启动：http://localhost:" + PORT);
  console.log("健康检查：/api/health");
  console.log("文本模型：" + TEXT_MODEL + " | 视觉模型：" + VISION_MODEL);
  console.log("API Key：" + (KEY_READY ? "已配置" : "未配置（AI 接口会返回提示）"));
  console.log("案例库：" + cases.length + " 条");
  console.log("==============================================");
});
