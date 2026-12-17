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

const UNKNOWN_SCOPE = new Error(
  'Command failed: cmux close-workspace\nStderr:\n{"message":"unknown resource scope \\"close-workspace\\""}',
);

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

  it("rethrows when only the echoed command line mentions an unknown resource scope", async () => {
    runCommandMock.mockRejectedValue(
      new Error(
        'Command failed: cmux --json new-workspace --name Fix unknown resource scope "new-workspace" bug\nStderr:\nconnection refused\nCause: Command exited unsuccessfully',
      ),
    );

    await expect(
      runCmux({ legacy: ["--json", "new-workspace", "--name", "x"], resource: ["workspace"] }),
    ).rejects.toThrow("connection refused");
    expect(runCommandMock).toHaveBeenCalledTimes(1);
  });

  it("rethrows when cmux rejected a different command than the one run", async () => {
    runCommandMock.mockRejectedValue(
      new Error('Command failed: cmux set-status\nStderr:\nunknown resource scope "hooks"'),
    );

    await expect(runCmux({ legacy: ["set-status"], resource: ["workspace"] })).rejects.toThrow(
      "hooks",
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
  it("recognizes cmux 2.0's plain-text rejection of the command in stderr", () => {
    const error = new Error(
      'Command failed: cmux hooks codex install --yes\nExit status: 2\nStderr:\ncmux: unknown resource scope "hooks".',
    );

    expect(isCmuxUnknownResourceScope({ error, command: "hooks" })).toBe(true);
  });

  it("recognizes the JSON-escaped rejection printed under --json", () => {
    expect(isCmuxUnknownResourceScope({ error: UNKNOWN_SCOPE, command: "close-workspace" })).toBe(
      true,
    );
  });

  it("ignores failures without a stderr section", () => {
    const error = new Error('Command failed: cmux --name unknown resource scope "hooks"');

    expect(isCmuxUnknownResourceScope({ error, command: "hooks" })).toBe(false);
  });
});
