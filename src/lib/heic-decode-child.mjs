// Plan 23 batch 3b (Layer C child entry). Runs under plain `node` (NOT Next/tsx): reads the
// HEIC bytes from stdin, decodes to JPEG via heic-convert (a fresh WASM module per process), and
// writes ONLY the JPEG bytes to stdout. Any error goes to stderr with exit(1). Because this is a
// throwaway per-decode process, a libheif abort()/crash dies with it and cannot poison a later
// decode; the parent's SIGKILL on timeout gets real preemption of a synchronous WASM hang.
import convert from "heic-convert";

const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", async () => {
  try {
    const input = Buffer.concat(chunks);
    const jpeg = await convert({ buffer: input, format: "JPEG", quality: 0.9 });
    process.stdout.write(Buffer.from(jpeg), () => process.exit(0));
  } catch (e) {
    process.stderr.write(String(e && e.message ? e.message : e));
    process.exit(1);
  }
});
process.stdin.on("error", () => process.exit(1));
