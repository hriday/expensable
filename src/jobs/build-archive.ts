import { registerProcessor } from "./registry";
import { QUEUE_BUILD_ARCHIVE } from "@/lib/queue";
import { buildArchiveBundle } from "@/lib/archive";

registerProcessor(QUEUE_BUILD_ARCHIVE, async (job) => {
  if (!("bundleId" in job.data)) throw new Error("build-archive: unexpected job payload");
  await buildArchiveBundle(job.data.bundleId);
});
