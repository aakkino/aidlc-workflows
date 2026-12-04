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
  extractUserPromptText,
  isDuplicateMintTurn,
  mintCursorPath,
  readLatestTranscriptUserInput,
  resolveCwd,
  resolveMintPayload,
  resolveMintSessionKey,
  resolveSessionId,
  resolveTranscriptPath,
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
