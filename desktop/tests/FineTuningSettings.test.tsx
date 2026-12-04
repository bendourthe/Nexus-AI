import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { FineTuningSettings } from "../src/pages/settings/FineTuningSettings";
import {
  createMockFineTuningClient,
  MOCK_UNSUPPORTED_TUNING,
} from "../src/pages/settings/mockFineTuningClient";

describe("FineTuningSettings", () => {
  it("resumes the same checkpoint job without replacing its inputs", async () => {
    const client = createMockFineTuningClient();
    const seed = await client.startJob({ baseModelId: "tiny", datasetId: "control", datasetPath: "unchanged" });
    let job = { ...seed, state: "failed" as typeof seed.state, checkpointPath: "/owned/control", error: "interrupted" as string | null };
    const startJob = vi.fn(async () => { job = { ...job, state: "running", error: null }; return job; });
    render(<FineTuningSettings client={{ ...client, listJobs: async () => [job], startJob }} />);
    await userEvent.click(await screen.findByTestId(`fine-tuning-resume-${job.id}`));
    expect(startJob).toHaveBeenCalledWith({ id: seed.id, baseModelId: seed.baseModelId, datasetId: seed.datasetId, datasetPath: seed.datasetPath });
    await waitFor(() => expect(screen.queryByTestId(`fine-tuning-resume-${job.id}`)).not.toBeInTheDocument());
  });
  it("keeps Cancel available for a running background job and removes it on failure", async () => {
    const client = createMockFineTuningClient();
    const seed = await client.startJob({ baseModelId: "tiny", datasetId: "control", datasetPath: "unused" });
    let job = { ...seed, state: "running" as typeof seed.state };
    const cancelJob = vi.fn(async () => { job = { ...job, state: "failed", error: "cancelled" }; return job; });
    render(<FineTuningSettings client={{ ...client, listJobs: async () => [job], cancelJob }} />);
    const cancel = await screen.findByTestId(`fine-tuning-cancel-${job.id}`);
    expect(cancel).toBeEnabled();
    await userEvent.click(cancel);
    await waitFor(() => expect(screen.queryByTestId(`fine-tuning-cancel-${job.id}`)).not.toBeInTheDocument());
    expect(screen.getByTestId(`fine-tuning-job-${job.id}`).textContent).toContain("cancelled");
    expect(cancelJob).toHaveBeenCalledWith(job.id);
  });
  it("hides actions on unsupported hardware", async () => {
    render(
      <FineTuningSettings client={createMockFineTuningClient(MOCK_UNSUPPORTED_TUNING)} />,
    );
    await waitFor(() => expect(screen.getByTestId("fine-tuning-hidden")).toBeInTheDocument());
    expect(screen.queryByTestId("fine-tuning-provision")).not.toBeInTheDocument();
  });

  it("provisions, builds a redacted preview, and starts a job", async () => {
    const user = userEvent.setup();
    render(<FineTuningSettings client={createMockFineTuningClient()} />);
    await waitFor(() => expect(screen.getByTestId("fine-tuning-provision")).toBeInTheDocument());
    await user.click(screen.getByTestId("fine-tuning-provision"));
    await waitFor(() =>
      expect(screen.getByTestId("fine-tuning-provision-state").textContent).toMatch(/ready/i),
    );
    await user.type(screen.getByTestId("fine-tuning-sources"), "/tmp/chats");
    await user.click(screen.getByTestId("fine-tuning-build-dataset"));
    await waitFor(() => expect(screen.getByTestId("fine-tuning-dataset-preview")).toBeInTheDocument());
    expect(screen.getByTestId("fine-tuning-dataset-preview").textContent).toContain("<redacted>");
    await user.click(screen.getByTestId("fine-tuning-start"));
    await waitFor(() => expect(screen.getByTestId("fine-tuning-job-j-mock")).toBeInTheDocument());
    expect(screen.getByTestId("fine-tuning-job-j-mock").textContent).toMatch(/done/);
  });
});
