import { describe, expect, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(30_000);
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildClaudeInput,
  buildCoreHookEnv,
  detectCodexSkillCollision,
  extractSubagentLaunchFromText,
  extractUserPromptText,
  isDuplicateMintTurn,
  mintCursorPath,
  normalizeAskQuestionInput,
  normalizeToolName,
  parseAskQuestionAnswers,
  readLatestTranscriptAskQuestion,
  readLatestTranscriptUserInput,
  resolveCwd,
  resolveMintPayload,
  resolveMintSessionKey,
  resolveSessionId,
  resolveTranscriptPath,
  subagentRegistryPath,
} from "../../harness/antigravity/hooks/aidlc-antigravity-adapter.ts";
import { discoverableRuntimeHarness } from "../../core/tools/aidlc-runtime-paths.ts";
import { writeSessionBinding } from "../../core/tools/aidlc-lib.ts";
import {
  createOrchestrationTestProject,
  cleanupTestProject,
  FIXTURES_DIR,
  resetAidlcEnv,
  seededRecordDir,
  seedStateFile,
} from "../harness/fixtures.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const DIST_ANTIGRAVITY_ROOT = join(REPO_ROOT, "dist", "antigravity");
const DIST_ANTIGRAVITY_ADAPTER = join(
  DIST_ANTIGRAVITY_ROOT,
  ".agent",
  "hooks",
  "aidlc-antigravity-adapter.ts",
);
const DIST_ANTIGRAVITY_CLI = join(
  DIST_ANTIGRAVITY_ROOT,
  ".agent",
  "tools",
  "aidlc.ts",
);

function buildIsolatedHookEnv(
  proj: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AIDLC_PROJECT_DIR: proj,
    CLAUDE_PROJECT_DIR: proj,
    AIDLC_UNATTENDED: "0",
  };
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.ANTIGRAVITY_APP_DATA_DIR;
  delete env.AIDLC_COMPILED_EXECUTABLE;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function countAuditHumanTurns(recordDir: string): number {
  const auditDir = join(recordDir, "audit");
  if (!existsSync(auditDir)) return 0;
  let total = 0;
  for (const file of readdirSync(auditDir)) {
    if (!file.endsWith(".md")) continue;
    const text = readFileSync(join(auditDir, file), "utf-8");
    const matches = text.match(/\*\*Event\*\*:\s*HUMAN_TURN\b/g);
    if (matches) total += matches.length;
  }
  return total;
}

describe("Antigravity hook cwd resolution", () => {
  test("prefers the configured project directory over an attachment cwd", () => {
    const root = mkdtempSync(join(tmpdir(), "aidlc-antigravity-cwd-"));
    const project = join(root, "project");
    const attachment = join(root, "attachments", "session");
    mkdirSync(join(project, "aidlc"), { recursive: true });
    mkdirSync(attachment, { recursive: true });

    const previousProject = process.env.AIDLC_PROJECT_DIR;
    const previousClaudeProject = process.env.CLAUDE_PROJECT_DIR;
    process.env.AIDLC_PROJECT_DIR = project;
    delete process.env.CLAUDE_PROJECT_DIR;

    try {
      expect(resolveCwd({ cwd: attachment })).toBe(project);
    } finally {
      if (previousProject === undefined) delete process.env.AIDLC_PROJECT_DIR;
      else process.env.AIDLC_PROJECT_DIR = previousProject;
      if (previousClaudeProject === undefined) delete process.env.CLAUDE_PROJECT_DIR;
      else process.env.CLAUDE_PROJECT_DIR = previousClaudeProject;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Antigravity prompt extraction & transcript reading", () => {
  test("strips T3 Code wrapper tags and keeps only the inner user_request text", () => {
    const wrapped = [
      "<USER_REQUEST>",
      "<t3_code_instructions>",
      "## T3 Code interaction mode: Default",
      "A long host instruction block mentioning <user_request> as an example.",
      "x".repeat(4096),
      "</t3_code_instructions>",
      "",
      "<user_request>",
      "查看当前 AI-DLC 任务开发进度",
      "</user_request><runtime_info>Running in T3 Code</runtime_info>",
      "",
      "<workspace_folders>",
      "- D:\\repo",
      "</workspace_folders>",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-03T14:51:33+08:00.",
      "</ADDITIONAL_METADATA>",
    ].join("\n");

    expect(extractUserPromptText(wrapped)).toBe("查看当前 AI-DLC 任务开发进度");
  });

  test("preserves plain user text without host wrappers", () => {
    expect(extractUserPromptText("继续执行下一步")).toBe("继续执行下一步");
    expect(extractUserPromptText("<USER_REQUEST>\nApprove plan\n</USER_REQUEST>")).toBe("Approve plan");
  });

  test("reads latest USER_INPUT from transcript, resolves transcript_full.jsonl on truncation, and distinguishes new turns", () => {
    const dir = mkdtempSync(join(tmpdir(), "aidlc-antigravity-transcript-"));
    try {
      const compactPath = join(dir, "transcript.jsonl");
      const fullPath = join(dir, "transcript_full.jsonl");
      const fullContent = [
        "<USER_REQUEST>",
        "<t3_code_instructions>host boilerplate</t3_code_instructions>",
        "<user_request>第一条真实用户输入</user_request>",
        "</USER_REQUEST>",
      ].join("\n");
      writeFileSync(
        compactPath,
        `${JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-03T06:51:33Z",
          content: "<USER_REQUEST>\n<truncated 100 bytes>\n</USER_REQUEST>",
          truncated_fields: ["content"],
        })}\n${JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "thinking...",
        })}\n`,
        "utf-8",
      );
      writeFileSync(
        fullPath,
        `${JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-03T06:51:33Z",
          content: fullContent,
        })}\n${JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "thinking...",
        })}\n`,
        "utf-8",
      );

      const first = readLatestTranscriptUserInput(compactPath);
      expect(first?.prompt).toBe("第一条真实用户输入");
      expect(first?.stepIndex).toBe(0);

      // 再次读取同一轮 transcript，turnKey 必须保持一致（触发去重）
      const repeat = readLatestTranscriptUserInput(compactPath);
      expect(repeat?.turnKey).toBe(first?.turnKey);

      // 用户发送完全相同文本的新一轮输入，step_index 变化后 turnKey 必须不同
      appendFileSync(
        compactPath,
        `${JSON.stringify({
          step_index: 2,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-03T06:52:00Z",
          content: "<USER_REQUEST>\n<user_request>第一条真实用户输入</user_request>\n</USER_REQUEST>",
        })}\n`,
        "utf-8",
      );
      const second = readLatestTranscriptUserInput(compactPath);
      expect(second?.prompt).toBe("第一条真实用户输入");
      expect(second?.stepIndex).toBe(2);
      expect(second?.turnKey).not.toBe(first?.turnKey);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("maps Stop continuationActive to stop_hook_active and omits incompatible transcript_path", () => {
    const input = buildClaudeInput("Stop", {
      cwd: tmpdir(),
      conversationId: "01995000-7a11-7000-8000-00000000a001",
      transcriptPath: "/tmp/transcript.jsonl",
      continuationActive: true,
    });
    expect(input.stop_hook_active).toBe(true);
    expect("transcript_path" in input).toBe(false);
  });
  test("resolves sessionId, transcriptPath, and sessionKey with env fallbacks", () => {
    const appDir = mkdtempSync(join(tmpdir(), "aidlc-ag-appdata-"));
    const sid = "01995000-7a11-7000-8000-00000000a010";
    try {
      const logsDir = join(appDir, "brain", sid, ".system_generated", "logs");
      mkdirSync(logsDir, { recursive: true });
      const fullPath = join(logsDir, "transcript_full.jsonl");
      writeFileSync(
        fullPath,
        `${JSON.stringify({
          step_index: 3,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-04T05:12:59Z",
          content: "<USER_REQUEST>\n你再查查吧\n</USER_REQUEST>",
        })}\n`,
        "utf-8",
      );

      // 缺少 event.conversationId 时回退 ANTIGRAVITY_CONVERSATION_ID，并自动定位 transcript_full.jsonl
      const env = {
        ANTIGRAVITY_CONVERSATION_ID: sid,
        ANTIGRAVITY_APP_DATA_DIR: appDir,
      };
      expect(resolveSessionId({}, env)).toBe(sid);
      expect(resolveTranscriptPath({}, env)).toBe(fullPath);

      const resolved = resolveMintPayload({ prompt: "你再查查吧" }, env);
      expect(resolved.shouldMint).toBe(true);
      expect(resolved.source).toBe("transcript");
      expect(resolved.hasStepAnchor).toBe(true);
      expect(resolved.turnKey).not.toBeNull();
      expect(resolveMintSessionKey({}, resolved.transcriptPath, env)).toBe(sid);

      // 无 conversationId、无 env、无 transcriptPath 时仍返回稳定的 default sessionKey 与非空 turnKey
      const bare = resolveMintPayload({ prompt: "Approve" }, {});
      expect(bare.shouldMint).toBe(true);
      expect(bare.source).toBe("explicit");
      expect(bare.hasStepAnchor).toBe(false);
      expect(bare.turnKey).not.toBeNull();
      expect(resolveMintSessionKey({}, null, {})).toBe("default");

      // 无步骤锚点游标在 invocationNum 回绕时判定为新回合，不误吞同文回复
      expect(
        isDuplicateMintTurn(
          {
            version: 1,
            lastTurnKey: bare.turnKey ?? "",
            source: "explicit",
            hasStepAnchor: false,
            promptHash: bare.promptHash,
            lastInvocationNum: 3,
          },
          { ...bare, invocationNum: 1 },
        ),
      ).toBe(false);
    } finally {
      rmSync(appDir, { recursive: true, force: true });
    }
  });
});

describe("Antigravity adapter mint deduplication (end-to-end)", () => {
  test("records only one HUMAN_TURN per transcript USER_INPUT across repeated PreInvocation hooks interleaved with engine calls", () => {
    expect(existsSync(DIST_ANTIGRAVITY_ADAPTER)).toBe(true);
    resetAidlcEnv();
    const proj = createOrchestrationTestProject();
    const transcriptDir = mkdtempSync(join(tmpdir(), "aidlc-ag-e2e-"));
    const sessionId = "01995000-7a11-7000-8000-00000000a002";
    try {
      seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
      writeSessionBinding(proj, sessionId, "default", basename(seededRecordDir(proj)), "create");
      const transcriptPath = join(transcriptDir, "transcript_full.jsonl");
      const t3Wrapped = [
        "<USER_REQUEST>",
        "<t3_code_instructions>",
        "## T3 Code Instructions",
        "boilerplate ".repeat(500),
        "</t3_code_instructions>",
        "<user_request>报告当前任务进度</user_request>",
        "<runtime_info>T3 Code runtime</runtime_info>",
        "</USER_REQUEST>",
      ].join("\n");
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-03T06:51:33Z",
          content: t3Wrapped,
        })}\n`,
        "utf-8",
      );

      const env = buildIsolatedHookEnv(proj);
      const invokeMint = (invocationNum: number) =>
        spawnSync(process.execPath, [DIST_ANTIGRAVITY_ADAPTER, "mint"], {
          cwd: proj,
          input: JSON.stringify({
            conversationId: sessionId,
            cwd: proj,
            transcriptPath,
            invocationNum,
            lastUserInput: t3Wrapped,
          }),
          env,
          encoding: "utf-8",
        });

      const invokeGuards = () =>
        spawnSync(process.execPath, [DIST_ANTIGRAVITY_ADAPTER, "guards"], {
          cwd: proj,
          input: JSON.stringify({
            conversationId: sessionId,
            cwd: proj,
            toolCall: { name: "read_file", args: { Path: join(proj, "README.md") } },
          }),
          env,
          encoding: "utf-8",
        });

      const cursorPath = mintCursorPath(proj, sessionId);
      expect(cursorPath).not.toBeNull();
      expect(cursorPath).toContain(join("aidlc", ".aidlc-engine", "sessions"));

      // 模拟第 1 次 PreInvocation -> 工具调用（触发引擎 ensureWorkspaceEngineFolder）-> 后续 PreInvocation
      expect(invokeMint(1).status).toBe(0);
      expect(cursorPath ? existsSync(cursorPath) : false).toBe(true);
      expect(existsSync(join(proj, "aidlc", ".aidlc-sessions"))).toBe(false);

      const humanTurnFile = join(seededRecordDir(proj), ".aidlc-engine", "human-turn");
      const firstHumanTurnMtime = existsSync(humanTurnFile)
        ? statSync(humanTurnFile).mtimeMs
        : null;

      // 夹杂多次工具调用与 PreInvocation 重入，游标绝不能被搬走，HUMAN_TURN 绝不能重复录入
      for (const n of [2, 3]) {
        expect(invokeGuards().status).toBe(0);
        const res = invokeMint(n);
        expect(res.status, res.stderr).toBe(0);
      }

      expect(cursorPath ? existsSync(cursorPath) : false).toBe(true);
      if (firstHumanTurnMtime !== null) {
        expect(statSync(humanTurnFile).mtimeMs).toBe(firstHumanTurnMtime);
      }

      const gateWordsPath = join(
        seededRecordDir(proj),
        ".aidlc-engine",
        "gate-words",
        `${sessionId}.json`,
      );
      const gateWords = JSON.parse(readFileSync(gateWordsPath, "utf-8")) as {
        messages: Array<{ text: string }>;
      };
      expect(gateWords.messages).toHaveLength(1);
      expect(gateWords.messages[0]?.text).toBe("报告当前任务进度");
      expect(countAuditHumanTurns(seededRecordDir(proj))).toBe(1);

      // 追加用户的新一轮完全相同文案（如连续两次 Approve），step_index 变更后应正常录入第 2 条
      appendFileSync(
        transcriptPath,
        `${JSON.stringify({
          step_index: 5,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-03T06:53:00Z",
          content: t3Wrapped,
        })}\n`,
        "utf-8",
      );
      const nextRes = invokeMint(4);
      expect(nextRes.status, nextRes.stderr).toBe(0);

      const updatedGateWords = JSON.parse(readFileSync(gateWordsPath, "utf-8")) as {
        messages: Array<{ text: string }>;
      };
      expect(updatedGateWords.messages).toHaveLength(2);
      expect(updatedGateWords.messages[1]?.text).toBe("报告当前任务进度");
      expect(countAuditHumanTurns(seededRecordDir(proj))).toBe(2);
    } finally {
      cleanupTestProject(proj);
      rmSync(transcriptDir, { recursive: true, force: true });
    }
  });

  test("deduplicates explicitPrompt without invocationNum or conversationId, and allows repeated identical text on next turn after Stop(allow)", () => {
    expect(existsSync(DIST_ANTIGRAVITY_ADAPTER)).toBe(true);
    resetAidlcEnv();
    const proj = createOrchestrationTestProject();
    const envSessionId = "01995000-7a11-7000-8000-00000000a009";
    try {
      seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
      writeSessionBinding(proj, envSessionId, "default", basename(seededRecordDir(proj)), "create");

      // 场景 1：event 不含 conversationId 与 invocationNum，仅凭 ANTIGRAVITY_CONVERSATION_ID 兜底
      const envWithSid = buildIsolatedHookEnv(proj, {
        ANTIGRAVITY_CONVERSATION_ID: envSessionId,
      });
      const invokeExplicit = (payload: Record<string, unknown>, env: NodeJS.ProcessEnv) =>
        spawnSync(process.execPath, [DIST_ANTIGRAVITY_ADAPTER, "mint"], {
          cwd: proj,
          input: JSON.stringify({ cwd: proj, ...payload }),
          env,
          encoding: "utf-8",
        });

      for (let i = 0; i < 3; i++) {
        const res = invokeExplicit({ prompt: "Approve" }, envWithSid);
        expect(res.status, res.stderr).toBe(0);
      }

      const cursorPath = mintCursorPath(proj, envSessionId);
      expect(cursorPath ? existsSync(cursorPath) : false).toBe(true);

      const gateWordsPath = join(
        seededRecordDir(proj),
        ".aidlc-engine",
        "gate-words",
        `${envSessionId}.json`,
      );
      const afterFirstTurn = JSON.parse(readFileSync(gateWordsPath, "utf-8")) as {
        messages: Array<{ text: string }>;
      };
      expect(afterFirstTurn.messages).toHaveLength(1);
      expect(afterFirstTurn.messages[0]?.text).toBe("Approve");
      expect(countAuditHumanTurns(seededRecordDir(proj))).toBe(1);

      // 模拟本轮结束：Stop hook 返回 allow（使用 continuationActive=true 确保放行），应清理无步骤锚点游标
      const stopRes = spawnSync(process.execPath, [DIST_ANTIGRAVITY_ADAPTER, "stop"], {
        cwd: proj,
        input: JSON.stringify({ cwd: proj, continuationActive: true }),
        env: envWithSid,
        encoding: "utf-8",
      });
      expect(stopRes.status, stopRes.stderr).toBe(0);
      expect(JSON.parse(stopRes.stdout.trim())).toEqual({ decision: "allow" });
      expect(cursorPath ? existsSync(cursorPath) : true).toBe(false);

      // 下一轮用户再次输入完全相同的 "Approve"，必须正常录入第 2 次，不能被误吞
      const secondTurnRes = invokeExplicit({ prompt: "Approve" }, envWithSid);
      expect(secondTurnRes.status, secondTurnRes.stderr).toBe(0);
      const afterSecondTurn = JSON.parse(readFileSync(gateWordsPath, "utf-8")) as {
        messages: Array<{ text: string }>;
      };
      expect(afterSecondTurn.messages).toHaveLength(2);
      expect(afterSecondTurn.messages[1]?.text).toBe("Approve");
      expect(countAuditHumanTurns(seededRecordDir(proj))).toBe(2);

      // 场景 2：完全不含 conversationId 且不含 ANTIGRAVITY_CONVERSATION_ID，仍写入 default 游标去重
      const envNoSid = buildIsolatedHookEnv(proj);
      const defaultCursorPath = mintCursorPath(proj, "default");
      expect(invokeExplicit({ prompt: "继续" }, envNoSid).status).toBe(0);
      expect(defaultCursorPath ? existsSync(defaultCursorPath) : false).toBe(true);
      const beforeDupAudit = countAuditHumanTurns(seededRecordDir(proj));
      expect(invokeExplicit({ prompt: "继续" }, envNoSid).status).toBe(0);
      expect(countAuditHumanTurns(seededRecordDir(proj))).toBe(beforeDupAudit);

      // 场景 3：含 invocationNum（无 transcriptPath）时，1 -> 2 -> 3 仅录 1 次；回绕至 1 视为新一轮同文回复正常录入
      const invSid = "01995000-7a11-7000-8000-00000000a012";
      writeSessionBinding(proj, invSid, "default", basename(seededRecordDir(proj)), "create");
      const envInv = buildIsolatedHookEnv(proj);
      for (const n of [1, 2, 3]) {
        const res = invokeExplicit(
          { conversationId: invSid, prompt: "Approve", invocationNum: n },
          envInv,
        );
        expect(res.status, res.stderr).toBe(0);
      }
      const invGateWordsPath = join(
        seededRecordDir(proj),
        ".aidlc-engine",
        "gate-words",
        `${invSid}.json`,
      );
      const invFirst = JSON.parse(readFileSync(invGateWordsPath, "utf-8")) as {
        messages: Array<{ text: string }>;
      };
      expect(invFirst.messages).toHaveLength(1);
      // 新一轮相同文本 "Approve" 回到 invocationNum=1，即使未经 Stop(allow) 也能正常录入第 2 条
      const invNextRes = invokeExplicit(
        { conversationId: invSid, prompt: "Approve", invocationNum: 1 },
        envInv,
      );
      expect(invNextRes.status, invNextRes.stderr).toBe(0);
      const invSecond = JSON.parse(readFileSync(invGateWordsPath, "utf-8")) as {
        messages: Array<{ text: string }>;
      };
      expect(invSecond.messages).toHaveLength(2);
    } finally {
      cleanupTestProject(proj);
    }
  });

  test("advances chunked load-steering (parts >= 2) with blank [Answer]: questions file across tool-call PreInvocation loops", () => {
    expect(existsSync(DIST_ANTIGRAVITY_ADAPTER)).toBe(true);
    expect(existsSync(DIST_ANTIGRAVITY_CLI)).toBe(true);
    resetAidlcEnv();
    const proj = createOrchestrationTestProject();
    const transcriptDir = mkdtempSync(join(tmpdir(), "aidlc-ag-chunked-"));
    const sessionId = "01995000-7a11-7000-8000-00000000a011";
    try {
      // 安装完整的 Antigravity harness (.agent) 到测试项目，确保 orchestrate 与 adapter 共用同一目录结构
      cpSync(join(DIST_ANTIGRAVITY_ROOT, ".agent"), join(proj, ".agent"), { recursive: true });
      seedStateFile(proj, join(FIXTURES_DIR, "state-brownfield-feature.md"));
      const recordDir = seededRecordDir(proj);
      writeSessionBinding(proj, sessionId, "default", basename(recordDir), "create");

      // 在当前阶段目录写入带空白 [Answer]: 的问题文件，触发 withKeptReplies() 并将 kept_replies 编入 directiveHash
      const reqDir = join(recordDir, "inception", "requirements-analysis");
      mkdirSync(reqDir, { recursive: true });
      writeFileSync(
        join(reqDir, "requirements-analysis-questions.md"),
        [
          "# Requirements Analysis Questions",
          "",
          "## Question 1",
          "Which storage backend should we use?",
          "",
          "A) SQLite",
          "B) PostgreSQL",
          "",
          "[Answer]: ",
          "",
        ].join("\n"),
        "utf-8",
      );

      // 注入足够大的团队记忆规则使 requirements-analysis 的规则包拆分为至少 2 片 load-steering
      const memoryDir = join(proj, "aidlc", "spaces", "default", "memory");
      mkdirSync(memoryDir, { recursive: true });
      const bigRuleBody = Array.from(
        { length: 280 },
        (_, i) => `- Rule ${i + 1}: Enforce strict validation and deterministic audit logging across module boundary ${i + 1}.`,
      ).join("\n");
      writeFileSync(
        join(memoryDir, "team.md"),
        `# Team Memory\n\n${bigRuleBody}\n`,
        "utf-8",
      );

      // 将 .agent/tools/data/harness.json 的 directiveLimit 收紧到 18000 字节以确保稳定产出 parts >= 2
      const harnessJsonPath = join(proj, ".agent", "tools", "data", "harness.json");
      const harnessMeta = JSON.parse(readFileSync(harnessJsonPath, "utf-8")) as Record<string, unknown>;
      harnessMeta.directiveLimit = { bytes: 18_000, reason: "test-chunked-steering" };
      writeFileSync(harnessJsonPath, `${JSON.stringify(harnessMeta, null, 2)}\n`, "utf-8");

      const transcriptPath = join(transcriptDir, "transcript_full.jsonl");
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({
          step_index: 10,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-04T05:12:59Z",
          content: "<USER_REQUEST>\n你再查查吧\n</USER_REQUEST>",
        })}\n`,
        "utf-8",
      );

      const env = buildIsolatedHookEnv(proj, {
        ANTIGRAVITY_AGENT: "1",
        ANTIGRAVITY_CONVERSATION_ID: sessionId,
        AIDLC_SESSION_ID: sessionId,
        AIDLC_HARNESS_DIR: ".agent",
        AIDLC_HARNESS_NAME: "antigravity",
      });

      const runMint = (invocationNum: number) => {
        const res = spawnSync(
          process.execPath,
          [join(proj, ".agent", "hooks", "aidlc-antigravity-adapter.ts"), "mint"],
          {
            cwd: proj,
            input: JSON.stringify({
              conversationId: sessionId,
              cwd: proj,
              transcriptPath,
              invocationNum,
              lastUserInput: "你再查查吧",
            }),
            env,
            encoding: "utf-8",
          },
        );
        expect(res.status, res.stderr).toBe(0);
      };

      const runOrchestrate = (args: string[]) => {
        const res = spawnSync(
          process.execPath,
          [join(proj, ".agent", "tools", "aidlc.ts"), "engine", "orchestrate", ...args],
          {
            cwd: proj,
            env,
            encoding: "utf-8",
          },
        );
        expect(res.status, res.stderr).toBe(0);
        return JSON.parse(res.stdout.trim()) as {
          kind: string;
          stage?: string;
          part?: number;
          parts?: number;
          receipt?: string;
        };
      };

      // 第 1 次人类发言触发 PreInvocation -> 随后执行 orchestrate next
      runMint(1);
      const humanTurnFile = join(recordDir, ".aidlc-engine", "human-turn");
      expect(existsSync(humanTurnFile)).toBe(true);
      const initialHumanTurnMtime = statSync(humanTurnFile).mtimeMs;

      let directive = runOrchestrate(["next"]);
      expect(directive.kind).toBe("load-steering");
      expect(directive.part).toBe(1);
      expect((directive.parts ?? 0) >= 2).toBe(true);
      expect(typeof directive.receipt).toBe("string");

      const totalParts = directive.parts ?? 2;
      let invocationNum = 2;
      for (let expectedPart = 2; expectedPart <= totalParts; expectedPart++) {
        // 每次工具调用返回都会再次触发 PreInvocation (mint)
        runMint(invocationNum++);
        directive = runOrchestrate(["continue", directive.receipt ?? ""]);
        expect(directive.kind).toBe("load-steering");
        expect(directive.part).toBe(expectedPart);
        expect(directive.parts).toBe(totalParts);
        expect(typeof directive.receipt).toBe("string");
      }

      // 最后一片 continue 后应顺利进入 run-stage，绝不回退 part 1
      runMint(invocationNum++);
      directive = runOrchestrate(["continue", directive.receipt ?? ""]);
      expect(directive.kind).toBe("run-stage");

      // 整个工具回环中仅录入了 1 次 HUMAN_TURN，且 human-turn 标记文件未被反复刷新
      const gateWordsPath = join(recordDir, ".aidlc-engine", "gate-words", `${sessionId}.json`);
      const gateWords = JSON.parse(readFileSync(gateWordsPath, "utf-8")) as {
        messages: Array<{ text: string }>;
      };
      expect(gateWords.messages).toHaveLength(1);
      expect(gateWords.messages[0]?.text).toBe("你再查查吧");
      expect(countAuditHumanTurns(recordDir)).toBe(1);
      expect(statSync(humanTurnFile).mtimeMs).toBe(initialHumanTurnMtime);
    } finally {
      cleanupTestProject(proj);
      rmSync(transcriptDir, { recursive: true, force: true });
    }
  });
});

describe("Antigravity multi-harness isolation and Codex skill collision detection", () => {
  test("discovers .agent over .codex when Antigravity hostShell env marks are present", () => {
    const antigravityHarnessJson = join(
      REPO_ROOT,
      "dist",
      "antigravity",
      ".agent",
      "tools",
      "data",
      "harness.json",
    );
    const codexHarnessJson = join(
      REPO_ROOT,
      "dist",
      "codex",
      ".codex",
      "tools",
      "data",
      "harness.json",
    );
    expect(existsSync(antigravityHarnessJson)).toBe(true);
    expect(existsSync(codexHarnessJson)).toBe(true);

    const parsed = JSON.parse(readFileSync(antigravityHarnessJson, "utf-8")) as {
      hostShell?: { env?: string[] };
    };
    expect(parsed.hostShell?.env).toEqual([
      "ANTIGRAVITY_AGENT",
      "ANTIGRAVITY_CONVERSATION_ID",
    ]);

    const proj = mkdtempSync(join(tmpdir(), "aidlc-ag-coexist-"));
    try {
      mkdirSync(join(proj, ".agent", "tools", "data"), { recursive: true });
      mkdirSync(join(proj, ".codex", "tools", "data"), { recursive: true });
      writeFileSync(
        join(proj, ".agent", "tools", "data", "harness.json"),
        readFileSync(antigravityHarnessJson, "utf-8"),
      );
      writeFileSync(
        join(proj, ".codex", "tools", "data", "harness.json"),
        readFileSync(codexHarnessJson, "utf-8"),
      );

      // Antigravity 宿主环境下必须精确命中 .agent，不能回退猜测 .codex
      expect(
        discoverableRuntimeHarness(proj, { ANTIGRAVITY_AGENT: "1" }),
      ).toEqual({ harnessDir: ".agent", guessed: false });
      expect(
        discoverableRuntimeHarness(proj, {
          ANTIGRAVITY_CONVERSATION_ID: "01995000-7a11-7000-8000-00000000a003",
        }),
      ).toEqual({ harnessDir: ".agent", guessed: false });

      // Codex 宿主环境下仍精确命中 .codex，互不干扰
      expect(
        discoverableRuntimeHarness(proj, { CODEX_THREAD_ID: "01995000-7a11-7000-8000-00000000c001" }),
      ).toEqual({ harnessDir: ".codex", guessed: false });
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });

  test("pins AIDLC_HARNESS_DIR and AIDLC_HARNESS_NAME in core hook child env", () => {
    const env = buildCoreHookEnv("/tmp/sample-project", {
      PATH: "/usr/bin",
      AIDLC_HARNESS_DIR: ".codex",
      AIDLC_HARNESS_NAME: "codex",
    });
    expect(env.AIDLC_PROJECT_DIR).toBe("/tmp/sample-project");
    expect(env.CLAUDE_PROJECT_DIR).toBe("/tmp/sample-project");
    expect(env.AIDLC_HARNESS_DIR).toBe(".agent");
    expect(env.AIDLC_HARNESS_NAME).toBe("antigravity");
  });

  test("warns on session-start only when .agents/skills/aidlc/SKILL.md collides with .agent", () => {
    expect(existsSync(DIST_ANTIGRAVITY_ADAPTER)).toBe(true);
    const proj = mkdtempSync(join(tmpdir(), "aidlc-ag-collision-"));
    try {
      // 用户自定义的其它 .agents/skills 技能不应触发误报
      mkdirSync(join(proj, ".agents", "skills", "custom-team-skill"), { recursive: true });
      writeFileSync(
        join(proj, ".agents", "skills", "custom-team-skill", "SKILL.md"),
        "---\nname: custom-team-skill\n---\n",
      );
      expect(detectCodexSkillCollision(proj)).toBeNull();

      // 存在 Codex 投影的 .agents/skills/aidlc/SKILL.md 时触发碰撞提示
      mkdirSync(join(proj, ".agents", "skills", "aidlc"), { recursive: true });
      mkdirSync(join(proj, ".codex"), { recursive: true });
      writeFileSync(
        join(proj, ".agents", "skills", "aidlc", "SKILL.md"),
        "---\nname: aidlc\n---\n# AI-DLC (Codex CLI harness)\n",
      );
      const warning = detectCodexSkillCollision(proj);
      expect(warning).not.toBeNull();
      expect(warning).toContain(".agents/skills/aidlc/SKILL.md");
      expect(warning).toContain(".codex/");
      expect(warning).toContain("aidlc/");

      const res = spawnSync(process.execPath, [DIST_ANTIGRAVITY_ADAPTER, "session-start"], {
        cwd: proj,
        input: JSON.stringify({
          conversationId: "01995000-7a11-7000-8000-00000000a004",
          cwd: proj,
          source: "startup",
        }),
        env: {
          ...process.env,
          AIDLC_PROJECT_DIR: proj,
          CLAUDE_PROJECT_DIR: proj,
        },
        encoding: "utf-8",
      });
      expect(res.status, res.stderr).toBe(0);
      const output = JSON.parse(res.stdout.trim()) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      const injected = output.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
      expect(injected).toContain(".agents/skills/aidlc/SKILL.md");
      expect(injected).toContain("keep `aidlc/`");
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });
});

function readAllAuditText(recordDir: string): string {
  const auditDir = join(recordDir, "audit");
  if (!existsSync(auditDir)) return "";
  let combined = "";
  for (const file of readdirSync(auditDir)) {
    if (!file.endsWith(".md")) continue;
    combined += `${readFileSync(join(auditDir, file), "utf-8")}\n`;
  }
  return combined;
}

describe("Antigravity P0/P1/P2: ask_question picker mint, context injection, dispatch overwrite, and async subagent lifecycle", () => {
  test("normalizes ask_question / search_web names, parses JSON-encoded questions and A1/A2 multiline answers", () => {
    expect(normalizeToolName("ask_question")).toBe("AskUserQuestion");
    expect(normalizeToolName("search_web")).toBe("WebSearch");

    const normalized = normalizeAskQuestionInput({
      questions: JSON.stringify([
        {
          question: "本次希望如何执行扫描？",
          is_multi_select: false,
          options: ["(Recommended) Focused scan", "Full rescan"],
        },
        {
          question: "需要包含哪些附加模块？",
          is_multi_select: true,
          options: ["A", "B"],
        },
      ]),
    });
    expect(Array.isArray(normalized.questions)).toBe(true);
    const qs = normalized.questions as Array<{
      question: string;
      multiSelect?: boolean;
      options?: string[];
    }>;
    expect(qs).toHaveLength(2);
    expect(qs[0]?.multiSelect).toBe(false);
    expect(qs[1]?.multiSelect).toBe(true);

    const parsed = parseAskQuestionAnswers(
      [
        "Created At: 2026-12-09T11:20:08+08:00",
        "Completed At: 2026-12-09T11:21:12+08:00",
        "Duration: 53s",
        "A1: (Recommended) Focused scan",
        "A2: A",
        "补充说明第二行",
      ].join("\n"),
      normalized,
    );
    expect(parsed.answers).toEqual({
      "本次希望如何执行扫描？": "(Recommended) Focused scan",
      "需要包含哪些附加模块？": "A\n补充说明第二行",
    });

    // 对象格式（q1 -> 题干重键）与空回答兼容
    expect(
      parseAskQuestionAnswers({ answers: { q1: "(Recommended) Focused scan" } }, normalized),
    ).toEqual({ answers: { "本次希望如何执行扫描？": "(Recommended) Focused scan" } });
    expect(parseAskQuestionAnswers("Created At: 2026-12-09\nDuration: 5s", normalized)).toEqual({
      answers: {},
    });

    // invoke_subagent 返回文本解析 child conversationId
    expect(
      extractSubagentLaunchFromText(
        'Created the following subagent:\n{\n  "conversationId": "e3ef8f88-0fc2-4636-a26d-4365615f28f9"\n}',
      ),
    ).toBe("e3ef8f88-0fc2-4636-a26d-4365615f28f9");
  });

  test("mints HUMAN_TURN (Source: picker) + injects --message id from transcript ask_question result so log answer succeeds in the same turn", () => {
    expect(existsSync(DIST_ANTIGRAVITY_ADAPTER)).toBe(true);
    expect(existsSync(DIST_ANTIGRAVITY_CLI)).toBe(true);
    resetAidlcEnv();
    const proj = createOrchestrationTestProject();
    const transcriptDir = mkdtempSync(join(tmpdir(), "aidlc-ag-ask-e2e-"));
    const sessionId = "01995000-7a11-7000-8000-00000000a021";
    try {
      cpSync(join(DIST_ANTIGRAVITY_ROOT, ".agent"), join(proj, ".agent"), { recursive: true });
      seedStateFile(proj, join(FIXTURES_DIR, "state-brownfield-feature.md"));
      const recordDir = seededRecordDir(proj);
      writeSessionBinding(proj, sessionId, "default", basename(recordDir), "create");

      const transcriptPath = join(transcriptDir, "transcript.jsonl");
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-09T03:13:15Z",
          content: "<USER_REQUEST>\n/aidlc --scope express 开始执行\n</USER_REQUEST>",
        })}\n`,
        "utf-8",
      );

      const env = buildIsolatedHookEnv(proj, {
        ANTIGRAVITY_AGENT: "1",
        ANTIGRAVITY_CONVERSATION_ID: sessionId,
        AIDLC_SESSION_ID: sessionId,
        AIDLC_HARNESS_DIR: ".agent",
        AIDLC_HARNESS_NAME: "antigravity",
      });

      const runAdapter = (subcommand: string, payload: Record<string, unknown>) =>
        spawnSync(
          process.execPath,
          [join(proj, ".agent", "hooks", "aidlc-antigravity-adapter.ts"), subcommand],
          {
            cwd: proj,
            input: JSON.stringify({ conversationId: sessionId, cwd: proj, transcriptPath, ...payload }),
            env,
            encoding: "utf-8",
          },
        );

      const runCli = (args: string[]) =>
        spawnSync(
          process.execPath,
          [join(proj, ".agent", "tools", "aidlc.ts"), ...args],
          { cwd: proj, env, encoding: "utf-8" },
        );

      // 1. 回合开始：开场 USER_INPUT 触发 mint
      const initMint = runAdapter("mint", { invocationNum: 1 });
      expect(initMint.status, initMint.stderr).toBe(0);
      expect(countAuditHumanTurns(recordDir)).toBe(1);

      // 2. 记录一个待回答决策（复现 reverse-engineering CodeKB 扫描选择）
      const logDecision = runCli([
        "engine",
        "log",
        "decision",
        "--stage",
        "requirements-analysis",
        "--decision",
        "本次希望如何执行扫描？",
        "--options",
        "Focused scan,Full rescan",
      ]);
      expect(logDecision.status, logDecision.stderr).toBe(0);

      // 3. 模型在同一回合调用 ask_question，用户在弹窗中选择选项 1 后同步写入 transcript
      appendFileSync(
        transcriptPath,
        `${JSON.stringify({
          step_index: 37,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-09T03:20:02Z",
          tool_calls: [
            {
              name: "ask_question",
              args: {
                questions: JSON.stringify([
                  {
                    is_multi_select: false,
                    options: [
                      "(Recommended) Focused scan — 聚焦扫描并增量合并",
                      "Full rescan — 全量重新扫描",
                    ],
                    question: "本次希望如何执行扫描？",
                  },
                ]),
              },
            },
          ],
        })}\n${JSON.stringify({
          step_index: 38,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-09T03:20:08Z",
          content:
            "Created At: 2026-12-09T11:20:08+08:00\nCompleted At: 2026-12-09T11:21:12+08:00\nDuration: 53s\nA1: (Recommended) Focused scan — 聚焦扫描并增量合并",
        })}\n`,
        "utf-8",
      );

      const parsedAsk = readLatestTranscriptAskQuestion(transcriptPath);
      expect(parsedAsk).not.toBeNull();
      expect(parsedAsk?.stepIndex).toBe(38);
      expect(parsedAsk?.toolResponse.answers["本次希望如何执行扫描？"]).toBe(
        "(Recommended) Focused scan — 聚焦扫描并增量合并",
      );

      // 4. 工具返回后触发 PreInvocation -> mint，应铸造 picker HUMAN_TURN 并通过 injectSteps 回注 --message <id>
      const pickerMint = runAdapter("mint", { invocationNum: 2 });
      expect(pickerMint.status, pickerMint.stderr).toBe(0);
      const pickerMintOut = JSON.parse(pickerMint.stdout.trim()) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      const injectedMsg = pickerMintOut.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
      expect(injectedMsg).toContain("--message ");

      expect(countAuditHumanTurns(recordDir)).toBe(2);
      const auditText = readAllAuditText(recordDir);
      expect(auditText).toContain("**Source**: picker");
      expect(auditText).toContain("**Event**: QUESTION_REPLIED");
      expect(
        existsSync(join(recordDir, ".aidlc-engine", "hooks-health", "record-human-turn.last")),
      ).toBe(true);

      // 5. 紧接着在同一回合执行 log answer，必须直接成功，不再报 "Your answer didn't reach AI-DLC"
      const logAnswer = runCli([
        "engine",
        "log",
        "answer",
        "--stage",
        "requirements-analysis",
        "--details",
        "Focused scan",
      ]);
      expect(logAnswer.status, `${logAnswer.stdout}\n${logAnswer.stderr}`).toBe(0);
      expect(JSON.parse(logAnswer.stdout.trim())).toMatchObject({
        emitted: "QUESTION_ANSWERED",
        stage: "requirements-analysis",
      });

      // 6. 同一回合再次触发 PreInvocation (mint) 必须幂等去重，不再重复写入 HUMAN_TURN
      const dupMint = runAdapter("mint", { invocationNum: 3 });
      expect(dupMint.status, dupMint.stderr).toBe(0);
      expect(JSON.parse(dupMint.stdout.trim())).toEqual({});
      expect(countAuditHumanTurns(recordDir)).toBe(2);

      // 7. 若后续 ask_question 关闭未作答（空答案），应记 QUESTION_UNANSWERED 而非 HUMAN_TURN，并回注编号重问提示
      appendFileSync(
        transcriptPath,
        `${JSON.stringify({
          step_index: 41,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-09T03:25:00Z",
          tool_calls: [
            {
              name: "ask_question",
              args: {
                questions: JSON.stringify([
                  {
                    is_multi_select: false,
                    options: ["Approve", "Request Changes"],
                    question: "Stage complete. Proceed?",
                  },
                ]),
              },
            },
          ],
        })}\n${JSON.stringify({
          step_index: 42,
          source: "MODEL",
          type: "GENERIC",
          status: "ERROR",
          created_at: "2026-12-09T03:25:10Z",
          content: "User dismissed the dialog",
        })}\n`,
        "utf-8",
      );

      const unansweredMint = runAdapter("mint", { invocationNum: 4 });
      expect(unansweredMint.status, unansweredMint.stderr).toBe(0);
      expect(countAuditHumanTurns(recordDir)).toBe(2);
      expect(readAllAuditText(recordDir)).toContain("**Event**: QUESTION_UNANSWERED");
      const unansweredOut = JSON.parse(unansweredMint.stdout.trim()) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      expect(unansweredOut.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").toContain(
        "Stage complete. Proceed?",
      );
    } finally {
      cleanupTestProject(proj);
      rmSync(transcriptDir, { recursive: true, force: true });
    }
  });

  test("relays PostToolUse ask_question pendingContext once on the next PreInvocation without double-minting", () => {
    expect(existsSync(DIST_ANTIGRAVITY_ADAPTER)).toBe(true);
    resetAidlcEnv();
    const proj = createOrchestrationTestProject();
    const transcriptDir = mkdtempSync(join(tmpdir(), "aidlc-ag-post-ask-"));
    const sessionId = "01995000-7a11-7000-8000-00000000a022";
    try {
      cpSync(join(DIST_ANTIGRAVITY_ROOT, ".agent"), join(proj, ".agent"), { recursive: true });
      seedStateFile(proj, join(FIXTURES_DIR, "state-brownfield-feature.md"));
      const recordDir = seededRecordDir(proj);
      writeSessionBinding(proj, sessionId, "default", basename(recordDir), "create");

      const transcriptPath = join(transcriptDir, "transcript.jsonl");
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-09T03:13:15Z",
          content: "<USER_REQUEST>\n继续\n</USER_REQUEST>",
        })}\n${JSON.stringify({
          step_index: 10,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-09T03:14:00Z",
          tool_calls: [
            {
              name: "ask_question",
              args: {
                questions: JSON.stringify([
                  {
                    is_multi_select: false,
                    options: ["Option A", "Option B"],
                    question: "Pick one?",
                  },
                ]),
              },
            },
          ],
        })}\n${JSON.stringify({
          step_index: 11,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-09T03:14:05Z",
          content: "A1: Option A",
        })}\n`,
        "utf-8",
      );

      const env = buildIsolatedHookEnv(proj, {
        ANTIGRAVITY_AGENT: "1",
        ANTIGRAVITY_CONVERSATION_ID: sessionId,
        AIDLC_SESSION_ID: sessionId,
      });

      // PostToolUse 已读到落盘结果，立即铸造 1 次 HUMAN_TURN 并把 --message id 暂存在游标 pendingContext
      const postRes = spawnSync(
        process.execPath,
        [join(proj, ".agent", "hooks", "aidlc-antigravity-adapter.ts"), "audit-and-sensors"],
        {
          cwd: proj,
          input: JSON.stringify({
            conversationId: sessionId,
            cwd: proj,
            transcriptPath,
            stepIdx: 11,
            toolCall: {
              id: "call_1",
              name: "ask_question",
              args: {
                questions: [{ question: "Pick one?", options: ["Option A", "Option B"] }],
              },
            },
          }),
          env,
          encoding: "utf-8",
        },
      );
      expect(postRes.status, postRes.stderr).toBe(0);
      expect(countAuditHumanTurns(recordDir)).toBe(1);

      // 紧随其后的 PreInvocation 命中去重，不重复写 HUMAN_TURN，但一次性把暂存的 --message id 注入给模型
      const mintRes = spawnSync(
        process.execPath,
        [join(proj, ".agent", "hooks", "aidlc-antigravity-adapter.ts"), "mint"],
        {
          cwd: proj,
          input: JSON.stringify({
            conversationId: sessionId,
            cwd: proj,
            transcriptPath,
            invocationNum: 2,
          }),
          env,
          encoding: "utf-8",
        },
      );
      expect(mintRes.status, mintRes.stderr).toBe(0);
      expect(countAuditHumanTurns(recordDir)).toBe(1);
      const mintOut = JSON.parse(mintRes.stdout.trim()) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      expect(mintOut.injectSteps?.[0]?.systemMessage?.systemMessage ?? "").toContain("--message ");

      // 再下一次 PreInvocation 不会重复注入 pendingContext
      const mintRes2 = spawnSync(
        process.execPath,
        [join(proj, ".agent", "hooks", "aidlc-antigravity-adapter.ts"), "mint"],
        {
          cwd: proj,
          input: JSON.stringify({
            conversationId: sessionId,
            cwd: proj,
            transcriptPath,
            invocationNum: 3,
          }),
          env,
          encoding: "utf-8",
        },
      );
      expect(mintRes2.status, mintRes2.stderr).toBe(0);
      expect(JSON.parse(mintRes2.stdout.trim())).toEqual({});
    } finally {
      cleanupTestProject(proj);
      rmSync(transcriptDir, { recursive: true, force: true });
    }
  });

  test("allows ask_question and search_web during Plan Approval wait while keeping write_file blocked", () => {
    expect(existsSync(DIST_ANTIGRAVITY_ADAPTER)).toBe(true);
    resetAidlcEnv();
    const proj = createOrchestrationTestProject();
    const sessionId = "01995000-7a11-7000-8000-00000000a023";
    try {
      cpSync(join(DIST_ANTIGRAVITY_ROOT, ".agent"), join(proj, ".agent"), { recursive: true });
      seedStateFile(proj, join(FIXTURES_DIR, "state-construction.md"));
      const recordDir = seededRecordDir(proj);
      const statePath = join(recordDir, "aidlc-state.md");
      const codeGenState = readFileSync(statePath, "utf-8")
        .replace("- [-] functional-design — EXECUTE", "- [x] functional-design — EXECUTE")
        .replace("- [ ] code-generation — EXECUTE", "- [-] code-generation — EXECUTE")
        .replace("- **Current Stage**: functional-design", "- **Current Stage**: code-generation");
      writeFileSync(statePath, codeGenState, "utf-8");
      writeSessionBinding(proj, sessionId, "default", basename(recordDir), "create");

      const env = buildIsolatedHookEnv(proj, {
        ANTIGRAVITY_AGENT: "1",
        ANTIGRAVITY_CONVERSATION_ID: sessionId,
        AIDLC_SESSION_ID: sessionId,
      });

      const runGuard = (name: string, args: Record<string, unknown>) =>
        spawnSync(
          process.execPath,
          [join(proj, ".agent", "hooks", "aidlc-antigravity-adapter.ts"), "guards"],
          {
            cwd: proj,
            input: JSON.stringify({
              conversationId: sessionId,
              cwd: proj,
              toolCall: { name, args },
            }),
            env,
            encoding: "utf-8",
          },
        );

      // ask_question 与 search_web 必须放行
      const askGuard = runGuard("ask_question", {
        questions: [
          {
            question: "Approve the code generation plan?",
            is_multi_select: false,
            options: ["Approve", "Request Changes"],
          },
        ],
      });
      expect(askGuard.status, askGuard.stderr).toBe(0);
      expect(JSON.parse(askGuard.stdout.trim())).toEqual({ decision: "allow" });

      const searchGuard = runGuard("search_web", { query: "bun test" });
      expect(searchGuard.status, searchGuard.stderr).toBe(0);
      expect(JSON.parse(searchGuard.stdout.trim())).toEqual({ decision: "allow" });

      // 真正的源码写入仍被 Plan Approval 守卫拦截
      const writeGuard = runGuard("write_file", {
        Path: join(proj, "src", "app.ts"),
        Content: "export const x = 1;\n",
      });
      expect(writeGuard.status, writeGuard.stderr).toBe(0);
      expect(JSON.parse(writeGuard.stdout.trim()).decision).toBe("deny");
    } finally {
      cleanupTestProject(proj);
    }
  });

  test("overwrites invoke_subagent Prompt with stage rules and defers SUBAGENT_COMPLETED until child Stop", () => {
    expect(existsSync(DIST_ANTIGRAVITY_ADAPTER)).toBe(true);
    resetAidlcEnv();
    const proj = createOrchestrationTestProject();
    const parentSessionId = "01995000-7a11-7000-8000-00000000a024";
    const childSessionId = "01995000-7a11-7000-8000-00000000a025";
    try {
      cpSync(join(DIST_ANTIGRAVITY_ROOT, ".agent"), join(proj, ".agent"), { recursive: true });
      seedStateFile(proj, join(FIXTURES_DIR, "state-brownfield-feature.md"));
      const recordDir = seededRecordDir(proj);
      writeSessionBinding(proj, parentSessionId, "default", basename(recordDir), "create");

      const env = buildIsolatedHookEnv(proj, {
        ANTIGRAVITY_AGENT: "1",
        ANTIGRAVITY_CONVERSATION_ID: parentSessionId,
        AIDLC_SESSION_ID: parentSessionId,
      });

      const runAdapter = (
        subcommand: string,
        payload: Record<string, unknown>,
        overrideSession = parentSessionId,
      ) =>
        spawnSync(
          process.execPath,
          [join(proj, ".agent", "hooks", "aidlc-antigravity-adapter.ts"), subcommand],
          {
            cwd: proj,
            input: JSON.stringify({ conversationId: overrideSession, cwd: proj, ...payload }),
            env: buildIsolatedHookEnv(proj, {
              ANTIGRAVITY_AGENT: "1",
              ANTIGRAVITY_CONVERSATION_ID: overrideSession,
              AIDLC_SESSION_ID: overrideSession,
            }),
            encoding: "utf-8",
          },
        );

      // 1. PreToolUse (invoke_subagent): 注入阶段规则到 overwrite.Prompt，写 SUBAGENT_DISPATCHED 并登记 in-flight
      const originalPrompt = "Execute reverse-engineering scan for this repository.";
      const guardRes = runAdapter("guards", {
        toolCall: {
          name: "invoke_subagent",
          args: {
            TypeName: "aidlc-developer-agent",
            Role: "Developer Lead",
            Prompt: originalPrompt,
          },
        },
      });
      expect(guardRes.status, guardRes.stderr).toBe(0);
      const guardOut = JSON.parse(guardRes.stdout.trim()) as {
        decision?: string;
        overwrite?: { Prompt?: string };
      };
      expect(guardOut.decision).toBe("allow");
      expect(guardOut.overwrite?.Prompt).toBeDefined();
      expect(guardOut.overwrite?.Prompt).toContain(originalPrompt);
      expect((guardOut.overwrite?.Prompt?.length ?? 0) > originalPrompt.length).toBe(true);

      const inflightPath = join(proj, "aidlc", ".aidlc-engine", "sessions", "subagent-inflight.json");
      expect(existsSync(inflightPath)).toBe(true);
      const inflightBefore = JSON.parse(readFileSync(inflightPath, "utf-8")) as {
        entries: Array<{ sessionId: string | null }>;
      };
      expect(inflightBefore.entries).toHaveLength(1);
      expect(readAllAuditText(recordDir)).toContain("**Event**: SUBAGENT_DISPATCHED");

      // 2. PostToolUse (invoke_subagent): 异步启动返回时不提前写 SUBAGENT_COMPLETED，而是登记子会话映射
      const postRes = runAdapter("audit-and-sensors", {
        toolCall: {
          name: "invoke_subagent",
          args: {
            TypeName: "aidlc-developer-agent",
            Role: "Developer Lead",
            Prompt: originalPrompt,
          },
        },
        toolResult: `Created the following subagent:\n{"conversationId":"${childSessionId}"}`,
      });
      expect(postRes.status, postRes.stderr).toBe(0);
      expect(readAllAuditText(recordDir)).not.toContain("**Event**: SUBAGENT_COMPLETED");
      const registryPath = subagentRegistryPath(proj);
      expect(registryPath && existsSync(registryPath)).toBe(true);

      // 3. 子代理会话触发 PreInvocation (mint) 时，不把子代理启动指令误铸造为 HUMAN_TURN
      const childMint = runAdapter(
        "mint",
        { prompt: originalPrompt, invocationNum: 1 },
        childSessionId,
      );
      expect(childMint.status, childMint.stderr).toBe(0);
      expect(countAuditHumanTurns(recordDir)).toBe(0);

      // 4. 子代理完成并触发其自身的 Stop 钩子 -> 上报真实 SubagentStop，写 SUBAGENT_COMPLETED 并清空 in-flight
      const childStop = runAdapter("stop", {}, childSessionId);
      expect(childStop.status, childStop.stderr).toBe(0);
      expect(JSON.parse(childStop.stdout.trim())).toEqual({ decision: "allow" });
      expect(readAllAuditText(recordDir)).toContain("**Event**: SUBAGENT_COMPLETED");

      const inflightAfter = existsSync(inflightPath)
        ? (JSON.parse(readFileSync(inflightPath, "utf-8")) as { entries: unknown[] })
        : { entries: [] };
      expect(inflightAfter.entries).toHaveLength(0);
      void env;
    } finally {
      cleanupTestProject(proj);
    }
  });
});
