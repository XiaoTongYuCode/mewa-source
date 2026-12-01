import assert from "node:assert/strict";
import test from "node:test";
import { paymentUrl, preparePaymentWindow } from "./payment-window";

const checkout = "https://openapi.alipay.com/gateway.do?order=fixture";

function browserFixture(mode: "normal" | "blocked" | "throws" | "navigation-error" = "normal") {
  const events: string[] = [];
  const popup = {
    closed: false,
    opener: {} as unknown,
    document: { title: "", body: { textContent: "", style: { cssText: "" } } },
    close() { this.closed = true; events.push("close"); },
    location: { replace(url: string) {
      if (mode === "navigation-error") throw new Error("Window unavailable");
      events.push(`replace:${url}`);
    } },
  };
  const browser = {
    open(url: string, target: string) {
      events.push(`open:${url}:${target}`);
      if (mode === "throws") throw new Error("Popup blocked");
      return mode === "blocked" ? null : popup;
    },
    location: { assign(url: string) { events.push(`assign:${url}`); } },
  } as unknown as Pick<Window, "open" | "location">;
  return { events, popup, browser };
}

test("reserves a detached waiting tab immediately and navigates it once when the order arrives", async () => {
  const { browser, events, popup } = browserFixture();
  const payment = preparePaymentWindow("Opening Alipay", "Please wait", browser);
  assert.deepEqual(events, ["open:about:blank:_blank"]);
  assert.equal(popup.opener, null);
  assert.equal(popup.document.title, "Opening Alipay");
  assert.equal(popup.document.body.textContent, "Please wait");
  await Promise.resolve();
  payment.navigate(checkout);
  payment.navigate(checkout);
  payment.close();
  assert.deepEqual(events, ["open:about:blank:_blank", `replace:${checkout}`]);
});

for (const mode of ["blocked", "throws", "navigation-error"] as const) {
  test(`opens payment in the current tab when the popup is ${mode}`, () => {
    const { browser, events } = browserFixture(mode);
    const payment = preparePaymentWindow("Opening", "Wait", browser);
    payment.navigate(checkout);
    payment.close();
    assert.equal(events.filter(e => e === `assign:${checkout}`).length, 1);
    assert.equal(events.some(e => e.startsWith("replace:")), false);
  });
}

test("failure or unmount closes the waiting tab and prevents a late response from navigating", () => {
  const { browser, events, popup } = browserFixture();
  const payment = preparePaymentWindow("Opening", "Wait", browser);
  payment.close();
  payment.close();
  payment.navigate(checkout);
  assert.equal(popup.closed, true);
  assert.deepEqual(events, ["open:about:blank:_blank", "close"]);
});

test("closing the payment tab manually does not redirect the original tab", () => {
  const { browser, events, popup } = browserFixture();
  const payment = preparePaymentWindow("Opening", "Wait", browser);
  popup.close();
  payment.navigate(checkout);
  payment.close();
  assert.deepEqual(events, ["open:about:blank:_blank", "close"]);
});

test("only HTTPS Alipay payment URLs without credentials can be opened", () => {
  assert.equal(paymentUrl(checkout), checkout);
  assert.equal(paymentUrl("https://openapi-sandbox.dl.alipaydev.com/gateway.do"), "https://openapi-sandbox.dl.alipaydev.com/gateway.do");
  for (const url of [null, "", "/relative", "javascript:alert(1)", "http://openapi.alipay.com/", "https://alipay.com.evil.test/", "https://evilalipay.com/", "https://user:pass@alipay.com/"]) {
    assert.equal(paymentUrl(url), null);
    const { browser, events } = browserFixture();
    const payment = preparePaymentWindow("Opening", "Wait", browser);
    payment.navigate(url ?? "");
    payment.close();
    assert.deepEqual(events, ["open:about:blank:_blank", "close"]);
  }
});
