export function paymentUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      ["alipay.com", "alipaydev.com"].some(
        (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
      )
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** Called synchronously from the purchase click, before requesting the order. */
export function preparePaymentWindow(
  title: string,
  message: string,
  browser: Pick<Window, "open" | "location"> = window,
) {
  let popup: Window | null = null;
  let finished = false;
  try {
    popup = browser.open("about:blank", "_blank");
    if (popup) {
      popup.opener = null;
      popup.document.title = title;
      popup.document.body.textContent = message;
      popup.document.body.style.cssText =
        "margin:0;min-height:100vh;display:grid;place-items:center;font:16px system-ui;color:#545b66;background:#f8f9fb";
    }
  } catch {
    popup?.close();
    popup = null;
  }
  return {
    navigate(value: string) {
      const url = paymentUrl(value);
      if (finished || !url) return;
      finished = true;
      if (popup) {
        // Closing the waiting tab cancels automatic navigation, not the order.
        if (popup.closed) return;
        try {
          popup.location.replace(url);
          return;
        } catch {
          popup.close();
        }
      }
      // Popup blockers still allow one-click payment in the original tab.
      browser.location.assign(url);
    },
    close() {
      if (finished) return;
      finished = true;
      popup?.close();
    },
  };
}
