import { lstat, open } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { readDiscovery } from "../../server/kernel-client/discovery";

vi.mock("node:fs/promises", () => ({ lstat: vi.fn(), open: vi.fn() }));

it("refuses Windows discovery before inspecting or opening the kernel home", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    await expect(readDiscovery("C:\\kernel-home")).rejects.toMatchObject({ code: "kernel_unavailable" });
    expect(lstat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});
