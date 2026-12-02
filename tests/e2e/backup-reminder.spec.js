import { test, expect } from "./host.js";
import { seedLedger, sampleEntries } from "./sample.js";

test("backup reminders survive reload and only record confirmed full backups", async ({
  page,
  host,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "showSaveFilePicker", {
      configurable: true,
      value: async (options) => {
        if (window.sessionStorage.getItem("test-picker-mode") === "cancel")
          throw new DOMException("Canceled", "AbortError");
        return {
          async createWritable() {
            let content;
            return {
              async write(blob) {
                content = await blob.text();
              },
              async close() {
                window.testSavedFile = { name: options.suggestedName, content };
              },
              async abort() {
                content = undefined;
              },
            };
          },
        };
      },
    });
  });
  const action = (name) => page.getByRole("button", { name, exact: true });
  const remind = page.getByRole("complementary", {
    name: "Ledger backup reminder",
  });
  await page.goto(host.url);
  await expect
    .poll(() =>
      page.evaluate(
        async () => (await import("/client.js")).client.snapshot().status,
      ),
    )
    .toBe("synced");
  await expect(remind).toBeHidden();
  await seedLedger(page, sampleEntries().slice(0, 1));
  await expect(remind).toBeVisible();
  await page.evaluate(() =>
    sessionStorage.setItem("test-picker-mode", "cancel"),
  );
  await action("Back up now").click();
  await expect(remind).toBeVisible();
  await action("Remind me in a week").click();
  await expect(remind).toBeHidden();
  await page.reload();
  await expect(remind).toBeHidden();
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Connections" })
    .click();
  await expect(
    page.getByText("No saved backup recorded on this device."),
  ).toBeVisible();
  await page.evaluate(() => sessionStorage.setItem("test-picker-mode", "save"));
  await action("Export transactions CSV").click();
  await expect
    .poll(() => page.evaluate(() => window.testSavedFile?.name))
    .toMatch(/\.csv$/);
  await expect(
    page.getByText("No saved backup recorded on this device."),
  ).toBeVisible();
  await action("Export backup").click();
  await expect
    .poll(() => page.evaluate(() => window.testSavedFile?.name))
    .toMatch(/\.json$/);
  expect(
    await page.evaluate(
      () => JSON.parse(window.testSavedFile.content).entries[0].id,
    ),
  ).toBe("qa-0");
  await expect(page.getByText(/Last backup on this device was /)).toBeVisible();
  await page.reload();
  await expect(page.getByText(/Last backup on this device was /)).toBeVisible();
});
