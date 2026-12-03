import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveCwd } from "../../harness/antigravity/hooks/aidlc-antigravity-adapter.ts";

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
