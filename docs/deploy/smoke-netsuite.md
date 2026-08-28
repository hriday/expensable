# NetSuite live connector — smoke test

Manual end-to-end check against a NetSuite sandbox. Assumes the integration record, env
vars, and config from [`setup-netsuite-live.md`](./setup-netsuite-live.md) are in place,
and that you have at least **two entities mapped to two subsidiaries** in `subsidiaryMap`.

1. **Connect.** Finance → Export → target **NetSuite (live sync)** → **Connect NetSuite**.
   Authorize in NetSuite; you should return to the export page showing **Connected**.

2. **Prepare a multi-entity report.** Ensure an APPROVED report has receipts stamped to
   **two different entities** (each mapped to a distinct subsidiary), each with a category
   whose glCode resolves to a NetSuite account.

3. **Post.** Select the report and click **Post to NetSuite**. Expect a ✓ result.

4. **Confirm the split in NetSuite.** Under Transactions → Payables → Enter Bills (List),
   find **two Vendor Bills** for this report — one per subsidiary — each carrying only that
   subsidiary's expense lines. Note each bill's internal id.

5. **Void.** In the export page's "Already exported" list, click **Void** on the report.
   Expect a ✓.

6. **Confirm the deletions.** Both Vendor Bills should be gone in NetSuite, and the report
   should return to the exportable list.

7. **Re-post.** Post the report again. Two **fresh** Vendor Bills should be created (new
   internal ids) — the void bumped the post generation, so the external ids differ from the
   first post.

8. **Disconnect** (optional). Click **Disconnect**; the stored connection is cleared.

If a post returns a partial failure (one subsidiary posted, another failed), the successful
bill is kept and a plain retry re-posts only the missing subsidiary.
