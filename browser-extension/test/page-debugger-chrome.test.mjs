import assert from "node:assert/strict";
import test from "node:test";

import { createChromeBridge } from "./support/chromeBridge.mjs";

const HTML = `<!doctype html><html lang="en"><title>Shop</title><body>
<iframe sandbox="allow-scripts" srcdoc="<script>console.log('from another origin')</script>"></iframe>
<script>
  console.log("cart loaded", { items: 2 });
  console.warn("login password=hunter2 Bearer abc.def");
  setTimeout(() => { throw new TypeError("total is not a function"); });
  fetch("/missing?session=private");
</script></body></html>`;

test(
  "an agent reads the console and runs approved JavaScript in real Chrome",
  { skip: !process.env.CHROME_BIN, timeout: 90_000 },
  async (t) => {
    const bridge = await createChromeBridge(t, HTML);
    const tabHandle = await bridge.tabHandle();
    const run = (code) =>
      bridge.request({ kind: "run-javascript", tabHandle, code });
    bridge.approvals.length = 0;

    await t.test("console output is scoped and redacted", async () => {
      const result = await bridge.request({ kind: "read-console", tabHandle });
      assert.equal(result.ok, true, JSON.stringify(result));
      const { entries } = result.console;
      const text = entries.map((entry) => entry.text).join("\n");
      assert.match(text, /cart loaded.*items: 2/);
      assert.match(text, /TypeError: total is not a function/);
      assert.match(text, /404/);
      assert.match(text, /password=\[redacted\] Bearer \[redacted\]/);
      assert.doesNotMatch(
        JSON.stringify(entries),
        /hunter2|abc\.def|session=private|another origin/,
      );
      assert.equal(bridge.approvals.length, 0);
    });

    await t.test("the exact code is approved before it runs", async () => {
      const code = 'document.title = "Changed";\ndocument.title';
      bridge.state.approve = async () => {
        assert.equal(await bridge.page.title(), "Shop");
        return true;
      };
      assert.deepEqual(await run(code), {
        ok: true,
        evaluation: { threw: false, text: "Changed", truncated: false },
      });
      assert.equal(bridge.approvals.length, 1);
      assert.deepEqual(bridge.approvals[0].details.slice(-2), [
        '1: document.title = "Changed";',
        "2: document.title",
      ]);
      assert.ok(
        bridge.audit.some(
          (entry) =>
            entry.actionType === "run-javascript" &&
            /^[0-9a-f]{64}$/.test(entry.planHash),
        ),
      );
      assert.doesNotMatch(JSON.stringify(bridge.audit), /document\.title/);
    });

    await t.test("values, promises and errors are returned", async () => {
      bridge.state.approve = async () => true;
      const value = await run("Promise.resolve({ total: 3 })");
      assert.equal(value.evaluation.text, '{"total":3}');
      const thrown = await run('throw new Error("broken")');
      assert.equal(thrown.evaluation.threw, true);
      assert.match(thrown.evaluation.text, /^Error: broken/);
      const long = await run('"\\u0001".repeat(50000)');
      assert.equal(long.evaluation.truncated, true);
    });

    await t.test("denied and unsafe scripts never run", async () => {
      bridge.state.approve = async () => false;
      assert.equal((await run('document.title = "Denied"')).ok, false);
      bridge.approvals.length = 0;
      const secret = await run('"${{ secrets.TOKEN }}"');
      assert.equal(secret.code, "sensitive-field");
      const long = await run("1;\n".repeat(31));
      assert.equal(long.code, "unsupported");
      assert.equal(bridge.approvals.length, 0);
      assert.equal(await bridge.page.title(), "Changed");
    });

    await t.test("hidden characters are shown in the approval", async () => {
      bridge.state.approve = async () => false;
      await run('"a\u202eb"');
      assert.equal(bridge.approvals.at(-1).details.at(-1), '1: "a\\u{202e}b"');
    });

    await t.test("Stop ends a script that is still waiting", async () => {
      bridge.state.approve = async () => true;
      const pending = run("window.started = true; new Promise(() => {})");
      await bridge.page.waitForFunction("window.started === true", {
        polling: 50,
      });
      const stoppedAt = performance.now();
      await bridge.ui("ui:stop");
      assert.equal((await pending).ok, false);
      assert.ok(performance.now() - stoppedAt < 3000);
      const after = await bridge.request({ kind: "read-console", tabHandle });
      assert.equal(after.ok, false);
    });
  },
);
