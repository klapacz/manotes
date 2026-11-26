import { multiWorker } from "./multi-worker.ts";

const directory = `cow-test-${crypto.randomUUID()}`;

const output = document.querySelector("pre")!;

const lines: string[] = [];

async function phase(phaseName: string) {
  const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });

  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    return await new Promise<string>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(phaseName + " timed out")), 60000);
      worker.onmessage = (
        event: MessageEvent<{ error?: string; digest: string; lines: string[] }>,
      ) => {
        lines.push(...event.data.lines);

        if (event.data.error) reject(new Error(event.data.error));
        else resolve(event.data.digest);
      };

      worker.onerror = (event) => reject(new Error(event.message));
      worker.postMessage({ directory, phaseName });
    });
  } finally {
    clearTimeout(timeout);
    worker.terminate();
  }
}

try {
  const before = await phase("prepare");
  const start = performance.now();
  const after = await phase("reload");

  if (before !== after) throw new Error("Row digests changed after worker termination");
  lines.push(
    `PASS clean worker reload and full-row comparison ${Math.round(performance.now() - start)} ms`,
  );
  await phase("interrupt");

  if ((await phase("recover")) !== before) throw new Error("Uncommitted pages became visible");
  lines.push("PASS killed writer recovered both committed branches");
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(directory);
  const heads = await dir.getFileHandle("heads");
  const length = (await heads.getFile()).size;

  if ((await phase("torn")) !== before || (await heads.getFile()).size !== length) {
    throw new Error("Torn head recovery failed");
  }

  lines.push("PASS torn final head discarded with identical row digests");

  await multiWorker(lines);
  lines.push("PASS " + navigator.userAgent);
} catch (error) {
  lines.push(`FAIL ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  const root = await navigator.storage.getDirectory();
  output.textContent = lines.join("\n");
  await root.removeEntry(directory, { recursive: true });
}
