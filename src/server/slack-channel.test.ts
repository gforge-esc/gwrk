/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as slackClient from "../utils/slack-client.js";
import {
  ensureSlackChannel,
  postSlackMessageWithSignal,
} from "./slack-channel.js";

vi.mock("../utils/slack-client.js", () => ({
  loadSlackConfig: vi.fn(),
}));

// Global fetch mock
const globalFetch = vi.fn();
global.fetch = globalFetch;

/** Helper: mock a successful users.list + conversations.invite (auto-invite flow) */
function mockAutoInvite() {
  globalFetch
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        ok: true,
        members: [
          { id: "UBOT", is_bot: true, name: "gwrk" },
          { id: "USLACK", is_bot: false, name: "slackbot" },
          { id: "UOWNER", is_bot: false, name: "gonzo", deleted: false },
        ],
      }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true }),
    });
}

describe("ensureSlackChannel", () => {
  const mockTokens = {
    botToken: "xoxb-test",
    appToken: "xapp-test",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(slackClient.loadSlackConfig).mockReturnValue(mockTokens);
    globalFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true }),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should return existing channel ID if it exists", async () => {
    globalFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        ok: true,
        channels: [
          { name: "acme-app", id: "C123", is_member: true },
          { name: "other", id: "C456", is_member: true },
        ],
      }),
    });
    mockAutoInvite();

    const channelId = await ensureSlackChannel("#acme-app");
    expect(channelId).toBe("C123");
    expect(globalFetch).toHaveBeenCalledWith(
      expect.stringContaining("conversations.list"),
      expect.objectContaining({
        body: expect.stringContaining("public_channel"),
      }),
    );
  });

  it("should join existing channel if not a member", async () => {
    globalFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          channels: [{ name: "acme-app", id: "C123", is_member: false }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true }),
      });
    mockAutoInvite();

    const channelId = await ensureSlackChannel("acme-app");
    expect(channelId).toBe("C123");
    expect(globalFetch).toHaveBeenCalledWith(
      expect.stringContaining("conversations.join"),
      expect.objectContaining({
        body: expect.stringContaining("C123"),
      }),
    );
  });

  it("should create a new channel if it doesn't exist", async () => {
    globalFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          channels: [],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          channel: { id: "C789" },
        }),
      });
    mockAutoInvite();

    const channelId = await ensureSlackChannel("new-project");
    expect(channelId).toBe("C789");
    expect(globalFetch).toHaveBeenCalledWith(
      expect.stringContaining("conversations.create"),
      expect.objectContaining({
        body: expect.stringContaining("new-project"),
      }),
    );
  });

  it("should handle name_taken error by re-fetching", async () => {
    globalFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          channels: [],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: false,
          error: "name_taken",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          channels: [{ name: "already-taken", id: "C_TAKEN" }],
        }),
      });
    mockAutoInvite();

    const channelId = await ensureSlackChannel("already-taken");
    expect(channelId).toBe("C_TAKEN");
  });

  it("should throw error if slack is not configured", async () => {
    vi.mocked(slackClient.loadSlackConfig).mockReturnValue(null);
    await expect(ensureSlackChannel("any")).rejects.toThrow(
      "Slack not configured",
    );
  });

  it("should auto-invite workspace owner after channel create", async () => {
    globalFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, channels: [] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, channel: { id: "CNEW" } }),
      });
    mockAutoInvite();

    await ensureSlackChannel("auto-invite-test");

    // Should have called conversations.invite with the owner's ID
    expect(globalFetch).toHaveBeenCalledWith(
      expect.stringContaining("conversations.invite"),
      expect.objectContaining({
        body: expect.stringContaining("UOWNER"),
      }),
    );
  });

  it("should skip invite gracefully when already in channel", async () => {
    globalFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          channels: [{ name: "existing", id: "CEXIST", is_member: true }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          members: [{ id: "UOWNER", is_bot: false, name: "gonzo" }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: false, error: "already_in_channel" }),
      });

    const channelId = await ensureSlackChannel("existing");
    expect(channelId).toBe("CEXIST");
    // No error thrown — already_in_channel is non-fatal
  });
});

describe("postSlackMessageWithSignal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("includes Slack's error code when chat.postMessage rejects a message", async () => {
    globalFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: false, error: "invalid_blocks" }),
    });

    await expect(
      postSlackMessageWithSignal(
        "xoxb-test",
        { channel: "C123", text: "hi" },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Slack rejected the message: invalid_blocks.");
  });
});
