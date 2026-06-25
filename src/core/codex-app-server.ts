import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import readline from "node:readline";
import type { AppConfig } from "../config.ts";

export interface CodexAppServerUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface CodexAppServerResult {
  text: string;
  usage: CodexAppServerUsage;
}

export interface CodexAppServerTurnOptions {
  config: AppConfig;
  prompt: string;
  outputSchema: Record<string, unknown>;
  onDelta?: (text: string) => void;
}

type JsonObject = Record<string, unknown>;
type JsonRpcId = number;

interface CodexCliPath {
  executablePath: string;
  pathDirs: string[];
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface ActiveTurn {
  threadId: string;
  turnId: string | null;
  text: string;
  usage: CodexAppServerUsage;
  onDelta?: (text: string) => void;
  resolve: (value: CodexAppServerResult) => void;
  reject: (err: Error) => void;
  promise: Promise<CodexAppServerResult>;
}

const INTERNAL_ORIGINATOR_ENV = "CODEX_INTERNAL_ORIGINATOR_OVERRIDE";
const ORIGINATOR = "pia_native_codex_transport";
const CODEX_NPM_NAME = "@openai/codex";
const DEFAULT_REASONING_EFFORT = "medium";
const DEFAULT_USAGE: CodexAppServerUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

const PLATFORM_PACKAGE_BY_TARGET: Record<string, string> = {
  "x86_64-unknown-linux-musl": "@openai/codex-linux-x64",
  "aarch64-unknown-linux-musl": "@openai/codex-linux-arm64",
  "x86_64-apple-darwin": "@openai/codex-darwin-x64",
  "aarch64-apple-darwin": "@openai/codex-darwin-arm64",
  "x86_64-pc-windows-msvc": "@openai/codex-win32-x64",
  "aarch64-pc-windows-msvc": "@openai/codex-win32-arm64",
};

let singleton: CodexAppServer | null = null;

export async function runCodexAppServerTurn(options: CodexAppServerTurnOptions): Promise<CodexAppServerResult> {
  singleton ??= new CodexAppServer();
  return singleton.runTurn(options);
}

process.once("exit", () => {
  singleton?.shutdown();
});

class CodexAppServer {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<JsonRpcId, PendingRequest>();
  private activeTurns = new Map<string, ActiveTurn>();
  private stderr = "";

  shutdown(): void {
    if (!this.child) return;
    try {
      this.child.kill();
    } catch {
      // Process shutdown is best-effort; the parent is exiting anyway.
    }
  }

  async runTurn({ config, prompt, outputSchema, onDelta }: CodexAppServerTurnOptions): Promise<CodexAppServerResult> {
    await this.ensureStarted();

    const threadResult = asObject(
      await this.request("thread/start", {
        model: config.model,
        cwd: config.codexWorkingDirectory,
        approvalPolicy: "never",
        sandbox: "read-only",
        ephemeral: true,
        serviceTier: "fast",
        config: codexConfigOverrides(),
      }),
    );
    const thread = asObject(threadResult.thread);
    const threadId = requireString(thread.id, "Codex app-server 未返回 thread id");
    const turn = createActiveTurn(threadId, onDelta);
    this.activeTurns.set(threadId, turn);

    try {
      const turnResult = asObject(
        await this.request("turn/start", {
          threadId,
          input: [{ type: "text", text: prompt, text_elements: [] }],
          cwd: config.codexWorkingDirectory,
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly", networkAccess: false },
          model: config.model,
          serviceTier: "fast",
          effort: DEFAULT_REASONING_EFFORT,
          outputSchema,
        }),
      );
      turn.turnId = requireString(asObject(turnResult.turn).id, "Codex app-server 未返回 turn id");
      return await turn.promise;
    } finally {
      this.activeTurns.delete(threadId);
      this.request("thread/archive", { threadId }).catch(() => {});
    }
  }

  private async ensureStarted(): Promise<void> {
    if (this.child) return;
    this.startPromise ??= this.start();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private async start(): Promise<void> {
    const resolved = resolveCodexCli();
    const env = buildCodexEnv(resolved);
    const child = spawn(resolved.executablePath, ["app-server"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.stderr = "";

    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-8_000);
    });
    child.once("error", (err) => this.handleExit(err));
    child.once("exit", (code, signal) => {
      const detail = signal ? `signal ${signal}` : `code ${code ?? 0}`;
      this.handleExit(new Error(`Codex app-server exited with ${detail}${this.stderr ? `: ${this.stderr}` : ""}`));
    });

    readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      this.handleLine(line);
    });

    await this.requestRaw("initialize", {
      clientInfo: { name: "pia_script_helper", title: "Pia Script Helper", version: "0.1.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.notify("initialized");
  }

  private request(method: string, params: JsonObject | undefined): Promise<unknown> {
    if (!this.child) return Promise.reject(new Error("Codex app-server 未启动"));
    return this.requestRaw(method, params);
  }

  private requestRaw(method: string, params: JsonObject | undefined): Promise<unknown> {
    const child = this.child;
    if (!child?.stdin.writable) return Promise.reject(new Error("Codex app-server stdin 不可写"));

    const id = this.nextId++;
    const message = params === undefined ? { method, id } : { method, id, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch (err) {
        this.pending.delete(id);
        reject(toError(err));
      }
    });
  }

  private notify(method: string, params?: JsonObject): void {
    if (!this.child?.stdin.writable) return;
    const message = params === undefined ? { method } : { method, params };
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const msg = asObject(message);
    if (typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(jsonRpcErrorMessage(msg.error)));
      else pending.resolve(msg.result);
      return;
    }
    if (typeof msg.method === "string") this.handleNotification(msg.method, asObject(msg.params));
  }

  private handleNotification(method: string, params: JsonObject): void {
    if (method === "item/agentMessage/delta") {
      const turn = this.findTurn(params);
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (turn && delta) {
        turn.text += delta;
        turn.onDelta?.(delta);
      }
      return;
    }

    if (method === "item/completed") {
      const turn = this.findTurn(params);
      const item = asObject(params.item);
      if (turn && item.type === "agentMessage" && typeof item.text === "string") {
        const finalText = item.text;
        const missing = finalText.startsWith(turn.text) ? finalText.slice(turn.text.length) : turn.text ? "" : finalText;
        if (missing) turn.onDelta?.(missing);
        turn.text = finalText;
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const turn = this.findTurn(params);
      const last = asObject(asObject(params.tokenUsage).last);
      if (turn) turn.usage = usageFromTokenBreakdown(last);
      return;
    }

    if (method === "turn/completed") {
      const turn = this.findTurn(params);
      if (!turn) return;
      const completed = asObject(params.turn);
      const status = typeof completed.status === "string" ? completed.status : "";
      if (status === "completed") {
        if (!turn.text) turn.text = finalAgentMessageText(completed);
        if (!turn.text) turn.reject(new Error("Codex 未返回内容"));
        else turn.resolve({ text: turn.text, usage: turn.usage });
      } else {
        const error = asObject(completed.error);
        turn.reject(new Error(typeof error.message === "string" ? error.message : `Codex turn ${status || "未完成"}`));
      }
      return;
    }

    if (method === "error") {
      const turn = this.findTurn(params);
      if (!turn) return;
      const error = asObject(params.error);
      if (params.willRetry === true) return;
      turn.reject(new Error(typeof error.message === "string" ? error.message : "Codex app-server 返回错误"));
    }
  }

  private findTurn(params: JsonObject): ActiveTurn | null {
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    if (!threadId) return null;
    const turn = this.activeTurns.get(threadId);
    if (!turn) return null;
    const turnId = typeof params.turnId === "string" ? params.turnId : "";
    if (turn.turnId && turnId && turn.turnId !== turnId) return null;
    return turn;
  }

  private handleExit(err: Error): void {
    if (!this.child) return;
    this.child = null;
    for (const pending of this.pending.values()) pending.reject(err);
    this.pending.clear();
    for (const turn of this.activeTurns.values()) turn.reject(err);
    this.activeTurns.clear();
  }
}

function createActiveTurn(threadId: string, onDelta?: (text: string) => void): ActiveTurn {
  let resolve!: (value: CodexAppServerResult) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<CodexAppServerResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    threadId,
    turnId: null,
    text: "",
    usage: { ...DEFAULT_USAGE },
    onDelta,
    resolve,
    reject,
    promise,
  };
}

function codexConfigOverrides(): JsonObject {
  return {
    history: { persistence: "none" },
    service_tier: "fast",
    web_search: "disabled",
    mcp_servers: {},
    model_reasoning_effort: DEFAULT_REASONING_EFFORT,
    features: {
      apps: false,
      hooks: false,
      memories: false,
      multi_agent: false,
      shell_snapshot: false,
      shell_tool: false,
      unified_exec: false,
    },
  };
}

function usageFromTokenBreakdown(last: JsonObject): CodexAppServerUsage {
  const outputTokens = numberOrZero(last.outputTokens) + numberOrZero(last.reasoningOutputTokens);
  return {
    inputTokens: numberOrZero(last.inputTokens),
    outputTokens,
    cacheReadTokens: numberOrZero(last.cachedInputTokens),
    cacheWriteTokens: 0,
  };
}

function finalAgentMessageText(turn: JsonObject): string {
  const items = Array.isArray(turn.items) ? turn.items : [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = asObject(items[i]);
    if (item.type === "agentMessage" && typeof item.text === "string") return item.text;
  }
  return "";
}

function resolveCodexCli(): CodexCliPath {
  if (process.env.CODEX_BIN) return { executablePath: process.env.CODEX_BIN, pathDirs: [] };
  try {
    return findBundledCodexPath();
  } catch {
    return { executablePath: "codex", pathDirs: [] };
  }
}

function findBundledCodexPath(): CodexCliPath {
  const targetTriple = targetTripleForPlatform();
  const platformPackage = PLATFORM_PACKAGE_BY_TARGET[targetTriple];
  const moduleRequire = createRequire(import.meta.url);
  const codexPackageJsonPath = moduleRequire.resolve(`${CODEX_NPM_NAME}/package.json`);
  const codexRequire = createRequire(codexPackageJsonPath);
  const platformPackageJsonPath = codexRequire.resolve(`${platformPackage}/package.json`);
  const vendorRoot = path.join(path.dirname(platformPackageJsonPath), "vendor");
  const codexBinaryName = process.platform === "win32" ? "codex.exe" : "codex";
  const packageRoot = path.join(vendorRoot, targetTriple);
  const packageBinaryPath = path.join(packageRoot, "bin", codexBinaryName);
  if (isFile(packageBinaryPath) && isFile(path.join(packageRoot, "codex-package.json"))) {
    return { executablePath: packageBinaryPath, pathDirs: existingDirs(path.join(packageRoot, "codex-path")) };
  }
  const legacyBinaryPath = path.join(packageRoot, "codex", codexBinaryName);
  if (isFile(legacyBinaryPath)) {
    return { executablePath: legacyBinaryPath, pathDirs: existingDirs(path.join(packageRoot, "path")) };
  }
  throw new Error(`Unable to locate bundled Codex CLI for ${targetTriple}`);
}

function targetTripleForPlatform(): string {
  if ((process.platform === "linux" || process.platform === "android") && process.arch === "x64") {
    return "x86_64-unknown-linux-musl";
  }
  if ((process.platform === "linux" || process.platform === "android") && process.arch === "arm64") {
    return "aarch64-unknown-linux-musl";
  }
  if (process.platform === "darwin" && process.arch === "x64") return "x86_64-apple-darwin";
  if (process.platform === "darwin" && process.arch === "arm64") return "aarch64-apple-darwin";
  if (process.platform === "win32" && process.arch === "x64") return "x86_64-pc-windows-msvc";
  if (process.platform === "win32" && process.arch === "arm64") return "aarch64-pc-windows-msvc";
  throw new Error(`Unsupported platform: ${process.platform} (${process.arch})`);
}

function buildCodexEnv(resolved: CodexCliPath): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env[INTERNAL_ORIGINATOR_ENV] ??= ORIGINATOR;
  if (resolved.pathDirs.length > 0) {
    const key = process.platform === "win32" ? "Path" : "PATH";
    env[key] = `${resolved.pathDirs.join(path.delimiter)}${path.delimiter}${env[key] ?? ""}`;
  }
  return env;
}

function existingDirs(...dirs: string[]): string[] {
  return dirs.filter(isDirectory);
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function asObject(value: unknown): JsonObject {
  return typeof value === "object" && value !== null ? (value as JsonObject) : {};
}

function requireString(value: unknown, message: string): string {
  if (typeof value === "string" && value) return value;
  throw new Error(message);
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function jsonRpcErrorMessage(error: unknown): string {
  const obj = asObject(error);
  if (typeof obj.message === "string") return obj.message;
  return JSON.stringify(error);
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}
