// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { renderClient } from "./helpers/render-client";
import { KernelNotice } from "../client/KernelNotice";
import { en } from "../shared/messages";

it("says that the kernel does not answer and how old the shown state is", () => {
  renderClient(<KernelNotice kernel={{ state: "unavailable", confirmedAt: 5 }} color="#cc0000" />);
  expect((screen.getByRole("alert") as unknown as { textContent: string }).textContent).toBe(
    `${en.concurrency.kernelUnavailable} ${en.concurrency.kernelConfirmed.replace("{{time}}", new Date(5).toLocaleString())}`);
});

it.each([undefined, { state: "connected", confirmedAt: 5 }] as const)("shows nothing while messages work (%o)", kernel => {
  renderClient(<KernelNotice kernel={kernel} color="#cc0000" />);
  expect(screen.queryByRole("alert")).toBeNull();
});
