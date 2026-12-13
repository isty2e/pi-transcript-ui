import { expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const binary = process.env.PI_TRANSCRIPT_UI_TEST_BOLT;
const candidate = process.env.PI_TRANSCRIPT_UI_TEST_PACKAGE;
if (candidate && !binary) throw new Error("Testing a packed extension requires PI_TRANSCRIPT_UI_TEST_BOLT");

it.skipIf(!binary).each([
  { fixture: "bolt-children.ts", label: "preserves Pi-Bolt tool rendering, appearance switches and native reply compaction" },
  { fixture: "bolt-thinking-spacing.ts", label: "preserves prose-to-thinking spacing through Pi-Bolt compaction and disclosure" },
  { fixture: "bolt-windowing.ts", label: "keeps Pi-Bolt groups, navigation, checkpoints and replies usable in both display modes" },
])("$label", async ({ fixture }) => {
  const directory = await mkdtemp(join(tmpdir(), "transcript-bolt-"));
  const report = join(directory, "report.json");
  try {
    const extension = fileURLToPath(new URL("./fixtures/" + fixture, import.meta.url));
    const run = promisify(execFile)(binary!, ["--offline", "--mode", "rpc", "--no-session", "--no-tools", "--no-mcp",
      "--no-extensions", "--no-skills", "--no-themes", "--no-prompt-templates", "--no-context-files", "-e", extension], {
      cwd: directory, timeout: 90_000, maxBuffer: 1024 * 1024,
      env: { ...process.env, PI_CODING_AGENT_DIR: directory, PI_OFFLINE: "1",
        PI_TRANSCRIPT_UI_TEST_PACKAGE: candidate ?? fileURLToPath(new URL("../../", import.meta.url)),
        PI_TRANSCRIPT_UI_SETTINGS: join(directory, "transcript-settings.json"), PI_TRANSCRIPT_UI_RUNTIME_REPORT: report },
    });
    run.child.stdin?.end();
    await run;
    const result = JSON.parse(await readFile(report, "utf8")) as { ok: boolean; version?: string; executed?: number;
      error?: string; stack?: string };
    expect(result, result.stack ?? result.error).toMatchObject({ ok: true, executed: 0 });
    console.info("Pi-Bolt " + result.version + ": " + fixture);
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 100_000);
