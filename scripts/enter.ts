import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Base64 } from "effect/encoding";
import { Digest } from "effect/crypto";
import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, Redacted, Stream } from "effect";
import { Argument, Command } from "effect/cli";
import { Playwright, chromium } from "effect-playwright";
import { DevEntry } from "./dev-entry.ts";

export const run = Effect.fn("Enter.run")(
  function* (entry: DevEntry.Entry) {
    const playwright = yield* Playwright.Playwright;
    const certificate = yield* certificateArgs(entry.caCertificate);

    const browser = yield* playwright.launchScoped(chromium, {
      headless: false,
      args: [
        // HTTP/1 limits concurrent Vite module requests through Portless.
        "--disable-http2",
        // Required to discover the allocated debugging port via Browser.getBrowserCommandLine.
        "--enable-automation",
        "--remote-debugging-port=0",
        ...certificate,
      ],
    });

    yield* Console.log(`Browser inspection: ${yield* inspectionUrl(browser)}`);

    const context = yield* browser.newContext();
    context.setDefaultTimeout(120_000);
    yield* context.addCookies([
      {
        name: "session",
        value: Redacted.value(entry.sessionToken),
        url: entry.origin,
        httpOnly: true,
        secure: entry.origin.startsWith("https:"),
        sameSite: "Lax",
      },
    ]);
    const page = yield* context.newPage;

    const unlockForm = page.locator("main").filter({ hasText: `Unlock ${entry.graphName}` });

    const password = unlockForm.getByLabel("Password", { exact: true });

    // Reloads discard the graph key. Keep using the normal password form.
    const unlock = Effect.gen(function* () {
      yield* password.waitFor({ state: "visible", timeout: 0 });
      yield* password.fill(Redacted.value(entry.graphPassword));
      yield* unlockForm.getByRole("button", { name: "Unlock graph", exact: true }).click();
      yield* password.waitFor({ state: "hidden" });
    }).pipe(Effect.forever);

    const open = Effect.gen(function* () {
      yield* page.goto(entry.origin);
      yield* page
        .getByRole("button", { name: /Open$/ })
        .filter({ hasText: entry.graphName })
        .click();
      yield* page
        .locator('[data-sync-state="Ready"][data-sync-pending="false"]')
        .waitFor({ state: "attached" });
      yield* page.locator('[contenteditable="true"]').first().waitFor({ state: "visible" });
      yield* Console.log("Demo graph is open and synced. Close Chromium or press Ctrl-C to exit.");
      yield* Effect.never;
    });

    const closed = Effect.raceFirst(
      page.eventStream("close").pipe(Stream.runHead),
      browser.eventStream("disconnected").pipe(Stream.runHead),
    );

    yield* Effect.raceFirst(closed, Effect.raceFirst(unlock, open)).pipe(
      Effect.catch((error) => {
        return page.isClosed() || !browser.isConnected() ? Effect.void : Effect.fail(error);
      }),
    );
  },
  Effect.mapError(
    () => new Error("Could not enter the demo graph. Check that its dev server is running."),
  ),
);

const inspectionUrl = Effect.fn("Enter.inspectionUrl")(function* (browser: Playwright.Browser) {
  return yield* browser.use(async (nativeBrowser) => {
    const session = await nativeBrowser.newBrowserCDPSession();

    try {
      const command = await session.send("Browser.getBrowserCommandLine");
      const directory = command.arguments.find((arg) => arg.startsWith("--user-data-dir="));

      if (!directory) throw new Error("Missing Chromium data directory");

      const [port] = (
        await readFile(
          join(directory.slice("--user-data-dir=".length), "DevToolsActivePort"),
          "utf8",
        )
      ).split("\n");

      return `http://127.0.0.1:${port}`;
    } finally {
      await session.detach();
    }
  });
});

const certificateArgs = Effect.fn("Enter.certificateArgs")(function* (pem: string | undefined) {
  if (!pem) return [];
  const key = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
  const digest = yield* Digest.Digest;
  const fingerprint = Base64.encode(yield* digest.digest(Digest.sha256, key));

  return [`--ignore-certificate-errors-spki-list=${fingerprint}`];
});

const cli = Command.make(
  "enter",
  {
    id: Argument.String("id").pipe(Argument.withSchema(DevEntry.Id)),
  },
  ({ id }) => DevEntry.read(id).pipe(Effect.flatMap(run)),
);

if (import.meta.main) {
  NodeRuntime.runMain(
    Command.run(cli, { version: "0.0.0" }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.provide(NodeCrypto.layer),
      Effect.provide(Playwright.layer),
    ),
  );
}
