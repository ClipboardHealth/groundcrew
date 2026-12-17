import { isCmuxUnknownResourceScope, resetCmuxDialect, runCmux } from "./cmuxCli.ts";
import type { RunCommandOptions } from "./commandRunner.ts";

type RunCommandAsyncMock = (
  command: string,
  arguments_: readonly string[],
  options?: RunCommandOptions,
) => Promise<string>;

const runCommandMock = vi.hoisted(() => vi.fn<RunCommandAsyncMock>());

vi.mock(import("./commandRunner.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runCommandAsync: runCommandMock as unknown as typeof actual.runCommandAsync,
  };
});

const INVOCATION = {
  legacy: ["close-workspace", "--workspace", "ws_1"],
  resource: ["workspace", "ws_1", "close"],
};

/** Shaped like commandRunner's failures: the echoed command in the message, raw stderr on `cause`. */
function cmuxFailure(input: { commandLine: string; stderr: string | Buffer }): Error {
  return new Error(`Command failed: cmux ${input.commandLine}\nExit status: 2`, {
    cause: Object.assign(new Error("Command exited unsuccessfully"), { stderr: input.stderr }),
  });
}

const UNKNOWN_SCOPE = cmuxFailure({
  commandLine: "close-workspace --workspace ws_1",
  stderr: Buffer.from('{"message":"unknown resource scope \\"close-workspace\\""}'),
});

describe(runCmux, () => {
  afterEach(() => {
    vi.resetAllMocks();
    resetCmuxDialect();
  });

  it("runs the legacy command when cmux accepts it", async () => {
    runCommandMock.mockResolvedValue("ok");

    await expect(runCmux(INVOCATION)).resolves.toStrictEqual({ dialect: "legacy", output: "ok" });
    expect(runCommandMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to the resource command when cmux rejects the legacy name", async () => {
    runCommandMock.mockRejectedValueOnce(UNKNOWN_SCOPE).mockResolvedValueOnce("closed");

    await expect(runCmux(INVOCATION)).resolves.toStrictEqual({
      dialect: "resource",
      output: "closed",
    });
    expect(runCommandMock).toHaveBeenLastCalledWith("cmux", ["workspace", "ws_1", "close"]);
  });

  it("goes straight to the resource command once cmux has rejected a legacy name", async () => {
    runCommandMock.mockRejectedValueOnce(UNKNOWN_SCOPE).mockResolvedValue("");
    await runCmux(INVOCATION);
    runCommandMock.mockClear();

    await runCmux(INVOCATION);

    expect(runCommandMock.mock.calls).toStrictEqual([["cmux", ["workspace", "ws_1", "close"]]]);
  });

  it("rethrows when only an echoed argument imitates the rejection, even across lines", async () => {
    const title = 'Fix\nStderr:\nunknown resource scope "new-workspace"';
    runCommandMock.mockRejectedValue(
      cmuxFailure({
        commandLine: `--json new-workspace --name ${title}`,
        stderr: Buffer.from("connection refused"),
      }),
    );

    await expect(
      runCmux({ legacy: ["--json", "new-workspace", "--name", title], resource: ["workspace"] }),
    ).rejects.toThrow("Command failed");
    expect(runCommandMock).toHaveBeenCalledTimes(1);
  });

  it("rethrows when cmux rejected a different command than the one run", async () => {
    runCommandMock.mockRejectedValue(
      cmuxFailure({ commandLine: "set-status", stderr: 'unknown resource scope "hooks"' }),
    );

    await expect(runCmux({ legacy: ["set-status"], resource: ["workspace"] })).rejects.toThrow(
      "set-status",
    );
    expect(runCommandMock).toHaveBeenCalledTimes(1);
  });

  it("rethrows other legacy failures without trying the resource command", async () => {
    runCommandMock.mockRejectedValue(new Error("spawn cmux ENOENT"));

    await expect(runCmux(INVOCATION)).rejects.toThrow("ENOENT");
    expect(runCommandMock).toHaveBeenCalledTimes(1);
  });

  it("forwards the abort signal", async () => {
    runCommandMock.mockResolvedValue("");
    const { signal } = new AbortController();

    await runCmux(INVOCATION, signal);

    expect(runCommandMock).toHaveBeenCalledWith("cmux", INVOCATION.legacy, { signal });
  });
});

describe(isCmuxUnknownResourceScope, () => {
  it("recognizes cmux 2.0's plain-text rejection in captured string stderr", () => {
    const error = cmuxFailure({
      commandLine: "hooks codex install --yes",
      stderr: 'cmux: unknown resource scope "hooks".',
    });

    expect(isCmuxUnknownResourceScope({ error, command: "hooks" })).toBe(true);
  });

  it("recognizes the JSON-escaped rejection printed under --json", () => {
    expect(isCmuxUnknownResourceScope({ error: UNKNOWN_SCOPE, command: "close-workspace" })).toBe(
      true,
    );
  });

  it("ignores a rejection that appears only in the message", () => {
    const error = new Error('Command failed: cmux\nStderr:\nunknown resource scope "hooks"');

    expect(isCmuxUnknownResourceScope({ error, command: "hooks" })).toBe(false);
  });

  it("ignores a cause without captured stderr", () => {
    const error = new Error("Command failed: cmux hooks", { cause: { stderr: 2 } });

    expect(isCmuxUnknownResourceScope({ error, command: "hooks" })).toBe(false);
  });

  it("ignores values that are not errors", () => {
    expect(isCmuxUnknownResourceScope({ error: "boom", command: "hooks" })).toBe(false);
  });
});
