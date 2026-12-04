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
//                                           aidlc-log-subagent.ts)
//   - PostToolUse   -> `runtime-compile`   (aidlc-rebuild-stage-graph.ts)
//   - Stop          -> `stop`              (aidlc-continue-workflow.ts)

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

export function resolveSessionId(event: JsonObject): string | undefined {
  return (
    asString(event.conversationId) ??
    asString(event.conversation_id) ??
    asString(event.session_id)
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
    default:
      return rawName ?? "";
  }
}

export function normalizeToolInput(
  canonicalTool: string,
  rawArgs: JsonObject,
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
    return {
      ...rawArgs,
      subagent_type: subagentType,
      description,
      prompt,
    };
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
  const toolInput = normalizeToolInput(canonicalTool, rawToolArgs);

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

function readFullTranscriptContent(
  transcriptPath: string,
  lineIndex: number,
  expectedStepIndex: number | null,
): string | null {
  try {
    const base = basename(transcriptPath);
    if (base !== "transcript.jsonl") return null;
    const fullPath = join(dirname(transcriptPath), "transcript_full.jsonl");
    if (!existsSync(fullPath)) return null;
    const lines = readFileSync(fullPath, "utf-8").split(/\r?\n/);
    const candidate = lines[lineIndex];
    if (!candidate?.trim()) return null;
    const parsed = asObject(JSON.parse(candidate));
    if (parsed.type !== "USER_INPUT" || typeof parsed.content !== "string") return null;
    if (
      expectedStepIndex !== null &&
      typeof parsed.step_index === "number" &&
      parsed.step_index !== expectedStepIndex
    ) {
      return null;
    }
    return parsed.content;
  } catch {
    return null;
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

function mintCursorPath(projectDir: string, sessionKey: string): string | null {
  if (!sessionKey) return null;
  // 遵守 self-gate：仅在项目已存在 aidlc/ 目录时持久化去重游标，避免污染无关仓库
  if (!existsSync(join(projectDir, "aidlc"))) return null;
  return join(
    projectDir,
    "aidlc",
    ".aidlc-sessions",
    `antigravity-mint-${sha256Hex(sessionKey).slice(0, 16)}.json`,
  );
}

function readLastMintedTurnKey(cursorPath: string | null): string | null {
  if (!cursorPath || !existsSync(cursorPath)) return null;
  try {
    const parsed = asObject(JSON.parse(readFileSync(cursorPath, "utf-8")));
    return parsed.version === 1 && typeof parsed.lastTurnKey === "string"
      ? parsed.lastTurnKey
      : null;
  } catch {
    return null;
  }
}

function writeLastMintedTurnKey(cursorPath: string | null, turnKey: string): void {
  if (!cursorPath) return;
  try {
    mkdirSync(dirname(cursorPath), { recursive: true });
    writeFileSync(
      cursorPath,
      `${JSON.stringify({ version: 1, lastTurnKey: turnKey })}\n`,
      "utf-8",
    );
  } catch {
    // 持久化失败保持 fail-open，绝不阻断人类回合
  }
}

function clearMintCursor(projectDir: string, event: JsonObject): void {
  const sessionKey =
    resolveSessionId(event) ??
    asString(event.transcriptPath) ??
    asString(event.transcript_path) ??
    "";
  const cursorPath = mintCursorPath(projectDir, sessionKey);
  if (!cursorPath) return;
  try {
    rmSync(cursorPath, { force: true });
  } catch {
    // best-effort 清理
  }
}

function resolveMintPayload(event: JsonObject): {
  prompt: string;
  turnKey: string | null;
  shouldMint: boolean;
} {
  const explicitPrompt =
    asString(event.prompt) ??
    asString(event.user_message) ??
    asString(event.message);
  if (explicitPrompt) {
    const prompt = extractUserPromptText(explicitPrompt);
    const invocationNum =
      typeof event.invocationNum === "number" ? event.invocationNum : null;
    // 显式传入 prompt 时默认直接录入；若来自 PreInvocation 续跑（invocationNum > 1），
    // 则生成内容指纹参与去重
    const turnKey =
      invocationNum !== null
        ? sha256Hex(
            JSON.stringify({
              source: "explicit",
              promptHash: sha256Hex(prompt),
            }),
          )
        : null;
    return { prompt, turnKey, shouldMint: prompt.length > 0 };
  }

  const tp = asString(event.transcriptPath) ?? asString(event.transcript_path);
  if (tp) {
    const latest = readLatestTranscriptUserInput(tp);
    if (latest) {
      return {
        prompt: latest.prompt,
        turnKey: latest.turnKey,
        shouldMint: latest.prompt.length > 0,
      };
    }
  }

  const lastUserInput = asString(event.lastUserInput);
  if (lastUserInput) {
    const prompt = extractUserPromptText(lastUserInput);
    const turnKey = sha256Hex(
      JSON.stringify({
        source: "lastUserInput",
        promptHash: sha256Hex(prompt),
      }),
    );
    return { prompt, turnKey, shouldMint: prompt.length > 0 };
  }

  return { prompt: "", turnKey: null, shouldMint: false };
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
      const resolved = resolveMintPayload(event);
      if (!resolved.shouldMint) {
        return { stdout: "{}", exitCode: 0 };
      }
      const sessionKey =
        resolveSessionId(event) ??
        asString(event.transcriptPath) ??
        asString(event.transcript_path) ??
        "";
      const cursorPath = mintCursorPath(projectDir, sessionKey);
      if (
        resolved.turnKey !== null &&
        readLastMintedTurnKey(cursorPath) === resolved.turnKey
      ) {
        // 同一次人类发言在工具调用返回或 Stop 续跑触发的 PreInvocation 中不重复录入
        return { stdout: "{}", exitCode: 0 };
      }
      const input = {
        ...buildClaudeInput("UserPromptSubmit", event),
        prompt: resolved.prompt,
      };
      const res = runCoreWithStderr(
        "aidlc-record-human-turn.ts",
        JSON.stringify(input),
        projectDir,
      );
      if (res.code === 0 && resolved.turnKey !== null) {
        writeLastMintedTurnKey(cursorPath, resolved.turnKey);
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
        runCoreWithStderr(
          "aidlc-deliver-stage-rules.ts",
          serialized,
          projectDir,
        );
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
      } else if (inputObj.tool_name === "Task") {
        const toolInput = asObject(inputObj.tool_input);
        const sub = asString(toolInput.subagent_type);
        const fwd = JSON.stringify({
          hook_event_name: "SubagentStop",
          ...(sub ? { agent_type: sub } : {}),
        });
        runCoreWithStderr("aidlc-log-subagent.ts", fwd, projectDir);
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
      const inputObj = buildClaudeInput("Stop", event);
      const res = runCoreWithStderr(
        "aidlc-continue-workflow.ts",
        JSON.stringify(inputObj),
        projectDir,
      );
      const trimmed = res.stdout.trim();
      if (!trimmed) {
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
