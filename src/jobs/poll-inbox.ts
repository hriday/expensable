import { registerProcessor } from "./registry";
import { QUEUE_POLL_INBOX } from "@/lib/queue";
import { pollMailbox } from "@/lib/mailbox-poll";

registerProcessor(QUEUE_POLL_INBOX, async () => {
  const { processed, rejected, skipped } = await pollMailbox();
  if (processed || rejected || skipped) {
    console.log(`[poll-inbox] processed=${processed} rejected=${rejected} skipped=${skipped}`);
  }
});
