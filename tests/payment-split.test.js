const test = require("node:test");
const assert = require("node:assert/strict");
const createPaymentHandlers = require("../lib/payment");
const { hashDeliveryCode } = require("../lib/tracking");
const { renderReceiptHtml } = require("../lib/receipt-renderer");

function createHandlers(secretKey = "sk_live_fake") {
  return createPaymentHandlers({
    DELIVERY_FEE: 500,
    PAYSTACK_SECRET_KEY: secretKey,
    PUBLIC_URL: "https://example.com",
  });
}

test("customer payment gross-up covers the standard local Paystack fee", () => {
  const handlers = createHandlers();

  assert.deepEqual(handlers.calculateCustomerPayment(2500), {
    processingFee: 140,
    total: 2640,
  });
});

test("customer payment gross-up respects Paystack's local fee cap", () => {
  const handlers = createHandlers();

  assert.deepEqual(handlers.calculateCustomerPayment(200000), {
    processingFee: 2000,
    total: 202000,
  });
});

test("Paystack transaction allocates food to the restaurant and fees to the platform", async () => {
  const handlers = createHandlers();
  const originalFetch = global.fetch;
  let requestBody;
  global.fetch = async (url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({
        status: true,
        data: { authorization_url: "https://pay" },
      }),
    };
  };

  try {
    await handlers.createPaystackTransaction(
      "buyer@example.com",
      2640,
      "order-1",
      { subaccount: "ACCT_restaurant", platformShare: 640 },
    );
    assert.equal(requestBody.amount, 264000);
    assert.equal(requestBody.subaccount, "ACCT_restaurant");
    assert.equal(requestBody.transaction_charge, 64000);
    assert.equal(requestBody.bearer, "account");
  } finally {
    global.fetch = originalFetch;
  }
});

test("Paystack test mode creates a payment link without live subaccount splits", async () => {
  const handlers = createHandlers("sk_test_fake");
  const originalFetch = global.fetch;
  let requestBody;
  global.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({
        status: true,
        data: { authorization_url: "https://pay" },
      }),
    };
  };

  try {
    const payment = await handlers.createPaystackTransaction(
      "buyer@example.com",
      2640,
      "order-1",
      { subaccount: "ACCT_live_restaurant", platformShare: 640 },
    );

    assert.equal(payment.authorization_url, "https://pay");
    assert.equal(handlers.isPaystackTestMode, true);
    assert.equal("subaccount" in requestBody, false);
    assert.equal("transaction_charge" in requestBody, false);
    assert.equal("bearer" in requestBody, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test("text fallback and receipt template include every order item and subtotal", () => {
  const handlers = createHandlers();
  const receiptData = {
    orderId: "order-1",
    vendorName: "Foodie Kitchen",
    items: [
      { title: "Jollof Rice", qty: 2, price: 2500 },
      { title: "Fried Plantain", qty: 1, price: 800 },
    ],
    subtotal: 5800,
    total: 6440,
    processingFee: 140,
    address: "1 Foodie Street",
    reference: "pay-1",
    paidAt: "2026-10-19T12:00:00.000Z",
  };

  const textReceipt = handlers.buildReceiptText(receiptData);
  const imageReceipt = renderReceiptHtml({
    orderId: receiptData.orderId,
    vendorName: receiptData.vendorName,
    items: [
      { name: "Jollof Rice", qty: 2, lineTotal: 5000 },
      { name: "Fried Plantain", qty: 1, lineTotal: 800 },
    ],
    subtotal: receiptData.subtotal,
    deliveryFee: 500,
    serviceFee: 140,
    total: receiptData.total,
    customerName: "Customer",
    customerPhone: "08035554521",
    deliveryAddress: receiptData.address,
    deliveryMethod: "delivery",
    paymentMethod: "Bank transfer",
    paymentReference: receiptData.reference,
    status: "paid",
    paidAt: receiptData.paidAt,
  });

  assert.match(textReceipt, /2 x Jollof Rice/);
  assert.match(textReceipt, /1 x Fried Plantain/);
  assert.match(textReceipt, /Items subtotal: ₦5,800/);
  assert.match(imageReceipt, /2 × Jollof Rice/);
  assert.match(imageReceipt, /1 × Fried Plantain/);
  assert.match(imageReceipt, /Subtotal:/i);
  assert.match(imageReceipt, /₦5,800/);
});

test("legacy text fallback omits unavailable optional details", () => {
  const receipt = createHandlers().buildReceiptText({
    orderId: "FD-1",
    vendorName: null,
    items: [],
    subtotal: 0,
    itemTitle: "Meal",
    qty: 1,
    unitPrice: 0,
    total: 0,
    processingFee: 0,
    deliveryFee: 0,
    address: null,
    reference: null,
    paidAt: "2026-11-30T08:10:00.000Z",
  });

  assert.doesNotMatch(receipt, /undefined|null|Restaurant:|Deliver to:|Ref:/);
});

test("payment success sends a delivery code and stores only its hash", async () => {
  const sentMessages = [];
  const paymentUpdates = [];
  let generatedReceipt;
  let receiptRenderCount = 0;
  const order = {
    id: "order-1",
    customer_phone: "2348098765432",
    customer_name: "Customer",
    restaurant_name: "Foodie Kitchen",
    items: [
      { title: "Jollof Rice", qty: 1, price: 2500 },
      { title: "Fried Plantain", qty: 1, price: 800 },
    ],
    subtotal: 3300,
    total: 3940,
    payment_processing_fee: 140,
    delivery_address: "1 Foodie Street",
    payment_status: "unpaid",
    vendor_id: null,
  };
  const supabase = {
    from(table) {
      assert.equal(table, "orders");
      let mode = "select";
      return {
        select() {
          mode = "select";
          return this;
        },
        update(values) {
          mode = "update";
          paymentUpdates.push(values);
          return this;
        },
        eq() {
          return mode === "update"
            ? Promise.resolve({ error: null })
            : this;
        },
        async maybeSingle() {
          return { data: order, error: null };
        },
      };
    },
    storage: {
      from(bucket) {
        assert.equal(bucket, "foodie-receipts");
        return {
          async upload(_path, buffer, options) {
            assert.equal(Buffer.isBuffer(buffer), true);
            assert.equal(options.contentType, "image/png");
            return { data: { path: _path }, error: null };
          },
        };
      },
    },
  };
  const handlers = createPaymentHandlers({
    DELIVERY_FEE: 500,
    PAYSTACK_SECRET_KEY: "sk_live_fake",
    PUBLIC_URL: "https://example.com",
    generateReceiptPNG: async (receiptData) => {
      generatedReceipt = receiptData;
      receiptRenderCount += 1;
      return Buffer.from("receipt png");
    },
    sendWhatsAppMessage: async (...args) => sentMessages.push(args),
    saveProfile: async () => {},
  });
  const originalLog = console.log;
  console.log = () => {};

  try {
    await handlers.handlePaystackChargeSuccess(
      { reference: "order-1", status: "success", channel: "bank_transfer" },
      supabase,
      null,
      () => ({ type: "interactive" }),
    );
  } finally {
    console.log = originalLog;
  }

  const codeMessage = sentMessages.find(
    ([phone, message]) =>
      phone === order.customer_phone &&
      message.body?.includes("delivery confirmation code"),
  );
  const code = codeMessage?.[1].body.match(/\*(\d{6})\*/)?.[1];
  const paymentUpdate = paymentUpdates.find((update) => update.delivery_code_hash);
  assert.ok(codeMessage);
  assert.match(code, /^\d{6}$/);
  assert.equal(paymentUpdate.delivery_code_hash, hashDeliveryCode(code));
  assert.equal(paymentUpdate.delivery_code_attempts, 0);
  assert.equal(paymentUpdate.delivery_code_hash.includes(code), false);
  assert.deepEqual(generatedReceipt.items, [
    { name: "Jollof Rice", qty: 1, lineTotal: 2500 },
    { name: "Fried Plantain", qty: 1, lineTotal: 800 },
  ]);
  assert.equal(generatedReceipt.serviceFee, 140);
  assert.equal(generatedReceipt.paymentMethod, "Bank transfer");
  assert.equal(receiptRenderCount, 1);
  assert.ok(paymentUpdates.some((update) => update.receipt_url));
  const customerReceipt = sentMessages.find(
    ([phone, message]) =>
      phone === order.customer_phone &&
      message.type === "text" &&
      message.body?.includes("*Receipt*"),
  );
  assert.match(customerReceipt[1].body, /Jollof Rice/);
  assert.match(customerReceipt[1].body, /Fried Plantain/);
  assert.match(customerReceipt[1].body, /Items subtotal: ₦3,300/);
});

test("receipt rendering retries once and falls back without blocking confirmation", async () => {
  const sentMessages = [];
  let renderCount = 0;
  const order = {
    id: "order-render-failure",
    customer_phone: "2348098765432",
    customer_name: "Customer",
    restaurant_name: "Foodie Kitchen",
    items: [{ title: "Jollof Rice", qty: 1, price: 2500 }],
    subtotal: 2500,
    total: 3000,
    payment_status: "unpaid",
    vendor_id: null,
  };
  const supabase = {
    from(table) {
      assert.equal(table, "orders");
      let mode = "select";
      return {
        select() {
          mode = "select";
          return this;
        },
        update() {
          mode = "update";
          return this;
        },
        eq() {
          return mode === "update"
            ? Promise.resolve({ error: null })
            : this;
        },
        async maybeSingle() {
          return { data: order, error: null };
        },
      };
    },
  };
  const handlers = createPaymentHandlers({
    DELIVERY_FEE: 500,
    PAYSTACK_SECRET_KEY: "sk_live_fake",
    generateReceiptPNG: async () => {
      renderCount += 1;
      throw new Error("browser unavailable");
    },
    sendWhatsAppMessage: async (...args) => {
      sentMessages.push(args);
      return "wamid-message";
    },
    saveProfile: async () => {},
  });
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;
  console.log = () => {};
  console.error = () => {};
  console.warn = () => {};

  try {
    await handlers.handlePaystackChargeSuccess(
      { reference: "order-render-failure", status: "success" },
      supabase,
      null,
    );
  } finally {
    console.log = originalLog;
    console.error = originalError;
    console.warn = originalWarn;
  }

  assert.equal(renderCount, 2);
  assert.match(sentMessages[0][1].body, /Payment Successful/);
  assert.match(sentMessages[1][1].body, /\*Receipt\*/);
});

test("unconfirmed payment events do not generate or store receipts", async () => {
  let rendered = false;
  const handlers = createPaymentHandlers({
    generateReceiptPNG: async () => {
      rendered = true;
      return Buffer.from("unexpected");
    },
  });

  assert.equal(
    await handlers.handlePaystackChargeSuccess(
      { reference: "order-pending", status: "pending" },
      null,
    ),
    null,
  );
  assert.equal(rendered, false);
});

test("duplicate paid events reuse an existing receipt instead of rendering again", async () => {
  const sentMessages = [];
  let renderCount = 0;
  const order = {
    id: "order-existing",
    customer_phone: "2348098765432",
    restaurant_name: "Foodie Kitchen",
    items: [{ title: "Jollof Rice", qty: 1, price: 2500 }],
    subtotal: 2500,
    total: 3000,
    payment_status: "paid",
    receipt_url: "https://example.com/api/tracking/receipt/order-existing",
    receipt_storage_path: "order-existing/receipt.png",
    receipt_sent_at: "2026-10-19T12:00:00.000Z",
    vendor_notified_at: "2026-10-19T12:00:00.000Z",
  };
  const supabase = {
    from(table) {
      assert.equal(table, "orders");
      return {
        select() {
          return this;
        },
        eq() {
          return this;
        },
        async maybeSingle() {
          return { data: order, error: null };
        },
      };
    },
  };
  const handlers = createPaymentHandlers({
    DELIVERY_FEE: 500,
    PAYSTACK_SECRET_KEY: "sk_live_fake",
    generateReceiptPNG: async () => {
      renderCount += 1;
      return Buffer.from("unexpected");
    },
    sendWhatsAppMessage: async (...args) => sentMessages.push(args),
  });

  await handlers.handlePaystackChargeSuccess(
    { reference: "order-existing", status: "success" },
    supabase,
    null,
  );

  assert.equal(renderCount, 0);
  assert.equal(sentMessages.length, 0);
});

test("duplicate paid events send the stored image when receipt delivery is pending", async () => {
  const sentMessages = [];
  let downloadedPath;
  let renderCount = 0;
  const order = {
    id: "order-pending-receipt",
    customer_phone: "2348098765432",
    restaurant_name: "Foodie Kitchen",
    items: [{ title: "Jollof Rice", qty: 1, price: 2500 }],
    subtotal: 2500,
    total: 3000,
    payment_status: "paid",
    receipt_url:
      "https://example.com/api/tracking/receipt/order-pending-receipt",
    receipt_storage_path: "order-pending-receipt/receipt.png",
    vendor_notified_at: "2026-10-19T12:00:00.000Z",
  };
  const supabase = {
    from(table) {
      assert.equal(table, "orders");
      let mode = "select";
      let updateValues;
      return {
        select() {
          mode = "select";
          return this;
        },
        update(values) {
          mode = "update";
          updateValues = values;
          return this;
        },
        eq() {
          if (mode === "update") {
            Object.assign(order, updateValues);
            return Promise.resolve({ error: null });
          }
          return this;
        },
        async maybeSingle() {
          return { data: order, error: null };
        },
      };
    },
    storage: {
      from(bucket) {
        assert.equal(bucket, "foodie-receipts");
        return {
          async download(path) {
            downloadedPath = path;
            return { data: new Blob(["stored png"]), error: null };
          },
        };
      },
    },
  };
  const handlers = createPaymentHandlers({
    DELIVERY_FEE: 500,
    PAYSTACK_SECRET_KEY: "sk_live_fake",
    PUBLIC_URL: "https://example.com",
    WHATSAPP_TOKEN: "test-token",
    WHATSAPP_PHONE_NUMBER_ID: "test-phone",
    WHATSAPP_API_VERSION: "v22.0",
    generateReceiptPNG: async () => {
      renderCount += 1;
      return Buffer.from("unexpected");
    },
    sendWhatsAppMessage: async (...args) => {
      sentMessages.push(args);
      return "wamid-receipt";
    },
  });
  const originalFetch = global.fetch;
  global.fetch = async (_url, options) => {
    assert.equal(options.body instanceof FormData, true);
    return { ok: true, json: async () => ({ id: "media-stored" }) };
  };

  try {
    await handlers.handlePaystackChargeSuccess(
      { reference: "order-pending-receipt", status: "success" },
      supabase,
      null,
    );
  } finally {
    global.fetch = originalFetch;
  }

  assert.equal(renderCount, 0);
  assert.equal(downloadedPath, order.receipt_storage_path);
  assert.equal(
    sentMessages.find(([, message]) => message.type === "image")?.[1].mediaId,
    "media-stored",
  );
  assert.ok(order.receipt_sent_at);
});

test("paid orders retry vendor notification until WhatsApp confirms delivery", async () => {
  const vendor = { phone: "2348012345678" };
  const order = {
    id: "order-2",
    customer_phone: "2348098765432",
    restaurant_name: "Foodie Kitchen",
    items: [{ title: "Jollof Rice", qty: 1, price: 2500 }],
    subtotal: 2500,
    total: 3140,
    payment_processing_fee: 140,
    delivery_address: "1 Foodie Street",
    payment_status: "paid",
    receipt_url: "https://example.com/api/tracking/receipt/order-2",
    receipt_storage_path: "order-2/receipt.png",
    receipt_sent_at: "2026-10-19T12:00:00.000Z",
    paid_at: "2026-10-19T12:00:00.000Z",
    vendor_id: "vendor-1",
    vendor_notified_at: null,
  };
  const sentMessages = [];
  const orderUpdates = [];
  let sendAttempt = 0;
  const supabase = {
    from(table) {
      assert.equal(table, "orders");
      let mode = "select";
      let updateValues;
      return {
        select() {
          mode = "select";
          return this;
        },
        update(values) {
          mode = "update";
          updateValues = values;
          orderUpdates.push(values);
          return this;
        },
        eq() {
          if (mode === "update") {
            Object.assign(order, updateValues);
            return Promise.resolve({ error: null });
          }
          return this;
        },
        async maybeSingle() {
          return { data: order, error: null };
        },
      };
    },
  };
  const handlers = createPaymentHandlers({
    DELIVERY_FEE: 500,
    PAYSTACK_SECRET_KEY: "sk_live_fake",
    PUBLIC_URL: "https://example.com",
    getVendorRecordById: async () => vendor,
    sendWhatsAppMessage: async (...args) => {
      sentMessages.push(args);
      sendAttempt += 1;
      return sendAttempt === 1 ? null : `wamid-${sendAttempt}`;
    },
    saveProfile: async () => {},
  });
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};

  try {
    await assert.rejects(
      handlers.handlePaystackChargeSuccess(
        { reference: "order-2", status: "success" },
        supabase,
        null,
        () => ({ type: "interactive" }),
      ),
      /WhatsApp did not confirm the order receipt/,
    );
    assert.equal(order.vendor_notified_at, null);

    await handlers.handlePaystackChargeSuccess(
      { reference: "order-2", status: "success" },
      supabase,
      null,
      () => ({ type: "interactive" }),
    );
    await handlers.handlePaystackChargeSuccess(
      { reference: "order-2", status: "success" },
      supabase,
      null,
      () => ({ type: "interactive" }),
    );
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }

  assert.equal(sentMessages.length, 3);
  assert.ok(sentMessages.every(([phone]) => phone === vendor.phone));
  assert.match(sentMessages[0][1].body, /Jollof Rice/);
  assert.equal(sentMessages[2][1].type, "interactive");
  assert.ok(order.vendor_notified_at);
  assert.equal(orderUpdates.length, 1);
  assert.ok(orderUpdates[0].vendor_notified_at);
});