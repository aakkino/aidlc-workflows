import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildClaudeInput,
  buildCoreHookEnv,
  detectCodexSkillCollision,
  extractUserPromptText,
  readLatestTranscriptUserInput,
  resolveCwd,
} from "../../harness/antigravity/hooks/aidlc-antigravity-adapter.ts";
import { discoverableRuntimeHarness } from "../../core/tools/aidlc-runtime-paths.ts";
import {
  createOrchestrationTestProject,
  cleanupTestProject,
  FIXTURES_DIR,
  resetAidlcEnv,
  seededRecordDir,
  seedStateFile,
} from "../harness/fixtures.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const DIST_ANTIGRAVITY_ADAPTER = join(
  REPO_ROOT,
  "dist",
  "antigravity",
  ".agent",
  "hooks",
  "aidlc-antigravity-adapter.ts",
);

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
});

describe("Antigravity adapter mint deduplication (end-to-end)", () => {
  test("records only one HUMAN_TURN per transcript USER_INPUT across repeated PreInvocation hooks", () => {
    expect(existsSync(DIST_ANTIGRAVITY_ADAPTER)).toBe(true);
    resetAidlcEnv();
    const proj = createOrchestrationTestProject();
    const transcriptDir = mkdtempSync(join(tmpdir(), "aidlc-ag-e2e-"));
    const sessionId = "01995000-7a11-7000-8000-00000000a002";
    try {
      seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
      const transcriptPath = join(transcriptDir, "transcript.jsonl");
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
          env: {
            ...process.env,
            AIDLC_PROJECT_DIR: proj,
            CLAUDE_PROJECT_DIR: proj,
            AIDLC_UNATTENDED: "0",
          },
          encoding: "utf-8",
        });

      // 模拟同一次人类发言下 3 次 PreInvocation（初始调用、工具返回、Stop 续跑）
      for (const n of [1, 2, 3]) {
        const res = invokeMint(n);
        expect(res.status, res.stderr).toBe(0);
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

      // 追加用户的新一轮相同文案消息，应正常录入第 2 条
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
