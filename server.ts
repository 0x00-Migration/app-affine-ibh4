/**
 * AFFiNE 本地化迁移 —— Dopame/acde 应用后端
 *
 * 职责：
 *  1. 首次启动把随包的 linux/amd64 运行时解包到应用数据目录；
 *  2. 启动并接管 PostgreSQL（含 pgvector）与 Redis；
 *  3. 执行 AFFiNE 的 Prisma 与数据迁移（只跑一次）；
 *  4. 启动 AFFiNE Node 服务，同源反向代理页面、GraphQL、静态资源与 socket.io；
 *  5. 提供启动状态、首次管理员创建与 acde:actions。
 */

import { spawn, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { generateKeyPairSync } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const VERSION = "0.27.4"
const DATA = process.env.AFFINE_DATA_DIR || process.env.ACDE_APP_DATA || join(homedir(), ".local", "share", "acde", "apps", "affine")
const RT = process.env.AFFINE_RUNTIME_DIR || join(DATA, "runtime", "rootfs")
const SKIP_SERVICES = process.env.AFFINE_SKIP_SERVICES === "1"
const PORTS = {
  pg: Number(process.env.AFFINE_PG_PORT || 55432),
  redis: Number(process.env.AFFINE_REDIS_PORT || 56379),
  web: Number(process.env.AFFINE_WEB_PORT || 3010),
}
const DIRS = {
  pg: join(DATA, "pg"),
  redis: join(DATA, "redis"),
  home: join(DATA, "home"),
  storage: join(DATA, "storage"),
  logs: join(DATA, "logs"),
  run: join(DATA, "run"),
}
const ADMIN_CONFIG_DIR = join(DIRS.home, ".affine", "config")

type Phase = "runtime" | "services" | "migrate" | "web" | "ready" | "error"

const state = {
  phase: "runtime" as Phase,
  message: "准备启动",
  error: "",
  startedAt: Date.now(),
  needsSetup: false,
  needsSetupCheckedAt: 0,
  readyAt: 0,
  workspaceId: "",
}

const logs: string[] = []
const children = new Map<string, { child: ChildProcess; owned: boolean }>()
let starting: Promise<void> | null = null
let sessionCookie = ""

function log(line: string) {
  const text = `[${new Date().toISOString()}] ${line}`
  logs.push(text)
  if (logs.length > 100) logs.shift()
  try {
    if (existsSync(DIRS.logs)) appendFileSync(join(DIRS.logs, "app.log"), text + "\n")
  } catch {
    // ignore
  }
}

function setPhase(phase: Phase, message: string) {
  state.phase = phase
  state.message = message
  log(message)
}

function fail(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  state.phase = "error"
  state.error = message
  state.message = "启动失败"
  log("启动失败：" + message)
  throw error instanceof Error ? error : new Error(message)
}

function exists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

function findRuntimeArchive(): string | null {
  const candidates = [
    join(HERE, "web", "runtime", "rootfs.tar.gz"),
    join(HERE, "public", "runtime", "rootfs.tar.gz"),
    join(HERE, "..", "web", "runtime", "rootfs.tar.gz"),
    join(HERE, "..", "..", "web", "runtime", "rootfs.tar.gz"),
    join(process.cwd(), "public", "runtime", "rootfs.tar.gz"),
    join(process.cwd(), "web", "runtime", "rootfs.tar.gz"),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

async function runOnce(name: string, cmd: string, args: string[], options: { timeoutMs?: number; env?: Record<string, string>; cwd?: string } = {}): Promise<string> {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.env || (process.env as Record<string, string>),
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout?.on("data", (chunk) => (output += String(chunk)))
    child.stderr?.on("data", (chunk) => (output += String(chunk)))
    const timer = options.timeoutMs
      ? setTimeout(() => {
          try {
            child.kill("SIGKILL")
          } catch {
            // ignore
          }
          reject(new Error(`${name} 超时`))
        }, options.timeoutMs)
      : null
    child.on("error", (error) => {
      if (timer) clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code) => {
      if (timer) clearTimeout(timer)
      if (code === 0) resolvePromise(output)
      else reject(new Error(`${name} 失败（code=${code}）\n${output.slice(-2000)}`))
    })
  })
}

function spawnService(name: string, cmd: string, args: string[], options: { env?: Record<string, string>; cwd?: string } = {}) {
  const out = existsSync(DIRS.logs) ? join(DIRS.logs, `${name}.log`) : undefined
  const child = spawn(cmd, args, {
    cwd: options.cwd,
    env: options.env || (process.env as Record<string, string>),
    stdio: ["ignore", "pipe", "pipe"],
  })
  children.set(name, { child, owned: true })
  const onData = (chunk: Buffer) => {
    const text = String(chunk).trim()
    if (text) log(`[${name}] ${text.slice(0, 500)}`)
    if (out) {
      try {
        appendFileSync(out, chunk)
      } catch {
        // ignore
      }
    }
  }
  child.stdout?.on("data", onData)
  child.stderr?.on("data", onData)
  child.on("exit", (code) => {
    if (state.phase !== "ready") log(`[${name}] 已退出（code=${code}）`)
    children.delete(name)
  })
}

async function portOpen(port: number, host = "127.0.0.1"): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname: host, port, socket: { data() {}, open() {}, close() {}, error() {} } })
    socket.end()
    return true
  } catch {
    return false
  }
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs: number, label: string) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      if (await check()) return
    } catch {
      // ignore
    }
    await delay(500)
  }
  throw new Error(`${label} 超时（${Math.round(timeoutMs / 1000)} 秒）`)
}

function makeTraversable(path: string) {
  let current = resolve(path)
  while (current !== "/") {
    try {
      chmodSync(current, statSync(current).mode | 0o001)
    } catch {
      // ignore
    }
    current = dirname(current)
  }
}

function pgEnv(): Record<string, string> {
  return { ...(process.env as Record<string, string>), LD_LIBRARY_PATH: join(RT, "postgres", "lib") }
}

function nodePath(): string {
  return join(RT, "usr", "local", "bin", "node")
}

async function ensureRuntime() {
  if (SKIP_SERVICES) {
    setPhase("web", "复用已运行的 AFFiNE 服务")
    return
  }
  if (existsSync(join(RT, "app", "dist", "main.js"))) {
    log("运行时已解包")
    return
  }
  const archive = findRuntimeArchive()
  if (!archive) fail(new Error("找不到 rootfs.tar.gz，请先运行 python3 scripts/fetch-runtime.py"))
  setPhase("runtime", "解包运行时（首次约 20–60 秒）")
  mkdirSync(dirname(RT), { recursive: true })
  const tmp = join(dirname(RT), "rootfs.tmp")
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  await runOnce("tar", "tar", ["-xzf", archive, "-C", tmp], { timeoutMs: 300000 })
  rmSync(RT, { recursive: true, force: true })
  renameSync(tmp, RT)
  log("运行时解包完成")
}

async function ensureDirs() {
  for (const dir of [DIRS.pg, DIRS.redis, DIRS.home, DIRS.storage, DIRS.logs, DIRS.run, ADMIN_CONFIG_DIR]) {
    mkdirSync(dir, { recursive: true })
  }
  try {
    chmodSync(DIRS.run, 0o777)
    chmodSync(DIRS.home, 0o777)
    chmodSync(DIRS.storage, 0o777)
  } catch {
    // ignore
  }
  const configPath = join(ADMIN_CONFIG_DIR, "config.json")
  if (!existsSync(configPath)) {
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          storage: {
            provider: "fs",
            bucket: "copilot",
            config: { path: DIRS.storage },
          },
        },
        null,
        2,
      ) + "\n",
    )
  }
  const keyPath = join(ADMIN_CONFIG_DIR, "private.key")
  if (!existsSync(keyPath)) {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    writeFileSync(keyPath, privateKey.export({ type: "sec1", format: "pem" }) as string)
    chmodSync(keyPath, 0o600)
  }
}

function appEnv(): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    HOME: DIRS.home,
    NODE_ENV: "production",
    DEPLOYMENT_TYPE: "selfhosted",
    DATABASE_URL: `postgresql://affine@127.0.0.1:${PORTS.pg}/affine`,
    REDIS_SERVER_HOST: "127.0.0.1",
    REDIS_SERVER_PORT: String(PORTS.redis),
    AFFINE_INDEXER_ENABLED: "false",
    AFFINE_SERVER_PORT: String(PORTS.web),
    AFFINE_SERVER_HOST: "localhost",
    AFFINE_SERVER_EXTERNAL_URL: "http://acde.local",
    AFFINE_PRIVATE_KEY: (() => {
      try {
        return readFileSync(join(ADMIN_CONFIG_DIR, "private.key"), "utf8")
      } catch {
        return ""
      }
    })(),
    PATH: `${join(RT, "usr", "local", "bin")}:${join(RT, "usr", "bin")}:${join(RT, "bin")}:${process.env.PATH || "/usr/bin:/bin"}`,
  }
}

async function ensurePostgres() {
  const bin = join(RT, "postgres", "bin")
  const env = pgEnv()
  mkdirSync(DIRS.pg, { recursive: true })
  if (process.getuid?.() === 0) {
    makeTraversable(DATA)
    await runOnce("chown", "chown", ["-R", "65534:65534", DIRS.pg], { timeoutMs: 60000 })
    chmodSync(DIRS.pg, 0o700)
  }
  if (!existsSync(join(DIRS.pg, "PG_VERSION"))) {
    setPhase("services", "初始化 PostgreSQL 数据目录")
    rmSync(DIRS.pg, { recursive: true, force: true })
    mkdirSync(DIRS.pg, { recursive: true })
    if (process.getuid?.() === 0) {
      await runOnce("chown", "chown", ["-R", "65534:65534", DIRS.pg], { timeoutMs: 60000 })
      chmodSync(DIRS.pg, 0o700)
    }
    const prefix = process.getuid?.() === 0 ? ["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups"] : []
    await runOnce("initdb", prefix[0] || join(bin, "initdb"), prefix.length
      ? [...prefix.slice(1), join(bin, "initdb"), "-D", DIRS.pg, "-U", "affine", "--auth=trust", "--no-locale", "-E", "UTF8"]
      : ["-D", DIRS.pg, "-U", "affine", "--auth=trust", "--no-locale", "-E", "UTF8"], { timeoutMs: 300000, env })
  }
  if (!(await portOpen(PORTS.pg))) {
    const lock = join(DIRS.pg, "postmaster.pid")
    if (existsSync(lock)) {
      let alive = false
      try {
        const pid = Number(readFileSync(lock, "utf8").split("\n")[0]?.trim())
        if (pid > 0) {
          try {
            process.kill(pid, 0)
            alive = true
          } catch (error: any) {
            alive = error?.code === "EPERM"
          }
        }
      } catch {
        // ignore
      }
      if (!alive) {
        log("清理上次异常退出留下的 postmaster.pid")
        rmSync(lock, { force: true })
      }
    }
    setPhase("services", "启动 PostgreSQL")
    const args = ["-D", DIRS.pg, "-p", String(PORTS.pg), "-k", DIRS.run, "-c", "listen_addresses=127.0.0.1", "-c", "shared_buffers=128MB"]
    const prefix = process.getuid?.() === 0 ? ["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups"] : []
    if (prefix.length) spawnService("postgres", prefix[0], [...prefix.slice(1), join(bin, "postgres"), ...args], { env })
    else spawnService("postgres", join(bin, "postgres"), args, { env })
  }
  await waitFor(async () => {
    try {
      await runOnce("psql", join(bin, "psql"), ["-h", "127.0.0.1", "-p", String(PORTS.pg), "-U", "affine", "-d", "postgres", "-tAc", "select 1"], { timeoutMs: 10000, env })
      return true
    } catch {
      return false
    }
  }, 60000, "PostgreSQL 就绪")
  const db = await runOnce("psql", join(bin, "psql"), ["-h", "127.0.0.1", "-p", String(PORTS.pg), "-U", "affine", "-d", "postgres", "-tAc", "select 1 from pg_database where datname='affine'"], { timeoutMs: 20000, env })
  if (!db.trim()) {
    await runOnce("createdb", join(bin, "createdb"), ["-h", "127.0.0.1", "-p", String(PORTS.pg), "-U", "affine", "affine"], { timeoutMs: 60000, env })
  }
}

async function ensureRedis() {
  if (await portOpen(PORTS.redis)) {
    log("Redis 已在运行，复用")
    return
  }
  setPhase("services", "启动 Redis")
  spawnService("redis", join(RT, "redis", "bin", "redis-server"), [
    "--port", String(PORTS.redis),
    "--dir", DIRS.redis,
    "--save", "",
    "--appendonly", "no",
    "--bind", "127.0.0.1",
  ])
  await waitFor(() => portOpen(PORTS.redis), 20000, "Redis 就绪")
}

async function ensureMigrations() {
  const marker = join(DIRS.run, `migrated-${VERSION}`)
  if (existsSync(marker)) {
    log("数据库迁移已完成")
    return
  }
  setPhase("migrate", "执行数据库迁移（首次约 20–60 秒）")
  const env = appEnv()
  await runOnce("prisma-migrate", nodePath(), ["node_modules/prisma/build/index.js", "migrate", "deploy", "--schema=./schema.prisma"], {
    cwd: join(RT, "app"),
    env,
    timeoutMs: 600000,
  })
  await runOnce("data-migrate", nodePath(), ["dist/main.js", "run"], {
    cwd: join(RT, "app"),
    env: { ...env, SERVER_FLAVOR: "script" },
    timeoutMs: 600000,
  })
  writeFileSync(marker, new Date().toISOString() + "\n")
  log("数据库迁移完成")
}

async function webReady(): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${PORTS.web}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ __typename }" }),
      signal: AbortSignal.timeout(4000),
    })
    if (!response.ok) return false
    const data = await response.json().catch(() => null)
    return Boolean(data && !data.errors)
  } catch {
    return false
  }
}

async function ensureWeb() {
  if (await webReady()) {
    log("AFFiNE 服务已在运行，复用")
    return
  }
  setPhase("web", "启动 AFFiNE 服务")
  spawnService("web", nodePath(), ["dist/main.js"], { cwd: join(RT, "app"), env: appEnv() })
  await waitFor(webReady, 120000, "AFFiNE 服务就绪")
}

async function detectNeedsSetup(force = false): Promise<boolean> {
  if (!force && Date.now() - state.needsSetupCheckedAt < 2000) return state.needsSetup
  try {
    const response = await fetch(`http://127.0.0.1:${PORTS.web}/`, { headers: { accept: "text/html" }, signal: AbortSignal.timeout(5000) })
    const html = await response.text()
    // 首次启动时服务端把 / 也渲染成管理端引导页，publicPath 为 /admin/
    state.needsSetup = /name="env:publicPath"\s+content="\/admin\/"|content="\/admin\/"\s+name="env:publicPath"/.test(html)
    state.needsSetupCheckedAt = Date.now()
  } catch {
    // keep previous value
  }
  return state.needsSetup
}

async function startAll() {
  state.startedAt = Date.now()
  state.error = ""
  if (SKIP_SERVICES) {
    setPhase("web", "连接已运行的 AFFiNE 服务")
    await waitFor(webReady, 60000, "AFFiNE 服务就绪")
  } else {
    await ensureRuntime()
    await ensureDirs()
    setPhase("services", "启动数据服务")
    await ensurePostgres()
    await ensureRedis()
    await ensureMigrations()
    await ensureWeb()
  }
  await detectNeedsSetup(true)
  state.phase = "ready"
  state.message = "AFFiNE 已就绪"
  state.readyAt = Date.now()
  log("AFFiNE 已就绪")
}

function ensureStarted(): Promise<void> {
  if (state.phase === "ready") return Promise.resolve()
  if (starting) return starting
  starting = startAll().catch((error) => {
    starting = null
    fail(error)
  }) as Promise<void>
  return starting
}

async function ensureReady(timeoutMs = 600000) {
  if (state.phase === "ready") return
  await Promise.race([
    ensureStarted(),
    waitFor(() => state.phase === "ready", timeoutMs, "AFFiNE 就绪"),
  ])
  if (state.phase !== "ready") throw new Error(state.error || "AFFiNE 未就绪")
}

// ---------- 上游请求 ----------

function copyHeaders(upstream: Response): Headers {
  const out = new Headers(upstream.headers)
  const cookies = (upstream.headers as any).getSetCookie?.() as string[] | undefined
  if (cookies && cookies.length) {
    out.delete("set-cookie")
    for (const cookie of cookies) out.append("set-cookie", cookie)
  }
  return out
}

function rewriteLocation(headers: Headers, origin: string) {
  const location = headers.get("location")
  if (!location) return
  if (location.startsWith(`http://127.0.0.1:${PORTS.web}`)) {
    headers.set("location", location.slice(`http://127.0.0.1:${PORTS.web}`.length) || "/")
  } else if (location.startsWith(`http://localhost:${PORTS.web}`)) {
    headers.set("location", location.slice(`http://localhost:${PORTS.web}`.length) || "/")
  } else if (location.startsWith("/")) {
    return
  } else if (location.startsWith(origin)) {
    headers.set("location", location.slice(origin.length) || "/")
  }
}

let workerShimCache = ""
function readPublicFile(name: string): string {
  for (const candidate of [join(HERE, "..", "web", name), join(HERE, name), join(process.cwd(), "public", name)]) {
    try {
      return readFileSync(candidate, "utf8")
    } catch {
      // try next
    }
  }
  return ""
}

function workerShim(): string {
  if (workerShimCache) return workerShimCache
  workerShimCache = readPublicFile("worker-idb.js") + "\n" + readPublicFile("worker-rpc.js")
  return workerShimCache
}

async function proxyRequest(request: Request, pathOverride?: string): Promise<Response> {
  const url = new URL(request.url)
  const targetPath = pathOverride ?? url.pathname + url.search
  const headers = new Headers(request.headers)
  headers.delete("host")
  headers.set("x-forwarded-host", url.host)
  headers.set("x-forwarded-proto", url.protocol.replace(":", ""))
  if (headers.has("origin")) headers.set("origin", "http://acde.local")
  if (headers.has("referer")) headers.set("referer", "http://acde.local/")
  // worker 里的请求带不上 HttpOnly 会话 cookie；用后端保存的同一账号会话补上
  const cookieHeader = headers.get("cookie") || ""
  if (sessionCookie && !cookieHeader.includes("affine_session=")) {
    headers.set("cookie", cookieHeader ? cookieHeader + "; " + sessionCookie : sessionCookie)
  }
  const init: RequestInit & { duplex?: string } = {
    method: request.method,
    headers,
    redirect: "manual",
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body
    init.duplex = "half"
  }
  if (targetPath.startsWith("/graphql")) {
    log(`graphql ${request.method} version=${headers.get("x-affine-version") || "-"} op=${headers.get("x-operation-name") || "-"}`)
  }
  // Dopame 的 worker 全局没有 IndexedDB；AFFiNE 的 nbstore worker 需要它做本地缓存。
  // 在 worker 脚本前注入一个纯 JS 的 IndexedDB 实现（fake-indexeddb，MIT）。
  if (targetPath.includes("nbstore") && targetPath.includes(".worker.js")) {
    const upstream = await fetch(`http://127.0.0.1:${PORTS.web}${targetPath}`, init)
    let body = await upstream.text()
    // 强制 nbstore worker 使用 globalThis 消息通道，避开 Dopame 尚不支持的 MessagePort transfer。
    body = body.replace(/"onconnect"\s*in\s*globalThis/g, "false")
    const shim = workerShim()
    return new Response(shim ? shim + "\n" + body : body, {
      status: upstream.status,
      headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" },
    })
  }
  const upstream = await fetch(`http://127.0.0.1:${PORTS.web}${targetPath}`, init)
  const out = copyHeaders(upstream)
  rewriteLocation(out, url.origin)
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out })
}

async function fetchHtml(path: string, cookie: string): Promise<{ html: string; path: string; status: number }> {
  let current = path
  let cookieHeader = cookie
  for (let i = 0; i < 3; i++) {
    const headers: Record<string, string> = { accept: "text/html" }
    if (cookieHeader) headers.cookie = cookieHeader
    const response = await fetch(`http://127.0.0.1:${PORTS.web}${current}`, { headers, redirect: "manual", signal: AbortSignal.timeout(15000) })
    const location = response.headers.get("location")
    if (response.status >= 300 && response.status < 400 && location) {
      if (location.startsWith("http://127.0.0.1:" + PORTS.web)) current = location.slice(("http://127.0.0.1:" + PORTS.web).length) || "/"
      else if (location.startsWith("/")) current = location
      else break
      continue
    }
    return { html: await response.text(), path: current, status: response.status }
  }
  return { html: "", path: current, status: 502 }
}

// ---------- 账号与 actions ----------

function cookieFrom(headers: Headers): string {
  const cookies = (headers as any).getSetCookie?.() as string[] | undefined
  if (cookies && cookies.length) return cookies.map((c) => c.split(";")[0]).join("; ")
  const single = headers.get("set-cookie")
  return single ? single.split(";")[0] : ""
}

async function createAdmin(name: string, email: string, password: string) {
  const response = await fetch(`http://127.0.0.1:${PORTS.web}/api/setup/create-admin-user`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, email, password }),
  })
  const text = await response.text()
  if (!response.ok) {
    let message = text
    try {
      const data = JSON.parse(text)
      message = data.message || data.error || text
    } catch {
      // ignore
    }
    throw new Error(message || `HTTP ${response.status}`)
  }
  const user = JSON.parse(text)
  const sign = await fetch(`http://127.0.0.1:${PORTS.web}/api/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  })
  if (sign.ok) sessionCookie = cookieFrom(sign.headers)
  await ensureWorkspace()
  state.needsSetup = false
  state.needsSetupCheckedAt = Date.now()
  return { user, setCookies: (sign.headers as any).getSetCookie?.() as string[] | undefined }
}

async function signIn(email: string, password: string) {
  const response = await fetch(`http://127.0.0.1:${PORTS.web}/api/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(text || `HTTP ${response.status}`)
  const user = JSON.parse(text)
  sessionCookie = cookieFrom(response.headers)
  await ensureWorkspace()
  return { user, setCookies: (response.headers as any).getSetCookie?.() as string[] | undefined }
}

async function graphql(query: string, variables: Record<string, unknown> = {}) {
  const response = await fetch(`http://127.0.0.1:${PORTS.web}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(sessionCookie ? { cookie: sessionCookie } : {}) },
    body: JSON.stringify({ query, variables }),
  })
  const data = await response.json()
  if (data.errors) throw new Error(data.errors.map((e: any) => e.message).join("; "))
  return data.data
}

// 用随包的 yjs 生成一个合法的空工作区根文档更新，推给 AFFiNE 服务端。
// 没有根文档时，AFFiNE 0.27 的前端会一直停在 “Syncing...”。
async function seedRootDoc(workspaceId: string) {
  try {
    const script = `const Y=require("yjs");const d=new Y.Doc({guid:${JSON.stringify(workspaceId)}});d.getMap("meta").set("acde","1");process.stdout.write(Buffer.from(Y.encodeStateAsUpdate(d)).toString("base64"))`
    const proc = Bun.spawnSync([nodePath(), "-e", script], { cwd: join(RT, "app") })
    const update = proc.stdout.toString().trim()
    if (!update) throw new Error(proc.stderr.toString().slice(-300) || "生成初始文档失败")
    await pushDocUpdate(workspaceId, update)
    log("已初始化工作区根文档")
  } catch (error) {
    log("初始化工作区根文档失败：" + String(error))
  }
}

function pushDocUpdate(workspaceId: string, update: string): Promise<void> {
  return new Promise((resolve) => {
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      try {
        socket.close()
      } catch {
        // ignore
      }
      resolve()
    }
    const socket = new WebSocket(`ws://127.0.0.1:${PORTS.web}/socket.io/?EIO=4&transport=websocket`, {
      headers: { origin: "http://acde.local", ...(sessionCookie ? { cookie: sessionCookie } : {}) },
    } as any)
    const timer = setTimeout(finish, 8000)
    socket.addEventListener("close", () => {
      clearTimeout(timer)
      finish()
    })
    socket.addEventListener("error", () => {
      clearTimeout(timer)
      finish()
    })
    socket.addEventListener("message", (event: MessageEvent) => {
      const text = String(event.data)
      if (text.startsWith("0")) {
        socket.send("40")
        return
      }
      if (text.startsWith("40{")) {
        socket.send(
          "421" + JSON.stringify(["space:join", { spaceType: "workspace", spaceId: workspaceId, clientVersion: VERSION }]),
        )
        socket.send(
          "422" +
            JSON.stringify([
              "space:push-doc-update",
              { spaceType: "workspace", spaceId: workspaceId, docId: workspaceId, update },
            ]),
        )
        setTimeout(finish, 800)
      }
    })
  })
}

async function ensureWorkspace(): Promise<string> {
  if (state.workspaceId) return state.workspaceId
  try {
    const data = await graphql("{ workspaces { id initialized } }")
    const list = (data?.workspaces || []) as Array<{ id: string; initialized: boolean }>
    let id = list[0]?.id || ""
    if (!id) {
      const created = await graphql("mutation { createWorkspace { id } }")
      id = created?.createWorkspace?.id || ""
      if (id) await seedRootDoc(id)
    } else if (!list[0]?.initialized) {
      await seedRootDoc(id)
    }
    state.workspaceId = id
    return id
  } catch (error) {
    log("准备工作区失败：" + String(error))
    return ""
  }
}

async function runAction(name: string, args: any): Promise<any> {
  if (name === "get_status") {
    return {
      ready: state.phase === "ready",
      phase: state.phase,
      message: state.message,
      elapsedMs: Date.now() - state.startedAt,
      needsSetup: state.phase === "ready" ? await detectNeedsSetup() : true,
      version: VERSION,
      url: "http://acde.local",
    }
  }
  if (name === "get_app_info") {
    return {
      version: VERSION,
      url: "http://acde.local",
      webPort: PORTS.web,
      postgresPort: PORTS.pg,
      redisPort: PORTS.redis,
      dataDir: DATA,
    }
  }
  if (name === "create_admin") {
    const result = await createAdmin(String(args?.name || "Admin"), String(args?.email || "admin@affine.local"), String(args?.password || "Affine123!"))
    return result.user
  }
  if (name === "sign_in") {
    const result = await signIn(String(args?.email || ""), String(args?.password || ""))
    return result.user
  }
  if (name === "get_current_user") {
    try {
      const data = await graphql("{ currentUser { id email name } }")
      return { signedIn: Boolean(data?.currentUser), user: data?.currentUser || null }
    } catch (error) {
      return { signedIn: false, user: null, error: error instanceof Error ? error.message : String(error) }
    }
  }
  throw new Error(`未知动作：${name}`)
}

// ---------- HTTP 入口 ----------

function statusPayload() {
  return {
    ready: state.phase === "ready",
    phase: state.phase,
    message: state.message,
    error: state.error,
    elapsedMs: Date.now() - state.startedAt,
    startedAt: state.startedAt,
    needsSetup: state.phase === "ready" ? state.needsSetup : true,
    version: VERSION,
    workspaceId: state.workspaceId,
    logs: logs.slice(-30),
  }
}

async function handle(request: Request, server?: any): Promise<Response | undefined> {
  const url = new URL(request.url)
  const path = url.pathname

  if (path === "/__af/status") {
    if (state.phase === "ready") await detectNeedsSetup()
    return Response.json(statusPayload(), { headers: { "cache-control": "no-store" } })
  }
  if (path === "/__af/retry" && request.method === "POST") {
    starting = null
    state.error = ""
    void ensureStarted().catch(() => undefined)
    return Response.json({ ok: true })
  }
  if (path === "/__af/setup" && request.method === "POST") {
    try {
      const body = (await request.json()) as { name?: string; email?: string; password?: string }
      const result = await createAdmin(String(body?.name || ""), String(body?.email || ""), String(body?.password || ""))
      const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" })
      for (const cookie of result.setCookies || []) headers.append("set-cookie", cookie)
      return new Response(JSON.stringify({ ok: true, user: result.user }), { headers })
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 })
    }
  }
  if (path === "/__af/session" && request.method === "GET") {
    try {
      const browserCookie = request.headers.get("cookie") || ""
      const response = await fetch(`http://127.0.0.1:${PORTS.web}/api/auth/session`, {
        headers: { cookie: browserCookie },
        signal: AbortSignal.timeout(8000),
      })
      const text = await response.text()
      let payload: any = {}
      try {
        payload = JSON.parse(text) || {}
      } catch {
        payload = {}
      }
      if (browserCookie && payload?.user) {
        sessionCookie = browserCookie
        payload.workspaceId = await ensureWorkspace()
      }
      return new Response(JSON.stringify(payload), {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      })
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 502 })
    }
  }
  if (path === "/__af/login" && request.method === "POST") {
    try {
      const body = (await request.json()) as { email?: string; password?: string }
      const response = await fetch(`http://127.0.0.1:${PORTS.web}/api/auth/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: String(body?.email || ""), password: String(body?.password || "") }),
      })
      const text = await response.text()
      if (!response.ok) return new Response(text, { status: response.status, headers: { "content-type": "application/json" } })
      sessionCookie = cookieFrom(response.headers) || sessionCookie
      const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" })
      for (const cookie of (response.headers as any).getSetCookie?.() || []) headers.append("set-cookie", cookie)
      return new Response(text, { headers })
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 502 })
    }
  }
  if (path === "/__af/nbstore-worker.js") {
    const upstream = await fetch(`http://127.0.0.1:${PORTS.web}/js/nbstore-0.27.4.worker.js`, { signal: AbortSignal.timeout(20000) })
    let body = await upstream.text()
    body = body.replace(/"onconnect"\s*in\s*globalThis/g, "false")
    const shim = workerShim()
    return new Response(shim ? shim + "\n" + body : body, {
      status: upstream.status,
      headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" },
    })
  }
  if (path === "/__af/frame") {
    const html = readPublicFile("worker-frame.html")
    if (!html) return new Response("worker-frame.html not found", { status: 404 })
    return new Response(html, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    })
  }
  if (path === "/__af/app") {
    if (state.phase !== "ready") return new Response("服务尚未就绪", { status: 503 })
    const target = url.searchParams.get("path") || "/"
    const cookie = request.headers.get("cookie") || ""
    const result = await fetchHtml(target, cookie)
    if (result.status !== 200) return new Response(result.html || "加载失败", { status: result.status })
    return new Response(result.html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-affine-path": result.path,
      },
    })
  }
  if (path === "/__af/action" && request.method === "POST") {
    try {
      const body = (await request.json()) as { name?: string; args?: any }
      if (!body || typeof body.name !== "string") return Response.json({ error: { code: "bad_args", message: "name 必填" } }, { status: 400 })
      return Response.json(await runAction(body.name, body.args ?? {}))
    } catch (error) {
      return Response.json({ error: { code: "action_failed", message: error instanceof Error ? error.message : String(error) } }, { status: 400 })
    }
  }

  // WebSocket：AFFiNE 的文档同步走 socket.io（/graphql 的订阅也走 WS）
  const wantsUpgrade = (request.headers.get("upgrade") || "").toLowerCase() === "websocket"
  if (wantsUpgrade && (path.startsWith("/socket.io") || path === "/graphql") && server && typeof server.upgrade === "function") {
    if (server.upgrade(request, { data: { path: path + url.search, cookie: request.headers.get("cookie") || "" } })) return undefined
    return new Response("WebSocket 升级失败", { status: 400 })
  }

  // 顶层导航（含 /workspace/... 深链接）统一回到启动页，由启动页挂载 AFFiNE SPA。
  const accept = request.headers.get("accept") || ""
  const isHtmlNavigation =
    request.method === "GET" &&
    accept.includes("text/html") &&
    !/\.[a-z0-9]+$/i.test(path) &&
    !path.startsWith("/api") &&
    !path.startsWith("/graphql") &&
    !path.startsWith("/socket.io")
  if (path === "/" || path === "/bootstrap.html" || isHtmlNavigation) {
    const bootstrap = join(HERE, "bootstrap.html")
    if (existsSync(bootstrap)) {
      return new Response(readFileSync(bootstrap, "utf8"), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      })
    }
  }

  if (state.phase !== "ready") {
    return new Response(statusPayload().message, { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } })
  }

  try {
    return await proxyRequest(request)
  } catch (error) {
    log(`代理失败：${String(error)}`)
    return new Response(`AFFiNE 暂时不可用：${error instanceof Error ? error.message : String(error)}`, {
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
    })
  }
}

let wsSeq = 0
// 1005/1006/1015 是保留状态码，WebSocket.close 不允许发送；映射成正常关闭，
// 否则浏览器会以 1006 异常断开并触发 socket.io 的 transport error。
function safeClose(target: WebSocket, code: number, reason: string) {
  const normalized = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015 ? code : 1000
  try {
    target.close(normalized, reason || "")
  } catch {
    // ignore
  }
}
export default {
  fetch: handle,
  websocket: {
    open(ws: any) {
      const data = ws.data as { path: string; cookie: string }
      const cid = ++wsSeq
      ;(ws.data as any).cid = cid
      const cookie = data.cookie && data.cookie.includes("affine_session=")
        ? data.cookie
        : [data.cookie, sessionCookie].filter(Boolean).join("; ")
      const upstream = new WebSocket(`ws://127.0.0.1:${PORTS.web}${data.path}`, {
        headers: { origin: "http://acde.local", ...(cookie ? { cookie } : {}) },
      } as any)
      ;(ws.data as any).upstream = upstream
      let upCount = 0
      upstream.addEventListener("open", () => log(`WS#${cid} 已连接 ${data.path}`))
      upstream.addEventListener("message", (event: MessageEvent) => {
        if (upCount++ < 12) {
          const text = typeof event.data === "string" ? event.data : `<binary ${(event.data as ArrayBuffer)?.byteLength ?? "?"}>`
          log(`WS#${cid} 下行 ${text.slice(0, 220)}`)
        }
        try {
          ws.send(event.data)
        } catch {
          // ignore
        }
      })
      upstream.addEventListener("close", (event: CloseEvent) => {
        log(`WS#${cid} 上游关闭 code=${event.code} reason=${event.reason || ""}`)
        safeClose(ws, event.code, event.reason)
      })
      upstream.addEventListener("error", (event: Event) => {
        log(`WS#${cid} 上游错误 ${String((event as any)?.message || event)}`)
        safeClose(ws, 1011, "upstream error")
      })
    },
    message(ws: any, message: string | Uint8Array) {
      const cid = (ws.data as any).cid
      // AFFiNE 的 nbstore 客户端在受限窗口里重连时会把命名空间连接包（40）发送两次，
      // socket.io 服务端收到重复的 40 会立刻断开连接（1005）。这里丢弃重复的那一个。
      if (typeof message === "string" && (message === "40" || message.startsWith("40{"))) {
        if ((ws.data as any).sioConnected) {
          log(`WS#${cid} 丢弃重复的命名空间连接包`)
          return
        }
        ;(ws.data as any).sioConnected = true
      }
      if ((ws.data as any).downCount === undefined) (ws.data as any).downCount = 0
      if ((ws.data as any).downCount++ < 12) {
        const text = typeof message === "string" ? message : `<binary ${message?.byteLength ?? "?"}>`
        log(`WS#${cid} 上行 ${text.slice(0, 220)}`)
      }
      const upstream: WebSocket | undefined = (ws.data as any).upstream
      if (upstream && upstream.readyState === WebSocket.OPEN) upstream.send(message)
    },
    close(ws: any, code: number, reason: string) {
      const cid = (ws.data as any).cid
      log(`WS#${cid} 浏览器关闭 code=${code} reason=${reason || ""}`)
      const upstream: WebSocket | undefined = (ws.data as any).upstream
      if (upstream && upstream.readyState <= WebSocket.OPEN) {
        safeClose(upstream, code, reason)
      }
    },
  },
}

void ensureStarted().catch(() => undefined)

process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)

function shutdown() {
  for (const [name, entry] of children) {
    if (entry.owned && !entry.child.killed) {
      try {
        entry.child.kill("SIGTERM")
      } catch {
        // ignore
      }
    }
    log(`已停止 ${name}`)
  }
  children.clear()
}
