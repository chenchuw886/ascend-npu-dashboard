#!/usr/bin/env node
// Lightweight local NPU monitor dashboard. Reuses one SSH tunnel per host,
// polls `npu-smi info` + Docker container PID mapping, and streams updates to
// the browser over SSE.

import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { connectTarget } from "./lib/connect.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX_HTML = join(HERE, "index.html");

// Optional .env.local for local settings such as a shared password.
function loadEnvLocal() {
  const p = join(HERE, ".env.local");
  if (!existsSync(p)) return;
  for (const raw of readFileSync(p, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!(k in process.env)) process.env[k] = v;
  }
}
loadEnvLocal();

function resolveServersJson() {
  const candidates = [
    process.env.SERVERS_JSON,
    join(HERE, "servers.json"),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  console.error(
    "[npu-dashboard] 找不到 servers.json。请先复制 servers.example.json 为 servers.json 并填写你自己的跳板机别名与服务器账号。",
  );
  process.exit(1);
}

const SERVERS_JSON = resolveServersJson();

const PORT = parseInt(process.env.PORT || "8787", 10);
const HOST = process.env.BIND_HOST || "127.0.0.1";
const MAX_CONCURRENT_CONNECTS = 5;
const EXEC_TIMEOUT_MS = 12000;

let pollIntervalMs = Math.max(1000, parseInt(process.env.POLL_MS || "3000", 10));
let paused = false;

function resolveAuth(acc) {
  if (acc.password) return { password: acc.password };
  if (process.env.REMOTE_SSH_PASSWORD) return { password: process.env.REMOTE_SSH_PASSWORD };
  const sshDir = join(homedir(), ".ssh");
  for (const name of ["id_ed25519", "id_rsa", "id_ecdsa"]) {
    const p = join(sshDir, name);
    if (existsSync(p)) return { privateKey: readFileSync(p) };
  }
  throw new Error("未配置密码或 SSH 密钥：请在 servers.json 或 .env.local 中填写密码");
}

// ---- Load and deduplicate servers.json by unique IP ----
function loadHostRoster() {
  const raw = JSON.parse(readFileSync(SERVERS_JSON, "utf8"));
  const jump = process.env.REMOTE_SSH_JUMP || raw.jump;
  if (!jump) {
    console.error("[npu-dashboard] servers.json 缺少 jump 字段（~/.ssh/config 中的跳板机 Host 别名）。");
    process.exit(1);
  }
  const ciHosts = new Set((raw.ciHosts || []).map(String));
  const preferredUser = process.env.PREFERRED_USER || raw.preferredUser || "";
  const diskPath = raw.diskPath ?? "/";
  const preferredContainer = raw.preferredContainer || "";
  const byIp = new Map();

  for (const [alias, def] of Object.entries(raw.servers || {})) {
    const ip = def.host;
    if (!byIp.has(ip)) byIp.set(ip, []);
    byIp.get(ip).push({ alias, ...def });
  }

  const hosts = [];
  for (const [ip, accounts] of byIp.entries()) {
    // Prefer preferredUser (if set) or bare numeric alias first; keep others as fallback.
    accounts.sort((a, b) => {
      if (preferredUser) {
        const aPref = a.user === preferredUser ? 0 : 1;
        const bPref = b.user === preferredUser ? 0 : 1;
        if (aPref !== bPref) return aPref - bPref;
      }
      const aNum = /^\d+$/.test(a.alias) ? 0 : 1;
      const bNum = /^\d+$/.test(b.alias) ? 0 : 1;
      return aNum - bNum;
    });
    const lastOctet = ip.split(".").pop();
    hosts.push({
      id: lastOctet,
      ip,
      jump,
      diskPath,
      isCi: ciHosts.has(lastOctet),
      preferredContainer,
      accounts,
      accountIdx: 0,
      smiContainer: null, // null = auto-detect; "" = host; "<name>" = docker exec
    });
  }

  hosts.sort((a, b) => Number(a.id) - Number(b.id));
  return hosts;
}

const roster = loadHostRoster();

// ---- Connection semaphore to avoid jump-host MaxStartups spikes ----
let activeConnects = 0;
const connectWaiters = [];
async function withConnectSlot(fn) {
  if (activeConnects >= MAX_CONCURRENT_CONNECTS) {
    await new Promise((resolve) => connectWaiters.push(resolve));
  }
  activeConnects++;
  try {
    return await fn();
  } finally {
    activeConnects--;
    const next = connectWaiters.shift();
    if (next) next();
  }
}

// ---- Remote probe shell command ----
function buildProbeScript(cachedContainer, preferredContainer, diskPath) {
  const smiSnippet =
    cachedContainer === ""
      ? `OUT=$(npu-smi info 2>&1); USED_CTR=""`
      : cachedContainer
        ? `OUT=$(docker exec ${shQuote(cachedContainer)} npu-smi info 2>&1); USED_CTR=${shQuote(cachedContainer)}`
        : `USED_CTR=""
OUT=$(npu-smi info 2>&1)
if ! printf '%s\\n' "$OUT" | grep -q 'HBM-Usage\\|Memory-Usage'; then
  CTRS=$(docker ps --format '{{.Names}}' 2>/dev/null)
  CANDS=$(printf '%s\\n%s\\n%s\\n' ${shQuote(preferredContainer)} "$(printf '%s\\n' "$CTRS" | grep -v '^npu_sched_' | head -n 6)" "$(printf '%s\\n' "$CTRS" | grep '^npu_sched_' | head -n 2)")
  for c in $CANDS; do
    [ -n "$c" ] || continue
    TRY=$(docker exec "$c" npu-smi info 2>&1)
    if printf '%s\\n' "$TRY" | grep -q 'HBM-Usage\\|Memory-Usage'; then
      OUT="$TRY"
      USED_CTR="$c"
      break
    fi
  done
fi`;

  return `${smiSnippet}
printf '__CTR__=%s\\n' "$USED_CTR"
printf '%s\\n' "$OUT"
printf '__PIDMAP__\\n'
PIDS=$(printf '%s\\n' "$OUT" | awk -F'|' '/Process id/{in_p=1; next} in_p && NF>=5 {gsub(/^[ \\t]+|[ \\t]+$/, "", $3); if ($3 ~ /^[0-9]+$/) print $3}' | sort -u)
if [ -n "$PIDS" ]; then
  DMAP=$(docker ps --no-trunc --format '{{.ID}} {{.Names}}' 2>/dev/null)
  PID_LIST=$(printf '%s\\n' "$PIDS" | paste -sd, -)
  declare -A OWNERS=() LABEL_OWNERS=()
  while read -r PROC_PID PROC_USER; do
    [ -n "$PROC_PID" ] && OWNERS["$PROC_PID"]="$PROC_USER"
  done < <(ps -o pid= -o euser:64= -p "$PID_LIST" 2>/dev/null)
  for p in $PIDS; do
    COMM=$(tr -d '\\n\\r' < "/proc/$p/comm" 2>/dev/null)
    CID=$(grep -oE '[0-9a-f]{64}' "/proc/$p/cgroup" 2>/dev/null | head -n 1)
    CNAME=""
    if [ -n "$CID" ]; then
      CNAME=$(printf '%s\\n' "$DMAP" | awk -v id="$CID" '$1==id {print $2; exit}')
    fi
    OWNER=""
    OWNER_SOURCE=""
    if [ -n "$CNAME" ]; then
      if [ -z "\${LABEL_OWNERS[$CID]+set}" ]; then
        LABEL_OWNERS["$CID"]=$(docker inspect --format '{{with index .Config.Labels "owner"}}{{.}}{{end}}' "$CID" 2>/dev/null | tr -d '\\n\\r\\t')
      fi
      OWNER="\${LABEL_OWNERS[$CID]}"
      if [ "$OWNER" = root ] || [ "$OWNER" = 0 ]; then
        OWNER=""
      fi
      [ -z "$OWNER" ] || OWNER_SOURCE="label"
    fi
    if [ -z "$OWNER" ]; then
      LOGIN_UID=""
      read -r LOGIN_UID 2>/dev/null < "/proc/$p/loginuid" || :
      if [[ "$LOGIN_UID" =~ ^[0-9]+$ && "$LOGIN_UID" != 0 && "$LOGIN_UID" != 4294967295 ]]; then
        OWNER=$(getent passwd "$LOGIN_UID" 2>/dev/null | cut -d: -f1)
        [ -z "$OWNER" ] || OWNER_SOURCE="login"
      fi
    fi
    if [ -z "$OWNER" ]; then
      PROC_OWNER="\${OWNERS[$p]:-}"
      if [ -n "$PROC_OWNER" ] && [ "$PROC_OWNER" != root ] && [ "$PROC_OWNER" != 0 ]; then
        OWNER="$PROC_OWNER"
        OWNER_SOURCE="process"
      fi
    fi
    printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$p" "$COMM" "$CNAME" "$OWNER" "$OWNER_SOURCE"
  done
fi
printf '__HOST_STATS__\\n'
awk '$1 == "cpu" || $1 == "MemTotal:" || $1 == "MemAvailable:"' /proc/stat /proc/meminfo 2>/dev/null || :
LC_ALL=C df -Pk -- ${shQuote(diskPath)} 2>/dev/null | awk 'NR == 2 && $2 ~ /^[0-9]+$/ && $4 ~ /^-?[0-9]+$/ { print "DiskSpace:", $2, $4 }'
`;
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function parseHostSample(raw) {
  // Guest time is already included in user and nice.
  const times = raw.match(/^cpu[ \t]+(.+)$/m)?.[1].trim().split(/\s+/).slice(0, 8).map(Number);
  const cpu = times?.length >= 4 && times.every((time) => Number.isSafeInteger(time) && time >= 0)
    ? { total: times.reduce((sum, time) => sum + time, 0), idle: times[3] + (times[4] ?? 0) }
    : null;
  const totalKiB = Number(raw.match(/^MemTotal:[ \t]+(\d+)[ \t]+kB/m)?.[1]);
  const availableKiB = Number(raw.match(/^MemAvailable:[ \t]+(\d+)[ \t]+kB/m)?.[1]);
  const memory = totalKiB > 0 && availableKiB >= 0 && availableKiB <= totalKiB
    ? { totalKiB, usedKiB: totalKiB - availableKiB, pct: Math.round(100 * (1 - availableKiB / totalKiB)) }
    : null;
  const diskLine = raw.match(/^DiskSpace:[ \t]+(\d+)[ \t]+(-?\d+)[ \t]*\r?$/m);
  const diskTotalKiB = Number(diskLine?.[1]);
  const diskFreeKiB = Number(diskLine?.[2]);
  const disk = Number.isSafeInteger(diskTotalKiB) && diskTotalKiB > 0 &&
    Number.isSafeInteger(diskFreeKiB) && diskFreeKiB <= diskTotalKiB
    ? { totalKiB: diskTotalKiB, freeKiB: Math.max(0, diskFreeKiB) }
    : null;
  return { cpu, memory, disk };
}

function cpuUsagePct(previous, current) {
  if (!previous || !current) return null;
  const total = current.total - previous.total;
  const idle = current.idle - previous.idle;
  if (total <= 0 || idle < 0 || idle > total) return null;
  return Math.round(100 * (total - idle) / total);
}

// ---- Parse npu-smi info + PID->container map ----
function parseProbeOutput(rawStdout) {
  let text = rawStdout;
  let usedContainer = "";
  const statsMatch = text.match(/^__HOST_STATS__\r?\n([\s\S]*)$/m);
  const hostSample = parseHostSample(statsMatch?.[1] ?? "");
  if (statsMatch) text = text.slice(0, statsMatch.index);

  const ctrMatch = text.match(/^__CTR__=(.*)\r?\n/);
  if (ctrMatch) {
    usedContainer = ctrMatch[1].trim();
    text = text.slice(ctrMatch[0].length);
  }

  const markerIdx = text.lastIndexOf("__PIDMAP__");
  const smiRaw = (markerIdx >= 0 ? text.slice(0, markerIdx) : text).trim();
  const pidMapRaw = markerIdx >= 0 ? text.slice(markerIdx + "__PIDMAP__".length).trim() : "";

  const pidInfo = new Map();
  if (pidMapRaw) {
    for (const line of pidMapRaw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [pid, comm = "", container = "", owner = "", ownerSource = ""] = line.split("\t");
      if (pid) {
        pidInfo.set(pid.trim(), {
          comm: comm.trim(),
          container: container.trim(),
          owner: owner.trim(),
          ownerSource: ownerSource.trim(),
        });
      }
    }
  }

  if (!smiRaw.includes("HBM-Usage") && !smiRaw.includes("Memory-Usage")) {
    return {
      ok: false,
      usedContainer,
      hostSample,
      error: smiRaw.split(/\r?\n/).slice(0, 3).join(" | ") || "Empty npu-smi output",
      raw: smiRaw,
    };
  }

  const lines = smiRaw.split(/\r?\n/);
  const dies = [];
  const procs = [];

  let section = "header";
  let pendingTop = null;

  for (const line of lines) {
    if (line.includes("Process id") && line.includes("Process name")) {
      section = "procs";
      pendingTop = null;
      continue;
    }
    if (line.includes("NPU") && line.includes("Health")) {
      section = "dies";
      pendingTop = null;
      continue;
    }
    if (!line.startsWith("|")) continue;
    if (line.includes("Chip") && line.includes("Phy-ID")) continue;
    if (line.includes("No running processes")) continue;

    const cols = line
      .split("|")
      .slice(1, -1)
      .map((s) => s.trim());

    if (section === "dies" && cols.length >= 3) {
      // Distinguish top row (NPU + Name | Health | Power Temp Hugepages)
      // vs bottom row (Chip + Phy-ID | Bus-Id | AICore Mem HBM)
      if (!pendingTop) {
        const left = cols[0].split(/\s+/);
        const npuId = left[0];
        const name = left.slice(1).join(" ");
        const health = cols[1];
        const right = cols[2].split(/\s+/);
        const power = right[0] || "-";
        const temp = right[1] || "-";
        if (/^\d+$/.test(npuId)) {
          pendingTop = { npuId, name, health, power, temp };
        }
      } else {
        const left = cols[0].split(/\s+/);
        const chipId = left[0] || "0";
        const phyId = left[1] ?? left[0] ?? "0";
        const busId = cols[1];
        // Parse: "<aicore> <memUsed> / <memTotal> <hbmUsed> / <hbmTotal>"
        // Handles "64945/ 65536" or "3267 / 65536"
        const slashNums = [...cols[2].matchAll(/(\d+)\s*\/\s*(\d+)/g)].map((m) => [
          Number(m[1]),
          Number(m[2]),
        ]);
        // A leading memory ratio can appear when AI Core utilization is unavailable.
        const aiCoreMatch = cols[2].match(/^(\d{1,3})%?(?=\s|$)(?!\s*\/)/);
        const aiCore = aiCoreMatch && Number(aiCoreMatch[1]) <= 100 ? Number(aiCoreMatch[1]) : null;

        let memUsed = 0;
        let memTotal = 0;
        if (slashNums.length >= 2 && slashNums[1][1] > 0) {
          [memUsed, memTotal] = slashNums[1];
        } else if (slashNums.length >= 1 && slashNums[0][1] > 0) {
          [memUsed, memTotal] = slashNums[0];
        }
        const memPct = memTotal > 0 ? Math.round((memUsed / memTotal) * 100) : 0;

        dies.push({
          key: `${pendingTop.npuId}:${chipId}`,
          npuId: pendingTop.npuId,
          chipId,
          phyId,
          name: pendingTop.name,
          health: pendingTop.health,
          power: pendingTop.power,
          temp: pendingTop.temp,
          busId,
          aiCore,
          memUsed,
          memTotal,
          memPct,
          procs: [],
        });
        pendingTop = null;
      }
    } else if (section === "procs" && cols.length >= 4) {
      const left = cols[0].split(/\s+/);
      const npuId = left[0];
      const chipId = left.length >= 2 ? left[1] : "0";
      const pid = cols[1];
      if (!/^\d+$/.test(pid)) continue;
      const smiProcName = cols[2];
      const procMem = Number(cols[3]) || 0;
      const extra = pidInfo.get(pid) ?? {};
      const owner = extra.owner && extra.owner !== "root" && extra.owner !== "0" ? extra.owner : "";
      const proc = {
        npuId,
        chipId,
        key: `${npuId}:${chipId}`,
        pid,
        name: smiProcName || extra.comm || "(unknown)",
        memMB: procMem,
        container: extra.container || "(host)",
        owner: owner || extra.container || "",
        ownerSource: owner ? extra.ownerSource || "process" : extra.container ? "container" : "",
      };
      procs.push(proc);
    }
  }

  const dieByKey = new Map(dies.map((d) => [d.key, d]));
  for (const p of procs) {
    const die = dieByKey.get(p.key);
    if (die) die.procs.push(p);
  }

  // Classify each die & summarize containers
  let busyDies = 0;
  let schedOnlyDies = 0;
  const containerSummary = new Map();

  for (const d of dies) {
    const hasProcs = d.procs.length > 0;
    const isBusy = hasProcs || d.memPct >= 15 || d.aiCore >= 10;
    const allSched =
      hasProcs && d.procs.every((p) => p.container.startsWith("npu_sched_"));

    if (!isBusy) {
      d.state = "free";
    } else {
      busyDies++;
      if (allSched) {
        d.state = "sched";
        schedOnlyDies++;
      } else {
        d.state = "busy";
      }
    }

    const seenContainersOnDie = new Set();
    for (const p of d.procs) {
      if (!containerSummary.has(p.container)) {
        containerSummary.set(p.container, {
          container: p.container,
          dies: 0,
          procNames: new Set(),
          owners: new Set(),
          totalMemMB: 0,
          isSched: p.container.startsWith("npu_sched_"),
        });
      }
      const entry = containerSummary.get(p.container);
      if (!seenContainersOnDie.has(p.container)) {
        entry.dies++;
        seenContainersOnDie.add(p.container);
      }
      entry.procNames.add(p.name);
      if (p.owner) entry.owners.add(p.owner);
      entry.totalMemMB += p.memMB;
    }
  }

  const totalDies = dies.length;
  const freeDies = totalDies - busyDies;
  let status = "idle";
  if (busyDies === 0) {
    status = "idle";
  } else if (busyDies === schedOnlyDies) {
    status = "sched_only";
  } else if (freeDies > 0) {
    status = "partial";
  } else {
    status = "busy";
  }

  const containers = [...containerSummary.values()]
    .map((c) => ({
      container: c.container,
      dies: c.dies,
      procNames: [...c.procNames],
      owners: [...c.owners].sort(),
      totalMemMB: c.totalMemMB,
      isSched: c.isSched,
    }))
    .sort((a, b) => b.dies - a.dies || a.container.localeCompare(b.container));

  return {
    ok: true,
    usedContainer,
    hostSample,
    status,
    totalDies,
    freeDies,
    busyDies,
    schedOnlyDies,
    dies,
    containers,
    raw: smiRaw,
  };
}

// ---- Per-host worker state & SSE broadcast ----
const hostStates = new Map();
const sseClients = new Set();
const workers = new Map();

function broadcast(event, payload) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

function getSystemStats() {
  return new Promise((resolve) => {
    const nodeRssMB = Math.round(process.memoryUsage().rss / (1024 * 1024));
    // Sum RSS of child ssh/wsCli processes spawned by this Node process
    execFile(
      "ps",
      ["-o", "pid=,ppid=,rss=,comm="],
      { timeout: 2000 },
      (err, stdout) => {
        if (err) return resolve({ nodeRssMB, childrenRssMB: 0, totalRssMB: nodeRssMB, childCount: 0 });
        const rows = stdout
          .trim()
          .split(/\r?\n/)
          .map((l) => l.trim().split(/\s+/))
          .filter((a) => a.length >= 4)
          .map(([pid, ppid, rss, comm]) => ({
            pid: Number(pid),
            ppid: Number(ppid),
            rssKB: Number(rss) || 0,
            comm,
          }));
        const tree = new Set([process.pid]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const r of rows) {
            if (tree.has(r.ppid) && !tree.has(r.pid)) {
              tree.add(r.pid);
              changed = true;
            }
          }
        }
        let childKB = 0;
        let childCount = 0;
        for (const r of rows) {
          if (r.pid !== process.pid && tree.has(r.pid)) {
            childKB += r.rssKB;
            childCount++;
          }
        }
        const childrenRssMB = Math.round(childKB / 1024);
        resolve({
          nodeRssMB,
          childrenRssMB,
          totalRssMB: nodeRssMB + childrenRssMB,
          childCount,
        });
      },
    );
  });
}

function execSsh(conn, script, timeoutMs) {
  return new Promise((resolve, reject) => {
    conn.exec("bash -s", { pty: false }, (err, stream) => {
      if (err) return reject(err);
      let out = "";
      let errOut = "";
      const timer = setTimeout(() => {
        try {
          stream.close();
        } catch {
          /* ignore */
        }
        reject(new Error(`timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      stream.on("data", (d) => (out += d.toString()));
      stream.stderr.on("data", (d) => (errOut += d.toString()));
      stream.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 0, stdout: out, stderr: errOut });
      });
      stream.end(script);
    });
  });
}

class HostWorker {
  constructor(cfg) {
    this.cfg = cfg;
    this.conn = null;
    this.timer = null;
    this.running = false;
    this.backoffMs = 2000;
    this.cpuSample = null;
    this.state = {
      id: cfg.id,
      ip: cfg.ip,
      isCi: cfg.isCi,
      account: cfg.accounts[0].alias,
      user: cfg.accounts[0].user,
      status: "connecting",
      totalDies: 0,
      freeDies: 0,
      busyDies: 0,
      schedOnlyDies: 0,
      dies: [],
      containers: [],
      resources: null,
      raw: "",
      error: "",
      latencyMs: 0,
      updatedAt: null,
      smiSource: "",
    };
    hostStates.set(cfg.id, this.state);
  }

  async ensureConnected() {
    if (this.conn) return this.conn;
    const acc = this.cfg.accounts[this.cfg.accountIdx];
    this.state.account = acc.alias;
    this.state.user = acc.user;

    const conn = await withConnectSlot(() =>
      connectTarget(
        resolveAuth(acc),
        {
          jumpHost: this.cfg.jump,
          targetHost: acc.host,
          targetUser: acc.user,
          targetPort: acc.port || 22,
        },
      ),
    );
    conn.on("close", () => {
      if (this.conn === conn) this.conn = null;
    });
    conn.on("error", () => {
      if (this.conn === conn) this.conn = null;
    });
    this.conn = conn;
    this.backoffMs = 2000;
    return conn;
  }

  async pollOnce() {
    if (this.running) return;
    this.running = true;
    const t0 = Date.now();
    let hostSample = null;
    try {
      const conn = await this.ensureConnected();
      const script = buildProbeScript(this.cfg.smiContainer, this.cfg.preferredContainer, this.cfg.diskPath);
      const { stdout } = await execSsh(conn, script, EXEC_TIMEOUT_MS);
      let parsed = parseProbeOutput(stdout);

      hostSample = parsed.hostSample;

      // If cached container stopped working, retry once with auto-detect
      if (!parsed.ok && this.cfg.smiContainer !== null) {
        this.cfg.smiContainer = null;
        const retry = await execSsh(conn, buildProbeScript(null, this.cfg.preferredContainer, this.cfg.diskPath), EXEC_TIMEOUT_MS);
        parsed = parseProbeOutput(retry.stdout);
      }

      const latencyMs = Date.now() - t0;
      if (parsed.ok) {
        this.cfg.smiContainer = parsed.usedContainer;
        Object.assign(this.state, {
          status: parsed.status,
          totalDies: parsed.totalDies,
          freeDies: parsed.freeDies,
          busyDies: parsed.busyDies,
          schedOnlyDies: parsed.schedOnlyDies,
          dies: parsed.dies,
          containers: parsed.containers,
          raw: parsed.raw,
          error: "",
          latencyMs,
          updatedAt: Date.now(),
          smiSource: parsed.usedContainer ? `docker:${parsed.usedContainer}` : "host",
        });
      } else {
        Object.assign(this.state, {
          status: "error",
          error: parsed.error,
          raw: parsed.raw,
          latencyMs,
          updatedAt: Date.now(),
        });
      }
    } catch (err) {
      if (this.conn) {
        try {
          this.conn.end();
        } catch {
          /* ignore */
        }
        this.conn = null;
      }
      // Rotate to fallback account on auth error if available
      if (
        this.cfg.accounts.length > 1 &&
        /authentication/i.test(err.message)
      ) {
        this.cfg.accountIdx = (this.cfg.accountIdx + 1) % this.cfg.accounts.length;
      }
      Object.assign(this.state, {
        status: "error",
        error: err.message.split("\n")[0],
        latencyMs: Date.now() - t0,
        updatedAt: Date.now(),
      });
      this.backoffMs = Math.min(this.backoffMs * 1.5, 15000);
    } finally {
      const cpuSample = hostSample?.cpu ?? null;
      this.state.resources = {
        cpuPct: cpuUsagePct(this.cpuSample, cpuSample),
        memory: hostSample?.memory ?? null,
        diskPath: this.cfg.diskPath,
        diskFreeKiB: hostSample?.disk?.freeKiB ?? null,
        diskTotalKiB: hostSample?.disk?.totalKiB ?? null,
      };
      this.cpuSample = cpuSample;
      this.running = false;
      broadcast("host", this.state);
      this.scheduleNext();
    }
  }

  scheduleNext() {
    if (this.timer) clearTimeout(this.timer);
    if (paused) return;
    const delay = this.state.status === "error" ? this.backoffMs : pollIntervalMs;
    this.timer = setTimeout(() => this.pollOnce(), delay);
  }

  triggerNow() {
    if (this.timer) clearTimeout(this.timer);
    this.pollOnce();
  }

  close() {
    if (this.timer) clearTimeout(this.timer);
    if (this.conn) {
      try {
        this.conn.end();
      } catch {
        /* ignore */
      }
      this.conn = null;
    }
  }
}

for (const cfg of roster) {
  workers.set(cfg.id, new HostWorker(cfg));
}

// Start polling immediately with light stagger
roster.forEach((cfg, idx) => {
  setTimeout(() => {
    if (!paused) workers.get(cfg.id).pollOnce();
  }, idx * 120);
});

// Broadcast local memory stats every 5s
const memTimer = setInterval(async () => {
  if (sseClients.size === 0) return;
  const stats = await getSystemStats();
  broadcast("meta", { pollIntervalMs, paused, mem: stats });
}, 5000);

// ---- HTTP server ----
function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(readFileSync(INDEX_HTML, "utf8"));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    const mem = await getSystemStats();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        pollIntervalMs,
        paused,
        mem,
        hosts: roster.map((c) => hostStates.get(c.id)),
      }),
    );
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/stream") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    sseClients.add(res);
    const mem = await getSystemStats();
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        pollIntervalMs,
        paused,
        mem,
        hosts: roster.map((c) => hostStates.get(c.id)),
      })}\n\n`,
    );
    req.on("close", () => sseClients.delete(res));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/config") {
    const body = await readBody(req);
    if (typeof body.pollIntervalMs === "number" && body.pollIntervalMs >= 1000 && body.pollIntervalMs <= 60000) {
      pollIntervalMs = Math.round(body.pollIntervalMs);
    }
    if (typeof body.paused === "boolean") {
      const wasPaused = paused;
      paused = body.paused;
      if (wasPaused && !paused) {
        for (const w of workers.values()) w.triggerNow();
      } else if (paused) {
        for (const w of workers.values()) {
          if (w.timer) clearTimeout(w.timer);
        }
      }
    }
    const mem = await getSystemStats();
    broadcast("meta", { pollIntervalMs, paused, mem });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, pollIntervalMs, paused }));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/refresh") {
    const body = await readBody(req);
    if (body.id && workers.has(String(body.id))) {
      workers.get(String(body.id)).triggerNow();
    } else {
      for (const w of workers.values()) w.triggerNow();
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, HOST, () => {
  console.log(`[npu-dashboard] Config: ${SERVERS_JSON}`);
  console.log(`[npu-dashboard] Listening on http://${HOST}:${PORT}`);
  console.log(`[npu-dashboard] Monitoring ${roster.length} hosts (poll=${pollIntervalMs}ms): ${roster.map((h) => h.id).join(", ")}`);
});

function shutdown() {
  clearInterval(memTimer);
  for (const w of workers.values()) w.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
