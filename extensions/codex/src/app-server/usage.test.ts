import { CODEX_APP_SERVER_AUTH_MARKER } from "openclaw/plugin-sdk/agent-runtime";
import type { ProviderFetchUsageSnapshotContext } from "openclaw/plugin-sdk/plugin-entry";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readCodexAppServerUsage } from "./request.js";
import { fetchCodexAppServerUsageSnapshot } from "./usage.js";

vi.mock("./request.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./request.js")>()),
  readCodexAppServerUsage: vi.fn(),
}));
const readUsage = vi.mocked(readCodexAppServerUsage);
beforeEach(() => readUsage.mockReset());

function usageContext(
  overrides: Partial<ProviderFetchUsageSnapshotContext>,
): ProviderFetchUsageSnapshotContext {
  return {
    config: {},
    env: {},
    provider: "openai",
    token: CODEX_APP_SERVER_AUTH_MARKER,
    timeoutMs: 3_500,
    fetchFn: fetch,
    ...overrides,
  };
}

describe("Codex app-server provider usage", () => {
  it("contributes OpenAI usage windows for the synthetic app-server credential", async () => {
    const signal = new AbortController().signal;
    const rateLimits = {
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: {
            usedPercent: 9,
            windowDurationMins: 300,
            resetsAt: 1_700_003_600,
          },
        },
      },
    };
    readUsage.mockResolvedValue({ rateLimits, accountEmail: "codex-account@example.com" });

    await expect(fetchCodexAppServerUsageSnapshot(usageContext({ signal }))).resolves.toEqual({
      provider: "openai",
      displayName: "OpenAI",
      windows: [
        { label: "5h", usedPercent: 9, resetAt: 1_700_003_600_000, durationMs: 18_000_000 },
      ],
      plan: undefined,
      accountEmail: "codex-account@example.com",
    });
    expect(readUsage).toHaveBeenCalledWith({
      timeoutMs: 3_500,
      signal,
      agentDir: undefined,
      config: {},
      startOptions: expect.objectContaining({
        command: "codex",
        commandSource: "managed",
      }),
    });

    readUsage.mockResolvedValue({ rateLimits, observedAt: 1_700_000_000_000 });
    const live = await fetchCodexAppServerUsageSnapshot(usageContext({ signal }));
    expect(live?.windows).toEqual([
      {
        label: "5h",
        usedPercent: 9,
        resetAt: 1_700_003_600_000,
        durationMs: 18_000_000,
        observedAt: 1_700_000_000_000,
      },
    ]);
  });

  it("ignores ordinary OpenAI credentials", async () => {
    await expect(
      fetchCodexAppServerUsageSnapshot(usageContext({ token: "test-token-placeholder" })),
    ).resolves.toBeNull();
    expect(readUsage).not.toHaveBeenCalled();
  });
});
