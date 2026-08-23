import { registerProcessor } from "./registry";
import { QUEUE_FX } from "@/lib/queue";
import { applyFxToReceipt } from "@/lib/fx";

registerProcessor(QUEUE_FX, async (job) => {
  if (!("receiptId" in job.data)) throw new Error("fetch-fx-rate: unexpected job payload");
  await applyFxToReceipt(job.data.receiptId);
});
