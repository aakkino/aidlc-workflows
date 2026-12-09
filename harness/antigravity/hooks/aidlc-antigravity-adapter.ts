#!/usr/bin/env bun
// Antigravity hook adapter — translates Antigravity's `.agent/hooks.json`
// command hook payloads into the shared core hook scripts (`aidlc-*.ts`), and
// maps core hook verdicts back to Antigravity's native hook stdout schema.
//
// Antigravity hook events wired in `.agent/hooks.json`:
//   - SessionStart  -> `session-start`     (aidlc-session-start.ts)
//   - PreInvocation -> `mint`              (aidlc-record-human-turn.ts)
//   - PreToolUse    -> `guards`            (aidlc-state-transition-guard.ts,
//                                           aidlc-reviewer-scope.ts,
//                                           aidlc-review-freeze.ts,
//                                           aidlc-plan-approval-guard.ts,
//                                           aidlc-deliver-stage-rules.ts)
//   - PostToolUse   -> `audit-and-sensors` (aidlc-write-audit-log.ts,
//                                           aidlc-run-sensors.ts,
//                                           aidlc-record-human-turn.ts [ask_question],
//                                           antigravity 异步子代理登记 / 同步 Task 兼容)
//   - PostToolUse   -> `runtime-compile`   (aidlc-rebuild-stage-graph.ts)
//   - Stop          -> `stop`              (子代理完成转 SubagentStop / 主会话 aidlc-continue-workflow.ts)

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = dirname(HOOKS_DIR);
const DEFAULT_PROJECT_DIR =
  basename(ENGINE_DIR) === ".agent" ? dirname(ENGINE_DIR) : ENGINE_DIR;

type JsonObject = Record<string, unknown>;

function asObject(v: unknown): JsonObject {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as JsonObject)
    : {};
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function isProjectMarkerPresent(dir: string): boolean {
  return (
    existsSync(join(dir, ".agent", "tools", "data", "aidlc-stamp.json")) ||
    existsSync(join(dir, "aidlc")) ||
    existsSync(join(dir, ".git"))
  );
}

// 若宿主机传入的 cwd 落在 .agent 或 .agent/hooks 内，回退到项目根目录
function normalizeAntigravityProjectDir(dir: string): string {
  const resolved = resolve(dir);
  if (isProjectMarkerPresent(resolved)) return resolved;
  let candidate: string | null = null;
  if (basename(resolved) === ".agent") {
    candidate = dirname(resolved);
  } else if (basename(resolved) === "hooks" && basename(dirname(resolved)) === ".agent") {
    candidate = dirname(dirname(resolved));
  }
  if (candidate && candidate !== resolved && isProjectMarkerPresent(candidate)) {
    return candidate;
  }
  return resolved;
}

export function resolveCwd(event: JsonObject): string {
  // Antigravity may report a tool cwd under Paseo's attachment directory. An
  // explicit project directory supplied by the host is authoritative: using
  // event.cwd first makes the AIDLC engine discover runtime files from the
  // attachment directory and fail before the guard can run.
  const configuredProjectDir =
    process.env.AIDLC_PROJECT_DIR ?? process.env.CLAUDE_PROJECT_DIR;
  if (configuredProjectDir) {
    const resolvedConfigured = isAbsolute(configuredProjectDir)
      ? configuredProjectDir
      : resolve(DEFAULT_PROJECT_DIR, configuredProjectDir);
    return normalizeAntigravityProjectDir(resolvedConfigured);
  }

  const direct = asString(event.cwd);
  if (direct && isAbsolute(direct)) return normalizeAntigravityProjectDir(direct);
  const roots = event.workspacePaths ?? event.workspace_roots;
  if (Array.isArray(roots)) {
    for (const r of roots) {
      if (typeof r === "string" && r.length > 0) {
        const candidate = isAbsolute(r) ? r : resolve(DEFAULT_PROJECT_DIR, r);
        return normalizeAntigravityProjectDir(candidate);
      }
    }
  }
  if (direct) return normalizeAntigravityProjectDir(resolve(DEFAULT_PROJECT_DIR, direct));
  return normalizeAntigravityProjectDir(DEFAULT_PROJECT_DIR);
}

export function resolveSessionId(
  event: JsonObject,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return (
    asString(event.conversationId) ??
    asString(event.conversation_id) ??
    asString(event.session_id) ??
    asString(env.ANTIGRAVITY_CONVERSATION_ID)
  );
}

export function normalizeToolName(rawName: string | undefined): string {
  switch (rawName) {
    case "run_command":
    case "Shell":
    case "Bash":
      return "Bash";
    case "write_file":
    case "Write":
      return "Write";
    case "edit_file":
    case "Edit":
    case "StrReplace":
      return "Edit";
    case "read_file":
    case "Read":
      return "Read";
    case "invoke_subagent":
    case "Task":
      return "Task";
    case "ask_question":
    case "AskUserQuestion":
      return "AskUserQuestion";
    case "search_web":
    case "WebSearch":
      return "WebSearch";
    default:
      return rawName ?? "";
  }
}

// 解包 Antigravity transcript 中 tool_calls[].args 可能存在的单层 JSON 字符串编码
function unwrapTranscriptArg(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}")))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

export interface NormalizedPickerQuestion {
  question: string;
  options?: Array<string | { label: string; description?: string }>;
  multiSelect?: boolean;
  header?: string;
  id?: string;
}

// 将 Antigravity 原生 ask_question 参数（questions 可为 JSON 字符串，字段为 is_multi_select）
// 归一化为核心 aidlc-record-human-turn.ts 识别的 AskUserQuestion 输入结构。
export function normalizeAskQuestionInput(rawArgs: JsonObject): JsonObject {
  const rawQuestions = unwrapTranscriptArg(rawArgs.questions);
  if (!Array.isArray(rawQuestions)) {
    return rawArgs;
  }
  const normalizedQuestions: NormalizedPickerQuestion[] = [];
  for (const item of rawQuestions) {
    const q = asObject(item);
    const questionText = asString(q.question);
    if (!questionText) continue;
    const entry: NormalizedPickerQuestion = { question: questionText };
    if (Array.isArray(q.options)) {
      entry.options = q.options.filter(
        (opt): opt is string | { label: string; description?: string } =>
          typeof opt === "string" ||
          (opt !== null &&
            typeof opt === "object" &&
            typeof (opt as { label?: unknown }).label === "string"),
      );
    }
    const multi =
      typeof q.multiSelect === "boolean"
        ? q.multiSelect
        : typeof q.is_multi_select === "boolean"
        ? q.is_multi_select
        : undefined;
    if (multi !== undefined) entry.multiSelect = multi;
    const header = asString(q.header);
    if (header) entry.header = header;
    const id = asString(q.id);
    if (id) entry.id = id;
    normalizedQuestions.push(entry);
  }
  return { ...rawArgs, questions: normalizedQuestions };
}

export function normalizeToolInput(
  canonicalTool: string,
  rawArgs: JsonObject,
  rawToolName?: string,
): JsonObject {
  if (canonicalTool === "Bash") {
    const command =
      asString(rawArgs.command) ??
      asString(rawArgs.CommandLine) ??
      asString(rawArgs.cmd) ??
      "";
    return { ...rawArgs, command };
  }
  if (canonicalTool === "Write") {
    const filePath =
      asString(rawArgs.file_path) ??
      asString(rawArgs.Path) ??
      asString(rawArgs.path) ??
      "";
    const content =
      typeof rawArgs.content === "string"
        ? rawArgs.content
        : typeof rawArgs.Content === "string"
        ? rawArgs.Content
        : "";
    return { ...rawArgs, file_path: filePath, content };
  }
  if (canonicalTool === "Edit") {
    const filePath =
      asString(rawArgs.file_path) ??
      asString(rawArgs.Path) ??
      asString(rawArgs.path) ??
      "";
    const oldString =
      typeof rawArgs.old_string === "string"
        ? rawArgs.old_string
        : typeof rawArgs.Target === "string"
        ? rawArgs.Target
        : "";
    const newString =
      typeof rawArgs.new_string === "string"
        ? rawArgs.new_string
        : typeof rawArgs.Replacement === "string"
        ? rawArgs.Replacement
        : "";
    return {
      ...rawArgs,
      file_path: filePath,
      old_string: oldString,
      new_string: newString,
    };
  }
  if (canonicalTool === "Read") {
    const filePath =
      asString(rawArgs.file_path) ??
      asString(rawArgs.Path) ??
      asString(rawArgs.path) ??
      "";
    return { ...rawArgs, file_path: filePath };
  }
  if (canonicalTool === "Task") {
    const subagentType =
      asString(rawArgs.subagent_type) ??
      asString(rawArgs.TypeName) ??
      asString(rawArgs.agent) ??
      "";
    const description =
      asString(rawArgs.description) ?? asString(rawArgs.Role) ?? "";
    const prompt =
      asString(rawArgs.prompt) ?? asString(rawArgs.Prompt) ?? "";
    // Antigravity 的 invoke_subagent 始终后台异步启动，补齐 run_in_background 标记以便
    // aidlc-deliver-stage-rules.ts 正确登记 subagent-inflight 账本。
    const runInBackground =
      typeof rawArgs.run_in_background === "boolean"
        ? rawArgs.run_in_background
        : rawToolName === "invoke_subagent"
        ? true
        : undefined;
    return {
      ...rawArgs,
      subagent_type: subagentType,
      description,
      prompt,
      ...(runInBackground !== undefined ? { run_in_background: runInBackground } : {}),
    };
  }
  if (canonicalTool === "AskUserQuestion") {
    return normalizeAskQuestionInput(rawArgs);
  }
  return rawArgs;
}

export function buildClaudeInput(
  hookEventName: string,
  event: JsonObject,
): JsonObject {
  const cwd = resolveCwd(event);
  const sessionId = resolveSessionId(event);
  const stopHookActive =
    event.stop_hook_active === true || event.continuationActive === true;
  const toolCall = asObject(event.toolCall);
  const rawToolName =
    asString(toolCall.name) ?? asString(event.tool_name);
  const canonicalTool = normalizeToolName(rawToolName);
  const rawToolArgs = Object.keys(toolCall).length > 0
    ? asObject(toolCall.args)
    : asObject(event.tool_input);
  const toolInput = normalizeToolInput(canonicalTool, rawToolArgs, rawToolName);

  // 注意：不将 Antigravity 专有格式的 transcriptPath 透传为 Claude 协议的
  // transcript_path，避免核心 Stop / HumanTurn 钩子将其误按 Claude transcript
  // 格式解析，从而跳过 turnMarkersShowConversational 回退或误判 turnOrigin。
  return {
    hook_event_name: hookEventName,
    cwd,
    ...(sessionId ? { session_id: sessionId } : {}),
    ...(hookEventName === "Stop" ? { stop_hook_active: stopHookActive } : {}),
    ...(canonicalTool ? { tool_name: canonicalTool, tool_input: toolInput } : {}),
    ...(event.toolResult !== undefined
      ? { tool_response: event.toolResult }
      : event.tool_output !== undefined
      ? { tool_response: event.tool_output }
      : {}),
  };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

// 剥离 Antigravity 外层 <USER_REQUEST> 与 T3 Code 宿主壳子
// （<t3_code_instructions>、<runtime_info>、<workspace_folders> 等），
// 仅保留真实用户输入文本；普通无壳子输入保持原样。
export function extractUserPromptText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const outerMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(trimmed);
  const hadOuterEnvelope = outerMatch !== null;
  const body = outerMatch ? outerMatch[1] : trimmed;

  const hasHostWrapper =
    hadOuterEnvelope ||
    /<(?:t3_code_instructions|runtime_info|workspace_folders)\b/i.test(body);

  // 先剔除 <t3_code_instructions>...</t3_code_instructions> 块，避免说明文案中出现示例标签干扰匹配
  const withoutT3Instructions = hasHostWrapper
    ? body.replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, "")
    : body;

  const isStandaloneUserRequest =
    /^<user_request>[\s\S]*<\/user_request>$/i.test(withoutT3Instructions.trim());

  if (hasHostWrapper || isStandaloneUserRequest) {
    const innerMatches = [
      ...withoutT3Instructions.matchAll(/<user_request>\s*([\s\S]*?)\s*<\/user_request>/gi),
    ];
    if (innerMatches.length > 0) {
      return (innerMatches[innerMatches.length - 1]?.[1] ?? "").trim();
    }
  }

  if (hasHostWrapper) {
    return withoutT3Instructions
      .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, "")
      .replace(/<workspace_folders>[\s\S]*?<\/workspace_folders>/gi, "")
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
      .trim();
  }

  return trimmed;
}

export interface TranscriptUserInput {
  prompt: string;
  turnKey: string;
  lineIndex: number;
  stepIndex: number | null;
}

function readFullTranscriptRecord(
  transcriptPath: string,
  lineIndex: number,
  expectedStepIndex: number | null,
): JsonObject | null {
  try {
    const base = basename(transcriptPath);
    if (base !== "transcript.jsonl") return null;
    const fullPath = join(dirname(transcriptPath), "transcript_full.jsonl");
    if (!existsSync(fullPath)) return null;
    const lines = readFileSync(fullPath, "utf-8").split(/\r?\n/);
    const candidate = lines[lineIndex];
    if (!candidate?.trim()) return null;
    const parsed = asObject(JSON.parse(candidate));
    if (
      expectedStepIndex !== null &&
      typeof parsed.step_index === "number" &&
      parsed.step_index !== expectedStepIndex
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function readFullTranscriptContent(
  transcriptPath: string,
  lineIndex: number,
  expectedStepIndex: number | null,
): string | null {
  const parsed = readFullTranscriptRecord(transcriptPath, lineIndex, expectedStepIndex);
  if (parsed?.type !== "USER_INPUT" || typeof parsed.content !== "string") {
    return null;
  }
  return parsed.content;
}

// 解析 Antigravity ask_question 的返回内容（纯文本 "A1: ..." 或结构化对象 { answers }），
// 归一化为 Claude Code AskUserQuestion 标准的 { answers: { [questionText]: answerText } }。
export function parseAskQuestionAnswers(
  rawResult: unknown,
  normalizedToolInput?: JsonObject,
): { answers: Record<string, string> } {
  const questions = Array.isArray(normalizedToolInput?.questions)
    ? (normalizedToolInput.questions as NormalizedPickerQuestion[])
    : [];
  const keyForIndex = (oneBasedIndex: number): string => {
    const q = questions[oneBasedIndex - 1];
    return q?.question || `q${oneBasedIndex}`;
  };
  const keyForRawKey = (rawKey: string): string => {
    const match = /^q(\d+)$/i.exec(rawKey.trim());
    if (match) {
      const idx = Number.parseInt(match[1] ?? "", 10);
      if (Number.isInteger(idx) && idx >= 1 && questions[idx - 1]?.question) {
        return questions[idx - 1]!.question;
      }
    }
    return rawKey;
  };

  if (rawResult !== null && typeof rawResult === "object" && !Array.isArray(rawResult)) {
    const obj = rawResult as JsonObject;
    if (obj.answers !== null && typeof obj.answers === "object" && !Array.isArray(obj.answers)) {
      const answers: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj.answers as Record<string, unknown>)) {
        let text = "";
        if (typeof v === "string") {
          text = v.trim();
        } else if (Array.isArray(v)) {
          text = v
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .map((item) => item.trim())
            .join(", ");
        }
        if (text) answers[keyForRawKey(k)] = text;
      }
      return { answers };
    }
    return { answers: {} };
  }

  if (typeof rawResult !== "string") return { answers: {} };
  const trimmed = rawResult.trim();
  if (!trimmed) return { answers: {} };

  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parseAskQuestionAnswers(parsed, normalizedToolInput);
      }
    } catch {
      // 非 JSON 文本，按纯文本 A1: 行解析
    }
  }

  const lines = trimmed.split(/\r?\n/);
  const answers: Record<string, string> = {};
  let currentIdx: number | null = null;
  let currentBuf: string[] = [];

  const flush = (): void => {
    if (currentIdx === null) return;
    const text = currentBuf.join("\n").trim();
    if (text) {
      answers[keyForIndex(currentIdx)] = text;
    }
    currentIdx = null;
    currentBuf = [];
  };

  for (const line of lines) {
    const m = /^A(\d+):[ \t]*(.*)$/.exec(line);
    if (m) {
      flush();
      const idx = Number.parseInt(m[1] ?? "", 10);
      if (Number.isInteger(idx) && idx >= 1) {
        currentIdx = idx;
        currentBuf = [m[2] ?? ""];
      }
      continue;
    }
    if (currentIdx !== null) {
      currentBuf.push(line);
    }
  }
  flush();

  return { answers };
}

export interface TranscriptAskQuestionResult {
  toolInput: JsonObject;
  toolResponse: { answers: Record<string, string> };
  turnKey: string;
  lineIndex: number;
  stepIndex: number | null;
}

interface ParsedTranscriptRow {
  lineIndex: number;
  record: JsonObject;
  stepIndex: number | null;
}

function parseTranscriptRows(transcriptPath: string): ParsedTranscriptRow[] {
  try {
    const text = readFileSync(transcriptPath, "utf-8");
    const lines = text.split(/\r?\n/);
    const rows: ParsedTranscriptRow[] = [];
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const line = lines[lineIndex];
      if (!line?.trim()) continue;
      try {
        const record = asObject(JSON.parse(line));
        const stepIndex =
          typeof record.step_index === "number" && Number.isInteger(record.step_index)
            ? record.step_index
            : null;
        rows.push({ lineIndex, record, stepIndex });
      } catch {
        // 忽略半行或损坏 JSON
      }
    }
    return rows;
  } catch {
    return [];
  }
}

function resolveTranscriptRecordField<T>(
  transcriptPath: string,
  row: ParsedTranscriptRow,
  field: string,
  check: (value: unknown) => value is T,
): T | null {
  const truncated = Array.isArray(row.record.truncated_fields)
    ? row.record.truncated_fields
    : [];
  if (truncated.includes(field)) {
    const full = readFullTranscriptRecord(transcriptPath, row.lineIndex, row.stepIndex);
    if (full && check(full[field])) return full[field];
  }
  const direct = row.record[field];
  return check(direct) ? direct : null;
}

// 从 transcript 中定位最新一次已完成的 ask_question 调用及其对应工具返回（A1: ...），
// 用于在 PreInvocation（以及 PostToolUse）中补齐弹窗选择的 HUMAN_TURN 铸造。
export function readLatestTranscriptAskQuestion(
  transcriptPath: string,
): TranscriptAskQuestionResult | null {
  const rows = parseTranscriptRows(transcriptPath);
  if (rows.length === 0) return null;

  let latest: TranscriptAskQuestionResult | null = null;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.record.type !== "PLANNER_RESPONSE") continue;
    const toolCalls = resolveTranscriptRecordField(
      transcriptPath,
      row,
      "tool_calls",
      Array.isArray,
    );
    if (!toolCalls || toolCalls.length === 0) continue;

    // 收集紧随该 PLANNER_RESPONSE 之后、在下一个 PLANNER_RESPONSE 或 USER_INPUT 之前的工具结果 step
    const resultRows: ParsedTranscriptRow[] = [];
    for (let j = i + 1; j < rows.length; j++) {
      const next = rows[j]!;
      if (next.record.type === "PLANNER_RESPONSE" || next.record.type === "USER_INPUT") {
        break;
      }
      if (next.record.type === "GENERIC" && asString(next.record.source) === "MODEL") {
        resultRows.push(next);
      }
    }

    for (let callIdx = 0; callIdx < toolCalls.length; callIdx++) {
      const call = asObject(toolCalls[callIdx]);
      if (normalizeToolName(asString(call.name)) !== "AskUserQuestion") continue;
      const resultRow = resultRows[callIdx];
      if (!resultRow) continue;
      const status = asString(resultRow.record.status);
      // 尚未完成的弹窗调用不铸造
      if (status && status !== "DONE" && status !== "ERROR") continue;

      const toolInput = normalizeAskQuestionInput(asObject(call.args));
      const content =
        resolveTranscriptRecordField(
          transcriptPath,
          resultRow,
          "content",
          (v): v is string => typeof v === "string",
        ) ?? "";
      const hasError = status === "ERROR" || asString(resultRow.record.error) !== undefined;
      const toolResponse = hasError
        ? { answers: {} }
        : parseAskQuestionAnswers(content, toolInput);
      const createdAt = asString(resultRow.record.created_at) ?? "";
      const position =
        resultRow.stepIndex !== null
          ? `step:${resultRow.stepIndex}`
          : `line:${resultRow.lineIndex}`;
      const turnKey = sha256Hex(
        JSON.stringify({
          source: "transcript-picker",
          transcriptPath: resolve(transcriptPath),
          position,
          createdAt,
          answersHash: sha256Hex(JSON.stringify(toolResponse)),
        }),
      );
      latest = {
        toolInput,
        toolResponse,
        turnKey,
        lineIndex: resultRow.lineIndex,
        stepIndex: resultRow.stepIndex,
      };
    }
  }
  return latest;
}

// 从 invoke_subagent 返回文本中提取子代理 conversationId
export function extractSubagentLaunchFromText(text: string): string | null {
  if (!text) return null;
  const jsonStart = text.indexOf("{");
  const jsonEnd = text.lastIndexOf("}");
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = asObject(JSON.parse(text.slice(jsonStart, jsonEnd + 1)));
      const cid = asString(parsed.conversationId) ?? asString(parsed.conversation_id);
      if (cid) return cid;
    } catch {
      // 回退正则匹配
    }
  }
  const match = /"conversationId"\s*:\s*"([^"]+)"/.exec(text);
  return match?.[1]?.trim() || null;
}

// --- Antigravity 异步子代理会话登记表（P2） ---
const SUBAGENT_REGISTRY_TTL_MS = 2 * 60 * 60 * 1000;

interface RegisteredSubagentEntry {
  childSessionId: string;
  parentSessionId: string;
  agentType: string;
  startedAtMs: number;
}

interface SubagentRegistryFile {
  version: 1;
  entries: RegisteredSubagentEntry[];
}

export function subagentRegistryPath(projectDir: string): string | null {
  if (!existsSync(join(projectDir, "aidlc"))) return null;
  return join(projectDir, "aidlc", ".aidlc-engine", "sessions", "antigravity-subagents.json");
}

function readSubagentRegistry(projectDir: string, nowMs = Date.now()): RegisteredSubagentEntry[] {
  const path = subagentRegistryPath(projectDir);
  if (!path || !existsSync(path)) return [];
  try {
    const parsed = asObject(JSON.parse(readFileSync(path, "utf-8")));
    if (parsed.version !== 1 || !Array.isArray(parsed.entries)) return [];
    return parsed.entries
      .map((item) => asObject(item))
      .filter(
        (e) =>
          typeof e.childSessionId === "string" &&
          e.childSessionId.length > 0 &&
          typeof e.parentSessionId === "string" &&
          typeof e.agentType === "string" &&
          typeof e.startedAtMs === "number" &&
          Number.isFinite(e.startedAtMs) &&
          nowMs - e.startedAtMs <= SUBAGENT_REGISTRY_TTL_MS,
      )
      .map((e) => ({
        childSessionId: e.childSessionId as string,
        parentSessionId: e.parentSessionId as string,
        agentType: e.agentType as string,
        startedAtMs: e.startedAtMs as number,
      }));
  } catch {
    return [];
  }
}

function writeSubagentRegistry(projectDir: string, entries: RegisteredSubagentEntry[]): void {
  const path = subagentRegistryPath(projectDir);
  if (!path) return;
  try {
    const engineDir = join(projectDir, "aidlc", ".aidlc-engine");
    mkdirSync(engineDir, { recursive: true });
    try {
      writeFileSync(join(engineDir, ".gitignore"), "*\n", { flag: "wx" });
    } catch {
      // .gitignore 已存在
    }
    mkdirSync(dirname(path), { recursive: true });
    const payload: SubagentRegistryFile = { version: 1, entries };
    writeFileSync(path, `${JSON.stringify(payload)}\n`, "utf-8");
  } catch {
    // best-effort 持久化
  }
}

function registerSubagentLaunch(
  projectDir: string,
  childSessionId: string,
  parentSessionId: string,
  agentType: string,
): void {
  if (!childSessionId || childSessionId === parentSessionId) return;
  const entries = readSubagentRegistry(projectDir).filter(
    (entry) => entry.childSessionId !== childSessionId,
  );
  entries.push({
    childSessionId,
    parentSessionId,
    agentType: agentType || "unknown",
    startedAtMs: Date.now(),
  });
  writeSubagentRegistry(projectDir, entries);
}

function isRegisteredSubagent(projectDir: string, sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  return readSubagentRegistry(projectDir).some((entry) => entry.childSessionId === sessionId);
}

function consumeRegisteredSubagent(
  projectDir: string,
  sessionId: string | undefined,
): RegisteredSubagentEntry | null {
  if (!sessionId) return null;
  const entries = readSubagentRegistry(projectDir);
  const idx = entries.findIndex((entry) => entry.childSessionId === sessionId);
  if (idx < 0) return null;
  const found = entries[idx]!;
  entries.splice(idx, 1);
  writeSubagentRegistry(projectDir, entries);
  return found;
}

// 从 transcript 中扫描所有已完成启动的 invoke_subagent 返回，补登子代理会话映射
function syncSubagentLaunchesFromTranscript(
  projectDir: string,
  parentSessionId: string | undefined,
  transcriptPath: string | null,
): void {
  if (!parentSessionId || !transcriptPath) return;
  const rows = parseTranscriptRows(transcriptPath);
  if (rows.length === 0) return;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.record.type !== "PLANNER_RESPONSE") continue;
    const toolCalls = resolveTranscriptRecordField(
      transcriptPath,
      row,
      "tool_calls",
      Array.isArray,
    );
    if (!toolCalls || toolCalls.length === 0) continue;

    const resultRows: ParsedTranscriptRow[] = [];
    for (let j = i + 1; j < rows.length; j++) {
      const next = rows[j]!;
      if (next.record.type === "PLANNER_RESPONSE" || next.record.type === "USER_INPUT") {
        break;
      }
      if (next.record.type === "GENERIC" && asString(next.record.source) === "MODEL") {
        resultRows.push(next);
      }
    }

    for (let callIdx = 0; callIdx < toolCalls.length; callIdx++) {
      const call = asObject(toolCalls[callIdx]);
      if (asString(call.name) !== "invoke_subagent") continue;
      const resultRow = resultRows[callIdx];
      if (!resultRow) continue;
      const content =
        resolveTranscriptRecordField(
          transcriptPath,
          resultRow,
          "content",
          (v): v is string => typeof v === "string",
        ) ?? "";
      const childSessionId = extractSubagentLaunchFromText(content);
      if (!childSessionId) continue;
      const args = asObject(call.args);
      const rawType = unwrapTranscriptArg(args.TypeName ?? args.subagent_type ?? args.agent);
      const agentType = asString(rawType) ?? "unknown";
      registerSubagentLaunch(projectDir, childSessionId, parentSessionId, agentType);
    }
  }
}

export function readLatestTranscriptUserInput(
  transcriptPath: string,
): TranscriptUserInput | null {
  try {
    const text = readFileSync(transcriptPath, "utf-8");
    const lines = text.split(/\r?\n/);
    for (let lineIndex = lines.length - 1; lineIndex >= 0; lineIndex--) {
      const line = lines[lineIndex];
      if (!line?.trim()) continue;
      let record: JsonObject;
      try {
        record = asObject(JSON.parse(line));
      } catch {
        continue;
      }
      if (record.type !== "USER_INPUT" || typeof record.content !== "string") {
        continue;
      }
      const source = asString(record.source);
      if (source === "MODEL" || source === "SYSTEM") {
        continue;
      }
      const stepIndex =
        typeof record.step_index === "number" && Number.isInteger(record.step_index)
          ? record.step_index
          : null;
      let rawContent = record.content;
      const truncated = Array.isArray(record.truncated_fields)
        ? record.truncated_fields
        : [];
      if (truncated.includes("content")) {
        const fullContent = readFullTranscriptContent(
          transcriptPath,
          lineIndex,
          stepIndex,
        );
        if (fullContent !== null) rawContent = fullContent;
      }
      const prompt = extractUserPromptText(rawContent);
      const createdAt = asString(record.created_at) ?? "";
      const position = stepIndex !== null ? `step:${stepIndex}` : `line:${lineIndex}`;
      const turnKey = sha256Hex(
        JSON.stringify({
          source: "transcript",
          transcriptPath: resolve(transcriptPath),
          position,
          createdAt,
          promptHash: sha256Hex(prompt),
        }),
      );
      return { prompt, turnKey, lineIndex, stepIndex };
    }
  } catch {
    // 读取失败时回退为 null
  }
  return null;
}

export type MintPayloadSource =
  | "transcript"
  | "transcript-picker"
  | "explicit"
  | "lastUserInput";

export interface MintCursor {
  version: 1;
  lastTurnKey: string;
  source?: MintPayloadSource;
  hasStepAnchor?: boolean;
  promptHash?: string;
  lastInvocationNum?: number | null;
  pendingContext?: string;
}

export interface ResolvedMintPayload {
  kind?: "prompt" | "picker";
  prompt: string;
  promptHash: string;
  turnKey: string | null;
  source: MintPayloadSource | null;
  invocationNum: number | null;
  hasStepAnchor: boolean;
  transcriptPath: string | null;
  shouldMint: boolean;
  toolInput?: JsonObject;
  toolResponse?: { answers: Record<string, string> };
}

export function resolveTranscriptPath(
  event: JsonObject,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const direct = asString(event.transcriptPath) ?? asString(event.transcript_path);
  if (direct) return direct;
  const appDataDir = asString(env.ANTIGRAVITY_APP_DATA_DIR);
  const conversationId = resolveSessionId(event, env);
  if (!appDataDir || !conversationId) return null;
  const logsDir = join(appDataDir, "brain", conversationId, ".system_generated", "logs");
  for (const file of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const candidate = join(logsDir, file);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveMintSessionKey(
  event: JsonObject,
  resolvedTranscriptPath: string | null = null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const transcriptKey =
    resolvedTranscriptPath ??
    asString(event.transcriptPath) ??
    asString(event.transcript_path);
  return (
    resolveSessionId(event, env) ??
    (transcriptKey ? resolve(transcriptKey) : undefined) ??
    "default"
  );
}

// 游标与新版引擎 sessionsDir 对齐，统一落在 aidlc/.aidlc-engine/sessions/，
// 避免写在旧目录 aidlc/.aidlc-sessions/ 时被核心引擎 ensureWorkspaceEngineFolder() 搬走导致去重失效。
export function mintCursorPath(projectDir: string, sessionKey: string): string | null {
  if (!sessionKey) return null;
  // 遵守 self-gate：仅在项目已存在 aidlc/ 目录时持久化去重游标，避免污染无关仓库
  if (!existsSync(join(projectDir, "aidlc"))) return null;
  return join(
    projectDir,
    "aidlc",
    ".aidlc-engine",
    "sessions",
    `antigravity-mint-${sha256Hex(sessionKey).slice(0, 16)}.json`,
  );
}

function legacyMintCursorPath(projectDir: string, sessionKey: string): string | null {
  if (!sessionKey) return null;
  if (!existsSync(join(projectDir, "aidlc"))) return null;
  return join(
    projectDir,
    "aidlc",
    ".aidlc-sessions",
    `antigravity-mint-${sha256Hex(sessionKey).slice(0, 16)}.json`,
  );
}

function readMintCursor(cursorPath: string | null): MintCursor | null {
  if (!cursorPath || !existsSync(cursorPath)) return null;
  try {
    const parsed = asObject(JSON.parse(readFileSync(cursorPath, "utf-8")));
    if (parsed.version !== 1 || typeof parsed.lastTurnKey !== "string") {
      return null;
    }
    const rawSource = asString(parsed.source);
    const source: MintPayloadSource | undefined =
      rawSource === "transcript" ||
      rawSource === "transcript-picker" ||
      rawSource === "explicit" ||
      rawSource === "lastUserInput"
        ? rawSource
        : undefined;
    const hasStepAnchor =
      typeof parsed.hasStepAnchor === "boolean"
        ? parsed.hasStepAnchor
        : source === "transcript" || source === "transcript-picker"
        ? true
        : undefined;
    const promptHash = asString(parsed.promptHash);
    const lastInvocationNum =
      typeof parsed.lastInvocationNum === "number" &&
      Number.isFinite(parsed.lastInvocationNum)
        ? parsed.lastInvocationNum
        : null;
    const pendingContext = asString(parsed.pendingContext);
    return {
      version: 1,
      lastTurnKey: parsed.lastTurnKey,
      ...(source ? { source } : {}),
      ...(hasStepAnchor !== undefined ? { hasStepAnchor } : {}),
      ...(promptHash ? { promptHash } : {}),
      ...(lastInvocationNum !== null ? { lastInvocationNum } : {}),
      ...(pendingContext ? { pendingContext } : {}),
    };
  } catch {
    return null;
  }
}

function writeMintCursor(
  projectDir: string,
  cursorPath: string | null,
  cursor: MintCursor,
): void {
  if (!cursorPath) return;
  try {
    const engineDir = join(projectDir, "aidlc", ".aidlc-engine");
    mkdirSync(engineDir, { recursive: true });
    try {
      // 与 ensureWorkspaceEngineFolder() 保持一致，首次创建 .aidlc-engine/ 时写入忽略规则
      writeFileSync(join(engineDir, ".gitignore"), "*\n", { flag: "wx" });
    } catch {
      // .gitignore 已存在
    }
    mkdirSync(dirname(cursorPath), { recursive: true });
    writeFileSync(cursorPath, `${JSON.stringify(cursor)}\n`, "utf-8");
  } catch {
    // 持久化失败保持 fail-open，绝不阻断人类回合
  }
}

function clearMintCursor(
  projectDir: string,
  event: JsonObject,
  options: { onlyWithoutStepAnchor?: boolean } = {},
): void {
  const tp = resolveTranscriptPath(event);
  const sessionKey = resolveMintSessionKey(event, tp);
  const cursorPath = mintCursorPath(projectDir, sessionKey);
  if (cursorPath) {
    if (options.onlyWithoutStepAnchor) {
      const existing = readMintCursor(cursorPath);
      if (existing?.hasStepAnchor === false) {
        try {
          rmSync(cursorPath, { force: true });
        } catch {
          // best-effort 清理
        }
      }
      return;
    }
    try {
      rmSync(cursorPath, { force: true });
    } catch {
      // best-effort 清理
    }
  }
  // 顺手清理旧路径可能残留的游标文件
  const legacyPath = legacyMintCursorPath(projectDir, sessionKey);
  if (legacyPath) {
    try {
      rmSync(legacyPath, { force: true });
    } catch {
      // best-effort 清理
    }
  }
}

export function isDuplicateMintTurn(
  previous: MintCursor | null,
  resolved: ResolvedMintPayload,
): boolean {
  if (!previous || resolved.turnKey === null) return false;
  if (previous.lastTurnKey === resolved.turnKey) {
    if (resolved.hasStepAnchor) return true;
    // 无步骤锚点时，若 invocationNum 回绕变小（例如新一轮从 1 重新开始），视为新人类回合
    if (
      resolved.invocationNum !== null &&
      typeof previous.lastInvocationNum === "number" &&
      resolved.invocationNum < previous.lastInvocationNum
    ) {
      return false;
    }
    return true;
  }
  // 同一回合内首次触发尚未刷盘 transcript、后续回环读到同一文本的 transcript 时，升级游标且不重复录入
  if (
    previous.hasStepAnchor === false &&
    resolved.hasStepAnchor &&
    previous.promptHash !== undefined &&
    previous.promptHash === resolved.promptHash
  ) {
    if (
      resolved.invocationNum !== null &&
      typeof previous.lastInvocationNum === "number" &&
      resolved.invocationNum < previous.lastInvocationNum
    ) {
      return false;
    }
    return true;
  }
  return false;
}

export function resolveMintPayload(
  event: JsonObject,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedMintPayload {
  const invocationNum =
    typeof event.invocationNum === "number" && Number.isFinite(event.invocationNum)
      ? event.invocationNum
      : null;
  const initialNumSteps =
    typeof event.initialNumSteps === "number" && Number.isFinite(event.initialNumSteps)
      ? event.initialNumSteps
      : null;

  const explicitRaw =
    asString(event.prompt) ??
    asString(event.user_message) ??
    asString(event.message);
  const explicitPrompt = explicitRaw ? extractUserPromptText(explicitRaw) : "";

  const tp = resolveTranscriptPath(event, env);
  const latest = tp ? readLatestTranscriptUserInput(tp) : null;
  const latestAsk = tp ? readLatestTranscriptAskQuestion(tp) : null;

  // 若 transcript 中存在比最新 USER_INPUT 更新的 ask_question 回答（同一回合内弹窗选择），
  // 且未出现与最新 USER_INPUT 不同的新 explicitPrompt，则优先按 picker 回合铸造 HUMAN_TURN。
  const askIsNewerThanUser =
    latestAsk !== null &&
    (latest === null ||
      (latestAsk.stepIndex !== null && latest.stepIndex !== null
        ? latestAsk.stepIndex > latest.stepIndex
        : latestAsk.lineIndex > latest.lineIndex));
  const hasNewerExplicitPrompt =
    explicitPrompt.length > 0 && (!latest || explicitPrompt !== latest.prompt);

  if (askIsNewerThanUser && latestAsk && !hasNewerExplicitPrompt) {
    const serializedAnswers = JSON.stringify(latestAsk.toolResponse);
    return {
      kind: "picker",
      prompt: "",
      promptHash: sha256Hex(serializedAnswers),
      turnKey: latestAsk.turnKey,
      source: "transcript-picker",
      invocationNum,
      hasStepAnchor: true,
      transcriptPath: tp,
      shouldMint: true,
      toolInput: latestAsk.toolInput,
      toolResponse: latestAsk.toolResponse,
    };
  }

  // 优先用 transcript 最新真实用户输入锚定（step_index / lineIndex + created_at + promptHash），
  // 除非显式传入了与 transcript 不同的更新文本（transcript 尚未刷盘）。
  if (
    latest &&
    latest.prompt.length > 0 &&
    (!explicitPrompt || explicitPrompt === latest.prompt)
  ) {
    return {
      kind: "prompt",
      prompt: latest.prompt,
      promptHash: sha256Hex(latest.prompt),
      turnKey: latest.turnKey,
      source: "transcript",
      invocationNum,
      hasStepAnchor: true,
      transcriptPath: tp,
      shouldMint: true,
    };
  }

  if (explicitPrompt) {
    const promptHash = sha256Hex(explicitPrompt);
    const hasStepAnchor = initialNumSteps !== null;
    const turnKey = sha256Hex(
      JSON.stringify(
        hasStepAnchor
          ? { source: "explicit", initialNumSteps, promptHash }
          : { source: "explicit", promptHash },
      ),
    );
    return {
      kind: "prompt",
      prompt: explicitPrompt,
      promptHash,
      turnKey,
      source: "explicit",
      invocationNum,
      hasStepAnchor,
      transcriptPath: tp,
      shouldMint: true,
    };
  }

  const lastUserInput = asString(event.lastUserInput);
  if (lastUserInput) {
    const prompt = extractUserPromptText(lastUserInput);
    if (prompt.length > 0) {
      const promptHash = sha256Hex(prompt);
      const hasStepAnchor = initialNumSteps !== null;
      const turnKey = sha256Hex(
        JSON.stringify(
          hasStepAnchor
            ? { source: "lastUserInput", initialNumSteps, promptHash }
            : { source: "lastUserInput", promptHash },
        ),
      );
      return {
        kind: "prompt",
        prompt,
        promptHash,
        turnKey,
        source: "lastUserInput",
        invocationNum,
        hasStepAnchor,
        transcriptPath: tp,
        shouldMint: true,
      };
    }
  }

  return {
    kind: "prompt",
    prompt: "",
    promptHash: "",
    turnKey: null,
    source: null,
    invocationNum,
    hasStepAnchor: false,
    transcriptPath: tp,
    shouldMint: false,
  };
}

// 从核心钩子 stdout 中提取 additionalContext，用于通过 PreInvocation / SessionStart 注入给模型
function extractCoreAdditionalContext(rawStdout: string): string | undefined {
  const trimmed = rawStdout.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = asObject(JSON.parse(trimmed));
    const hso = asObject(parsed.hookSpecificOutput);
    return (
      asString(hso.additionalContext) ??
      asString(parsed.additionalContext)
    );
  } catch {
    return trimmed;
  }
}

function injectSystemMessage(message: string): string {
  return JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
        },
      },
    ],
  });
}

// 构造传递给核心 hook 子进程的环境变量，显式锁定 Antigravity 渠道避免多渠道串台
export function buildCoreHookEnv(
  projectDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    AIDLC_PROJECT_DIR: projectDir,
    CLAUDE_PROJECT_DIR: projectDir,
    AIDLC_HARNESS_DIR: ".agent",
    AIDLC_HARNESS_NAME: "antigravity",
  };
}

// 检测项目内是否存在 Codex 投影的 .agents/skills/aidlc/SKILL.md，防止 Antigravity 优先加载导致跨渠道串读
export function detectCodexSkillCollision(projectDir: string): string | null {
  const codexSkillPath = join(projectDir, ".agents", "skills", "aidlc", "SKILL.md");
  if (!existsSync(codexSkillPath)) return null;
  const hasCodexDir = existsSync(join(projectDir, ".codex"));
  const targets = hasCodexDir
    ? "`.codex/` and `.agents/skills/aidlc*`"
    : "`.agents/skills/aidlc*`";
  return (
    "AI-DLC harness conflict detected: `.agents/skills/aidlc/SKILL.md` exists in this workspace. " +
    "Antigravity scans `.agents/` before `.agent/`, so it can load the Codex AI-DLC skill instead of `.agent/skills/aidlc/SKILL.md`. " +
    `Remove ${targets} to stay on the Antigravity harness (keep \`aidlc/\` and \`aidlc.settings*.json\` — all workflow state, artifacts, memory, and audit logs live there).`
  );
}

function runCoreWithStderr(
  hookFile: string,
  stdinText: string,
  projectDir: string,
): { stdout: string; stderr: string; code: number } {
  const executable = process.env.AIDLC_COMPILED_EXECUTABLE;
  const hookName = hookFile.replace(/^aidlc-|\.ts$/g, "");
  const command = executable
    ? [executable, "engine", "hook", hookName]
    : [
        process.execPath,
        join(HOOKS_DIR, "..", "tools", "aidlc.ts"),
        "engine",
        "hook",
        hookName,
      ];
  const r = Bun.spawnSync(command, {
    stdin: Buffer.from(stdinText, "utf-8"),
    stdout: "pipe",
    stderr: "pipe",
    cwd: projectDir,
    env: buildCoreHookEnv(projectDir),
  });
  return {
    stdout: r.stdout?.toString() ?? "",
    stderr: r.stderr?.toString() ?? "",
    code: r.exitCode ?? 0,
  };
}

export function dispatchSubcommand(
  subcommand: string,
  rawStdin: string,
): { stdout: string; exitCode: number } {
  let event: JsonObject = {};
  try {
    event = rawStdin.trim() ? asObject(JSON.parse(rawStdin)) : {};
  } catch {
    if (subcommand === "guards") {
      return {
        stdout: JSON.stringify({
          decision: "deny",
          reason:
            "AIDLC guard input was malformed; the operation was denied because its safety checks could not run.",
        }),
        exitCode: 0,
      };
    }
    return { stdout: "{}", exitCode: 0 };
  }

  const projectDir = resolveCwd(event);

  switch (subcommand) {
    case "session-start": {
      const input = {
        ...buildClaudeInput("SessionStart", event),
        source: asString(event.source) ?? "startup",
      };
      const out = runCoreWithStderr(
        "aidlc-session-start.ts",
        JSON.stringify(input),
        projectDir,
      ).stdout.trim();
      let ctx: string | undefined;
      if (out) {
        try {
          const parsed = asObject(JSON.parse(out));
          const hso = asObject(parsed.hookSpecificOutput);
          ctx =
            asString(hso.additionalContext) ??
            asString(parsed.additionalContext);
        } catch {
          ctx = out;
        }
      }
      const collisionWarning = detectCodexSkillCollision(projectDir);
      const messages = [collisionWarning, ctx].filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      );
      if (messages.length > 0) {
        return { stdout: injectSystemMessage(messages.join("\n\n")), exitCode: 0 };
      }
      return { stdout: "{}", exitCode: 0 };
    }

    case "session-end": {
      const input = {
        ...buildClaudeInput("SessionEnd", event),
        reason: asString(event.reason) ?? "other",
      };
      runCoreWithStderr(
        "aidlc-session-end.ts",
        JSON.stringify(input),
        projectDir,
      );
      clearMintCursor(projectDir, event);
      return { stdout: "{}", exitCode: 0 };
    }

    case "mint": {
      const sessionId = resolveSessionId(event);
      // 已登记的后台子代理会话的启动 Prompt 并非人类发言，绝不铸造 HUMAN_TURN
      if (isRegisteredSubagent(projectDir, sessionId)) {
        return { stdout: "{}", exitCode: 0 };
      }

      const resolved = resolveMintPayload(event);
      // 顺手补登 transcript 中已落盘的 invoke_subagent 子会话映射，防止 PostToolUse 时尚未刷盘
      syncSubagentLaunchesFromTranscript(projectDir, sessionId, resolved.transcriptPath);

      if (!resolved.shouldMint) {
        return { stdout: "{}", exitCode: 0 };
      }
      const sessionKey = resolveMintSessionKey(event, resolved.transcriptPath);
      const cursorPath = mintCursorPath(projectDir, sessionKey);
      const previous = readMintCursor(cursorPath);
      if (isDuplicateMintTurn(previous, resolved)) {
        // 若 PostToolUse 已经提前为本轮 ask_question 铸造并暂存了 additionalContext，
        // 在紧随其后的 PreInvocation 中一次性取出并注入给模型，同时刷新元数据。
        const pendingCtx = previous?.pendingContext;
        const shouldRefreshMeta =
          resolved.turnKey !== null &&
          (pendingCtx !== undefined ||
            (resolved.hasStepAnchor && previous?.hasStepAnchor === false) ||
            (resolved.invocationNum !== null &&
              (typeof previous?.lastInvocationNum !== "number" ||
                resolved.invocationNum > previous.lastInvocationNum)));
        if (shouldRefreshMeta && resolved.turnKey !== null) {
          writeMintCursor(projectDir, cursorPath, {
            version: 1,
            lastTurnKey: resolved.turnKey,
            ...(resolved.source ? { source: resolved.source } : {}),
            hasStepAnchor: resolved.hasStepAnchor,
            promptHash: resolved.promptHash,
            ...(resolved.invocationNum !== null
              ? { lastInvocationNum: resolved.invocationNum }
              : {}),
          });
        }
        if (pendingCtx) {
          return { stdout: injectSystemMessage(pendingCtx), exitCode: 0 };
        }
        return { stdout: "{}", exitCode: 0 };
      }
      const input =
        resolved.kind === "picker"
          ? {
              ...buildClaudeInput("PostToolUse", event),
              tool_name: "AskUserQuestion",
              tool_input: resolved.toolInput ?? {},
              tool_response: resolved.toolResponse ?? { answers: {} },
            }
          : {
              ...buildClaudeInput("UserPromptSubmit", event),
              prompt: resolved.prompt,
            };
      const res = runCoreWithStderr(
        "aidlc-record-human-turn.ts",
        JSON.stringify(input),
        projectDir,
      );
      if (res.code === 0 && resolved.turnKey !== null) {
        writeMintCursor(projectDir, cursorPath, {
          version: 1,
          lastTurnKey: resolved.turnKey,
          ...(resolved.source ? { source: resolved.source } : {}),
          hasStepAnchor: resolved.hasStepAnchor,
          promptHash: resolved.promptHash,
          ...(resolved.invocationNum !== null
            ? { lastInvocationNum: resolved.invocationNum }
            : {}),
        });
      }
      // P1: 将 core hook 返回的 additionalContext（如 --message <id>、stoppedReviewNote 等）回注给模型
      const ctx = extractCoreAdditionalContext(res.stdout);
      if (ctx) {
        return { stdout: injectSystemMessage(ctx), exitCode: 0 };
      }
      return { stdout: "{}", exitCode: 0 };
    }

    case "guards": {
      const inputObj = buildClaudeInput("PreToolUse", event);
      const serialized = JSON.stringify(inputObj);
      const guardFiles = [
        "aidlc-state-transition-guard.ts",
        "aidlc-reviewer-scope.ts",
        "aidlc-review-freeze.ts",
        "aidlc-plan-approval-guard.ts",
      ];
      for (const file of guardFiles) {
        const res = runCoreWithStderr(file, serialized, projectDir);
        if (res.code !== 0) {
          const reason =
            res.code === 2
              ? res.stderr.trim() || "Blocked by AI-DLC guard."
              : `AIDLC guard ${file} failed with exit ${res.code}; the operation was denied because its safety checks could not complete.`;
          return {
            stdout: JSON.stringify({ decision: "deny", reason }),
            exitCode: 0,
          };
        }
        const trimmed = res.stdout.trim();
        if (!trimmed) continue;
        try {
          const parsed = asObject(JSON.parse(trimmed));
          const hso = asObject(parsed.hookSpecificOutput);
          const decision =
            asString(hso.permissionDecision) ?? asString(parsed.decision);
          const reason =
            asString(hso.permissionDecisionReason) ??
            asString(parsed.reason) ??
            "Blocked by AI-DLC guard.";
          if (decision === "deny" || decision === "block") {
            return {
              stdout: JSON.stringify({ decision: "deny", reason }),
              exitCode: 0,
            };
          }
        } catch {
          // Ignore non-JSON advisory output.
        }
      }
      if (inputObj.tool_name === "Task") {
        // P1: 消费 aidlc-deliver-stage-rules.ts 的拒绝信号与 updatedInput 规则包注入
        const deliverRes = runCoreWithStderr(
          "aidlc-deliver-stage-rules.ts",
          serialized,
          projectDir,
        );
        if (deliverRes.code === 2) {
          return {
            stdout: JSON.stringify({
              decision: "deny",
              reason: deliverRes.stderr.trim() || "Blocked by AI-DLC dispatch rules.",
            }),
            exitCode: 0,
          };
        }
        const trimmed = deliverRes.stdout.trim();
        if (trimmed) {
          try {
            const parsed = asObject(JSON.parse(trimmed));
            const hso = asObject(parsed.hookSpecificOutput);
            const updatedInput = asObject(hso.updatedInput);
            const augmentedPrompt = asString(updatedInput.prompt);
            const rawToolArgs = Object.keys(asObject(event.toolCall)).length > 0
              ? asObject(asObject(event.toolCall).args)
              : asObject(event.tool_input);
            const originalPrompt =
              asString(rawToolArgs.Prompt) ?? asString(rawToolArgs.prompt) ?? "";
            if (augmentedPrompt && augmentedPrompt !== originalPrompt) {
              const promptKey = "Prompt" in rawToolArgs ? "Prompt" : "prompt";
              return {
                stdout: JSON.stringify({
                  decision: "allow",
                  overwrite: { [promptKey]: augmentedPrompt },
                }),
                exitCode: 0,
              };
            }
          } catch {
            // 忽略非 JSON 输出，放行原调用
          }
        }
      }
      return {
        stdout: JSON.stringify({ decision: "allow" }),
        exitCode: 0,
      };
    }

    case "audit-and-sensors": {
      const inputObj = buildClaudeInput("PostToolUse", event);
      const serialized = JSON.stringify(inputObj);
      if (inputObj.tool_name === "Write" || inputObj.tool_name === "Edit") {
        runCoreWithStderr(
          "aidlc-write-audit-log.ts",
          serialized,
          projectDir,
        );
        runCoreWithStderr(
          "aidlc-run-sensors.ts",
          serialized,
          projectDir,
        );
      } else if (inputObj.tool_name === "AskUserQuestion") {
        // P0: 若宿主在 PostToolUse 显式提供了 toolResult 或 transcript 已落盘本次 ask_question 回答，
        // 立刻转发给 aidlc-record-human-turn.ts 铸造 HUMAN_TURN，并将 additionalContext 暂存至游标供
        // 紧随其后的 PreInvocation 注入；若结果尚未落盘，则由随后的 PreInvocation 统一补齐。
        const tp = resolveTranscriptPath(event);
        const toolInput = asObject(inputObj.tool_input);
        const rawExplicitResult =
          event.toolResult !== undefined
            ? event.toolResult
            : event.tool_output !== undefined
            ? event.tool_output
            : undefined;
        let pickerTurnKey: string | null = null;
        let pickerToolInput: JsonObject = toolInput;
        let pickerResponse: { answers: Record<string, string> } | null = null;

        if (rawExplicitResult !== undefined) {
          const hasError = asString(event.error) !== undefined;
          pickerResponse = hasError
            ? { answers: {} }
            : parseAskQuestionAnswers(rawExplicitResult, toolInput);
          const stepIdx =
            typeof event.stepIdx === "number" && Number.isInteger(event.stepIdx)
              ? event.stepIdx
              : null;
          const callId = asString(asObject(event.toolCall).id) ?? "";
          pickerTurnKey = sha256Hex(
            JSON.stringify({
              source: "post-tool-picker",
              stepIdx,
              callId,
              answersHash: sha256Hex(JSON.stringify(pickerResponse)),
            }),
          );
        } else if (tp) {
          const latestAsk = readLatestTranscriptAskQuestion(tp);
          const stepIdx =
            typeof event.stepIdx === "number" && Number.isInteger(event.stepIdx)
              ? event.stepIdx
              : null;
          if (
            latestAsk &&
            (stepIdx === null ||
              latestAsk.stepIndex === null ||
              latestAsk.stepIndex >= stepIdx)
          ) {
            pickerTurnKey = latestAsk.turnKey;
            pickerToolInput = latestAsk.toolInput;
            pickerResponse = latestAsk.toolResponse;
          }
        }

        if (pickerResponse !== null && pickerTurnKey !== null) {
          const sessionKey = resolveMintSessionKey(event, tp);
          const cursorPath = mintCursorPath(projectDir, sessionKey);
          const previous = readMintCursor(cursorPath);
          if (previous?.lastTurnKey !== pickerTurnKey) {
            const turnRes = runCoreWithStderr(
              "aidlc-record-human-turn.ts",
              JSON.stringify({
                ...inputObj,
                tool_name: "AskUserQuestion",
                tool_input: pickerToolInput,
                tool_response: pickerResponse,
              }),
              projectDir,
            );
            if (turnRes.code === 0) {
              const ctx = extractCoreAdditionalContext(turnRes.stdout);
              writeMintCursor(projectDir, cursorPath, {
                version: 1,
                lastTurnKey: pickerTurnKey,
                source: "transcript-picker",
                hasStepAnchor: true,
                promptHash: sha256Hex(JSON.stringify(pickerResponse)),
                ...(ctx ? { pendingContext: ctx } : {}),
              });
            }
          }
        }
      } else if (inputObj.tool_name === "Task") {
        // P2: Antigravity 的 invoke_subagent 为异步后台启动，PostToolUse 返回时子代理才刚启动，
        // 不能立即上报 SubagentStop；改为登记子代理会话映射，待子代理自身 Stop 时再上报真实完成。
        const rawToolName =
          asString(asObject(event.toolCall).name) ?? asString(event.tool_name);
        const toolInput = asObject(inputObj.tool_input);
        const isAsyncSubagent =
          rawToolName === "invoke_subagent" || toolInput.run_in_background === true;
        const sub = asString(toolInput.subagent_type);
        const parentSessionId = resolveSessionId(event);

        if (isAsyncSubagent) {
          const rawResultText =
            typeof event.toolResult === "string"
              ? event.toolResult
              : typeof event.tool_output === "string"
              ? event.tool_output
              : event.toolResult !== undefined
              ? JSON.stringify(event.toolResult)
              : event.tool_output !== undefined
              ? JSON.stringify(event.tool_output)
              : "";
          const childSessionId = extractSubagentLaunchFromText(rawResultText);
          if (childSessionId && parentSessionId) {
            registerSubagentLaunch(
              projectDir,
              childSessionId,
              parentSessionId,
              sub ?? "unknown",
            );
          } else {
            const tp = resolveTranscriptPath(event);
            syncSubagentLaunchesFromTranscript(projectDir, parentSessionId, tp);
          }
        } else {
          // 兼容非异步的同步 Task 调用
          const fwd = JSON.stringify({
            hook_event_name: "SubagentStop",
            ...(parentSessionId ? { session_id: parentSessionId } : {}),
            ...(sub ? { agent_type: sub } : {}),
          });
          runCoreWithStderr("aidlc-log-subagent.ts", fwd, projectDir);
        }
      }
      return { stdout: "{}", exitCode: 0 };
    }

    case "runtime-compile": {
      const inputObj = buildClaudeInput("PostToolUse", event);
      if (inputObj.tool_name === "Bash") {
        runCoreWithStderr(
          "aidlc-rebuild-stage-graph.ts",
          JSON.stringify(inputObj),
          projectDir,
        );
      }
      return { stdout: "{}", exitCode: 0 };
    }

    case "validate-state": {
      const inputObj = buildClaudeInput("PreCompact", event);
      runCoreWithStderr(
        "aidlc-validate-state.ts",
        JSON.stringify(inputObj),
        projectDir,
      );
      return { stdout: "{}", exitCode: 0 };
    }

    case "stop": {
      // P2: 若当前 Stop 来自已登记的异步子代理会话，上报真实的 SubagentStop 清理 in-flight 账本
      // 并写入 SUBAGENT_COMPLETED，随后直接放行，不触发主会话的 continue-workflow 续跑。
      const sessionId = resolveSessionId(event);
      const subagentEntry = consumeRegisteredSubagent(projectDir, sessionId);
      if (subagentEntry) {
        const fwd = JSON.stringify({
          hook_event_name: "SubagentStop",
          ...(subagentEntry.parentSessionId
            ? { session_id: subagentEntry.parentSessionId }
            : {}),
          agent_type: subagentEntry.agentType,
          agent_id: subagentEntry.childSessionId,
        });
        runCoreWithStderr("aidlc-log-subagent.ts", fwd, projectDir);
        return {
          stdout: JSON.stringify({ decision: "allow" }),
          exitCode: 0,
        };
      }

      const inputObj = buildClaudeInput("Stop", event);
      const res = runCoreWithStderr(
        "aidlc-continue-workflow.ts",
        JSON.stringify(inputObj),
        projectDir,
      );
      const trimmed = res.stdout.trim();
      if (!trimmed) {
        clearMintCursor(projectDir, event, { onlyWithoutStepAnchor: true });
        return {
          stdout: JSON.stringify({ decision: "allow" }),
          exitCode: 0,
        };
      }
      try {
        const parsed = asObject(JSON.parse(trimmed));
        if (parsed.decision === "block") {
          const reason =
            asString(parsed.reason) ??
            "AI-DLC stage work is still in progress.";
          return {
            stdout: JSON.stringify({ decision: "continue", reason }),
            exitCode: 0,
          };
        }
      } catch {
        // Fall through to allow on unparseable output.
      }
      // 放行结束本轮人类回合时清理无步骤锚点的游标，防止下一轮同文回复（如连续两次 "Approve"）被误判重复
      clearMintCursor(projectDir, event, { onlyWithoutStepAnchor: true });
      return {
        stdout: JSON.stringify({ decision: "allow" }),
        exitCode: 0,
      };
    }

    default:
      return { stdout: "{}", exitCode: 0 };
  }
}

export async function run(
  target: string,
  input: string,
  _extraArgs: string[] = [],
): Promise<number> {
  const { stdout, exitCode } = dispatchSubcommand(target, input);
  if (stdout) process.stdout.write(`${stdout}\n`);
  return exitCode;
}

export function main(argv = process.argv.slice(2)): void {
  const subcommand = argv[0] ?? "";
  let rawStdin = "";
  try {
    rawStdin = readFileSync(0, "utf-8");
  } catch {
    rawStdin = "";
  }
  const { stdout, exitCode } = dispatchSubcommand(subcommand, rawStdin);
  if (stdout) process.stdout.write(`${stdout}\n`);
  process.exit(exitCode);
}

if (import.meta.main) {
  main();
}
