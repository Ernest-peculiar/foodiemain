const test = require("node:test");
const assert = require("node:assert/strict");
const {
  formatCurrency,
  formatDate,
  maskPhone,
  optionalRow,
  renderReceiptHtml,
} = require("../lib/receipt-renderer");

test("formats Naira without unnecessary kobo and keeps nonzero kobo", () => {
  assert.equal(formatCurrency(15000), "₦15,000");
  assert.equal(formatCurrency(15000.5), "₦15,000.50");
});

test("formats payment dates in Lagos time with a 12-hour clock", () => {
  assert.deepEqual(formatDate("2026-11-30T08:10:00.000Z"), {
    date: "30/11/2026",
    time: "09:10 AM",
  });
  assert.equal(formatDate("not-a-date"), null);
});

test("masks phone numbers to only their final four digits", () => {
  assert.equal(maskPhone("+234 803 555 4521"), "•••• 4521");
  assert.equal(maskPhone(""), "");
});

test("omits missing rows and escapes dynamic values", () => {
  assert.equal(optionalRow("Address:", null), "");
  const html = renderReceiptHtml({
    orderId: "FD-1",
    vendorName: "<img src=x onerror=alert(1)>",
    items: [{ name: "Rice & <script>alert(1)</script>", qty: 1, lineTotal: 1000 }],
    subtotal: 1000,
    deliveryFee: 0,
    serviceFee: 0,
    total: 1000,
    deliveryMethod: "pickup",
    paymentMethod: "",
    paymentReference: null,
    status: "paid",
    paidAt: "2026-11-30T08:10:00.000Z",
  });

  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /Rice &amp; &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /Payment method:<\/span>/);
  assert.doesNotMatch(html, /Reference:<\/span>/);
  assert.doesNotMatch(html, /Discount:<\/span>/);
  assert.doesNotMatch(html, /Rider:<\/span>/);
});

test("renders every item row and leaves long text available to wrap", () => {
  const items = Array.from({ length: 20 }, (_, index) => ({
    name: `Long meal name ${index} `.repeat(8),
    qty: 1,
    lineTotal: 1000,
  }));
  const html = renderReceiptHtml({
    orderId: "FD-20",
    vendorName: "Restaurant",
    items,
    subtotal: 20000,
    deliveryFee: 0,
    serviceFee: 0,
    total: 20000,
    customerName: "Customer",
    customerPhone: "08035554521",
    deliveryAddress: "Long delivery address ".repeat(20),
    deliveryMethod: "delivery",
    status: "paid",
  });

  assert.equal((html.match(/<div class="row"><span>1 ×/g) || []).length, 20);
  assert.match(html, /overflow-wrap:anywhere/);
});
