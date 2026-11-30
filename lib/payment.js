// Payment processing and receipt generation
// Handles Paystack integration, receipt creation, and order confirmation

const crypto = require("crypto");
const { hashDeliveryCode } = require("./tracking");
const receiptRenderer = require("./receipt-renderer");

module.exports = function createPaymentHandlers(dependencies) {
  const {
    DELIVERY_FEE,
    WHATSAPP_TOKEN,
    WHATSAPP_PHONE_NUMBER_ID,
    WHATSAPP_API_VERSION,
    PAYSTACK_SECRET_KEY,
    PUBLIC_URL,
    sendWhatsAppMessage,
    saveProfile,
    getVendorRecordById,
    generateReceiptPNG: injectedReceiptRenderer,
  } = dependencies;
  const renderReceiptPNG =
    injectedReceiptRenderer || receiptRenderer.generateReceiptPNG;
  const isPaystackTestMode = /^sk_test_/i.test(PAYSTACK_SECRET_KEY || "");

  // ============================================
  // AMOUNT FORMATTING
  // ============================================

  function getRoundedAmount(amount) {
    return Math.round(amount * 100);
  }

  function calculateCustomerPayment(baseAmount) {
    const baseAmountKobo = getRoundedAmount(baseAmount);
    let totalAmountKobo = baseAmountKobo;

    for (let attempt = 0; attempt < 12; attempt += 1) {
      const percentageFeeKobo = Math.ceil(totalAmountKobo * 0.015);
      const fixedFeeKobo = totalAmountKobo < 250000 ? 0 : 10000;
      const feeKobo = Math.min(
        Math.ceil((percentageFeeKobo + fixedFeeKobo) / 100) * 100,
        200000,
      );
      const nextTotalKobo = baseAmountKobo + feeKobo;
      if (nextTotalKobo === totalAmountKobo) break;
      totalAmountKobo = nextTotalKobo;
    }

    return {
      processingFee: (totalAmountKobo - baseAmountKobo) / 100,
      total: totalAmountKobo / 100,
    };
  }

  // ============================================
  // PAYSTACK INTEGRATION
  // ============================================

  async function createPaystackTransaction(
    email,
    amount,
    reference,
    split = null,
  ) {
    if (!PAYSTACK_SECRET_KEY) {
      console.warn(
        "PAYSTACK_SECRET_KEY is not configured — cannot create a payment link.",
      );
      return null;
    }

    try {
      const response = await fetch(
        "https://api.paystack.co/transaction/initialize",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            email,
            amount: getRoundedAmount(amount),
            currency: "NGN",
            reference,
            callback_url: `${PUBLIC_URL}/paystack/callback`,
            ...(!isPaystackTestMode && split?.subaccount
              ? {
                  subaccount: split.subaccount,
                  transaction_charge: getRoundedAmount(split.platformShare),
                  bearer: "account",
                }
              : {}),
          }),
        },
      );

      const data = await response.json().catch(() => null);

      if (!response.ok) {
        console.error(
          `Paystack initialize failed (status ${response.status}):`,
          data?.message || JSON.stringify(data),
        );
        return null;
      }

      if (data?.status && data?.data) return data.data;

      console.error(
        "Paystack initialize returned 2xx but an unexpected body:",
        JSON.stringify(data),
      );
      return null;
    } catch (error) {
      console.error("Paystack initialize failed (network/exception):", error);
      return null;
    }
  }

  // ============================================
  // RECEIPT GENERATION
  // ============================================

  function normalizeReceiptItems(items, fallback) {
    const receiptItems =
      Array.isArray(items) && items.length > 0
        ? items
        : [{ title: fallback.itemTitle, qty: fallback.qty, price: fallback.unitPrice }];

    return receiptItems.map((item) => ({
      title: String(item.title || item.name || "your order"),
      qty: Number(item.qty) || 1,
      price: Number(item.price) || 0,
    }));
  }

  async function generateReceiptPNG(receiptData) {
    return renderReceiptPNG(receiptData);
  }

  async function storeReceiptPNG(orderRow, supabase, pngBuffer) {
    const storagePath = `${orderRow.id}/receipt.png`;
    const { error: uploadError } = await supabase.storage
      .from("foodie-receipts")
      .upload(storagePath, pngBuffer, {
        contentType: "image/png",
        cacheControl: "31536000",
        upsert: true,
      });

    if (uploadError) throw uploadError;

    const receiptUrl = PUBLIC_URL
      ? new URL(
          `/api/tracking/receipt/${encodeURIComponent(orderRow.id)}`,
          PUBLIC_URL,
        ).toString()
      : `/api/tracking/receipt/${encodeURIComponent(orderRow.id)}`;
    const { error: updateError } = await supabase
      .from("orders")
      .update({
        receipt_url: receiptUrl,
        receipt_storage_path: storagePath,
      })
      .eq("id", orderRow.id);

    if (updateError) throw updateError;

    orderRow.receipt_url = receiptUrl;
    orderRow.receipt_storage_path = storagePath;
    return receiptUrl;
  }

  async function createReceiptIfNeeded(orderRow, supabase, receiptData) {
    if (orderRow.receipt_url && orderRow.receipt_storage_path) {
      return { url: orderRow.receipt_url, buffer: null };
    }

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const pngBuffer = await generateReceiptPNG(receiptData);
        const url = await storeReceiptPNG(orderRow, supabase, pngBuffer);
        return { url, buffer: pngBuffer };
      } catch (error) {
        console.error(
          `Receipt generation/storage attempt ${attempt} of 2 failed for order ${orderRow.id}:`,
          error.message || error,
        );
      }
    }

    return null;
  }

  async function sendCustomerReceipt(
    customerPhone,
    orderId,
    receiptMediaId,
    receiptText,
  ) {
    if (!customerPhone) return false;

    let receiptImageSent = false;
    if (receiptMediaId) {
      try {
        const messageId = await sendWhatsAppMessage(customerPhone, {
          type: "image",
          mediaId: receiptMediaId,
          caption: `🧾 Receipt for order ${orderId}`,
        });
        receiptImageSent = Boolean(messageId);
      } catch (error) {
        console.error(
          `Could not send receipt image for order ${orderId}:`,
          error.message || error,
        );
      }
    }

    if (!receiptImageSent) {
      try {
        const messageId = await sendWhatsAppMessage(customerPhone, {
          type: "text",
          body: receiptText,
        });
        return Boolean(messageId);
      } catch (error) {
        console.error(
          `Could not send text receipt fallback for order ${orderId}:`,
          error.message || error,
        );
        return false;
      }
    }

    return true;
  }

  async function sendStoredReceiptToCustomer(
    orderRow,
    supabase,
    storedReceipt,
    receiptText,
    receiptMediaId = null,
    mediaUploadAttempted = false,
  ) {
    if (!orderRow.customer_phone || orderRow.receipt_sent_at) return receiptMediaId;

    let pngBuffer = storedReceipt?.buffer || null;
    if (!pngBuffer && orderRow.receipt_storage_path) {
      try {
        const { data, error } = await supabase.storage
          .from("foodie-receipts")
          .download(orderRow.receipt_storage_path);
        if (error) throw error;
        if (!data) throw new Error("Receipt image storage returned no file.");
        pngBuffer = Buffer.from(await data.arrayBuffer());
      } catch (error) {
        console.error(
          `Could not retrieve stored receipt for order ${orderRow.id}:`,
          error.message || error,
        );
      }
    }

    if (!mediaUploadAttempted && !receiptMediaId && pngBuffer) {
      try {
        receiptMediaId = await uploadWhatsAppMedia(
          pngBuffer,
          "image/png",
          `foodie-receipt-${orderRow.id}.png`,
        );
      } catch (error) {
        console.error(
          `Could not upload receipt image for order ${orderRow.id}:`,
          error.message || error,
        );
      }
    }

    const sent = await sendCustomerReceipt(
      orderRow.customer_phone,
      orderRow.id,
      receiptMediaId,
      receiptText,
    );
    if (sent) {
      const sentAt = new Date().toISOString();
      try {
        const { error } = await supabase
          .from("orders")
          .update({ receipt_sent_at: sentAt })
          .eq("id", orderRow.id);
        if (error) throw error;
        orderRow.receipt_sent_at = sentAt;
      } catch (error) {
        console.error(
          `Could not record receipt delivery for order ${orderRow.id}:`,
          error.message || error,
        );
      }
    }
    return receiptMediaId;
  }

  function getReceiptItems(items) {
    return items
      .filter((item) => item && typeof item === "object")
      .map((item) => {
        const qty = Number(item.qty) || 1;
        const lineTotal =
          item.lineTotal == null
            ? (Number(item.price) || 0) * qty
            : Number(item.lineTotal);
        return {
          name: String(item.name || item.title || ""),
          qty,
          lineTotal,
        };
      });
  }

  function getPaymentMethod(data) {
    const channel = String(
      data?.channel || data?.authorization?.channel || "",
    )
      .trim()
      .replace(/[_-]+/g, " ");
    if (!channel) return "Paystack";
    const normalized = channel.toLowerCase();
    const labels = {
      bank_transfer: "Bank transfer",
      "bank transfer": "Bank transfer",
      mobile_money: "Mobile money",
      "mobile money": "Mobile money",
      ussd: "USSD",
      qr: "QR",
      eft: "EFT",
    };
    return labels[normalized] || `${normalized[0].toUpperCase()}${normalized.slice(1)}`;
  }

  async function uploadWhatsAppMedia(buffer, mimeType, filename) {
    if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
      console.warn(
        "WhatsApp credentials are not configured — cannot upload media.",
      );
      return null;
    }

    const url = `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/media`;

    try {
      const form = new FormData();
      form.append("messaging_product", "whatsapp");
      form.append("type", mimeType);
      form.append("file", new Blob([buffer], { type: mimeType }), filename);

      const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` },
        body: form,
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.id) {
        console.error("Failed to upload media to WhatsApp:", data);
        return null;
      }

      return data.id;
    } catch (error) {
      console.error(
        "WhatsApp media upload failed (network/exception):",
        error.message || error,
      );
      return null;
    }
  }

  function buildPaymentSuccessPage() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Payment Successful — Foodie</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: #FFC72C;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 100vh;
    padding: 24px;
    text-align: center;
  }
  .card {
    max-width: 420px;
    width: 100%;
    background: #fff;
    border-radius: 16px;
    padding: 36px 28px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.08);
  }
  .check { font-size: 40px; margin-bottom: 8px; }
  h1 { font-size: 20px; color: #222; margin: 0 0 10px; }
  p { color: #555; font-size: 15px; margin: 0; line-height: 1.5; }
</style>
</head>
<body>
  <div class="card">
    <div class="check">✅</div>
    <h1>Payment received</h1>
    <p>Your receipt and order confirmation have been sent to you on WhatsApp. You can safely close this page.</p>
  </div>
</body>
</html>`;
  }

  function buildReceiptText({
    orderId,
    vendorName,
    items,
    subtotal,
    itemTitle,
    qty,
    unitPrice,
    total,
    processingFee,
    deliveryFee = DELIVERY_FEE,
    address,
    reference,
    paidAt,
  }) {
    const date = new Date(paidAt || Date.now()).toLocaleString("en-NG", {
      dateStyle: "medium",
      timeStyle: "short",
    });
    const receiptItems = normalizeReceiptItems(items, {
      itemTitle,
      qty,
      unitPrice,
    });
    const itemSubtotal =
      Number(subtotal) ||
      receiptItems.reduce((sum, item) => sum + item.qty * item.price, 0);
    const detailLine = (label, value) =>
      value == null || String(value).trim() === ""
        ? ""
        : `${label}: ${value}`;
    const details = [
      detailLine("Restaurant", vendorName),
      detailLine("Deliver to", address),
      detailLine("Paid", date),
      detailLine("Ref", reference),
    ]
      .filter(Boolean)
      .join("\n");

    return (
      `🧾 *Receipt*${orderId ? ` — Order ${orderId}` : ""}\n\n` +
      receiptItems
        .map(
          (item) =>
            `${item.qty} x ${item.title} — ₦${item.price.toLocaleString("en-US")} each (₦${(item.qty * item.price).toLocaleString("en-US")})`,
        )
        .join("\n") +
      `\nItems subtotal: ₦${itemSubtotal.toLocaleString("en-US")}\n` +
      `Delivery fee: ₦${Number(deliveryFee).toLocaleString("en-US")}\n` +
      (Number(processingFee) > 0
        ? `Payment processing fee: ₦${Number(processingFee).toLocaleString("en-US")}\n`
        : "") +
      `*Total paid: ₦${total.toLocaleString("en-US")}*\n\n` +
      `${details}\n\n` +
      `Thanks for ordering with Foodie! 🙏`
    );
  }

  async function notifyVendorOfPaidOrder(
    orderRow,
    receiptText,
    receiptMediaId,
    itemTitle,
    supabase,
    ORDER_NOTIFY_NUMBER,
    getVendorPrepTimeButtonsReply,
  ) {
    let vendorPhone = null;
    if (orderRow.vendor_id) {
      const vendorRecord = await getVendorRecordById(orderRow.vendor_id);
      vendorPhone = vendorRecord?.phone || null;
    }
    const vendorTarget = vendorPhone || ORDER_NOTIFY_NUMBER;

    if (!vendorTarget) {
      console.warn(
        `No vendor phone or ORDER_NOTIFY_NUMBER configured for paid order ${orderRow.id}.`,
      );
      if (orderRow.vendor_id) {
        throw new Error(
          `Cannot notify vendor for paid order ${orderRow.id}: no recipient phone is available.`,
        );
      }
      return;
    }

    console.log(
      `→ Sending paid order ${orderRow.id} to ${vendorPhone ? "vendor" : "ORDER_NOTIFY_NUMBER"} (${vendorTarget}).`,
    );
    const receiptMessageId = await sendWhatsAppMessage(vendorTarget, {
      type: "text",
      body: receiptText,
    });
    if (!receiptMessageId) {
      throw new Error(
        `WhatsApp did not confirm the order receipt sent to ${vendorTarget}.`,
      );
    }

    if (receiptMediaId) {
      await sendWhatsAppMessage(vendorTarget, {
        type: "image",
        mediaId: receiptMediaId,
        caption: `🧾 Receipt for order ${orderRow.id}`,
      });
    }

    const prepMessageId = await sendWhatsAppMessage(
      vendorTarget,
      getVendorPrepTimeButtonsReply(
        orderRow.id,
        `New order — ${itemTitle}. Choose how long it'll take to prepare:`,
      ),
    );
    if (!prepMessageId) {
      throw new Error(
        `WhatsApp did not confirm the prep-time prompt sent to ${vendorTarget}.`,
      );
    }

    const { error } = await supabase
      .from("orders")
      .update({ vendor_notified_at: new Date().toISOString() })
      .eq("id", orderRow.id);
    if (error) {
      throw new Error(
        `Vendor was messaged for order ${orderRow.id}, but notification status could not be saved: ${error.message}`,
      );
    }
  }

  // ============================================
  // CHARGE CONFIRMATION HANDLER
  // ============================================

  async function handlePaystackChargeSuccess(
    data,
    supabase,
    ORDER_NOTIFY_NUMBER,
    getVendorPrepTimeButtonsReply,
  ) {
    const reference = data?.reference;
    if (data?.status !== "success") {
      console.warn(
        `Ignoring unconfirmed payment event for reference ${reference || "(none)"}.`,
      );
      return null;
    }
    console.log(
      `→ handlePaystackChargeSuccess called with reference=${reference}`,
    );

    if (!reference) {
      console.error(
        "🔴 No reference on the Paystack payload — cannot look up an order.",
      );
      return null;
    }
    if (!supabase) {
      console.error(
        "🔴 Supabase is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing) — cannot look up or update the order, so no receipt can be sent.",
      );
      return null;
    }

    let { data: orderRow, error } = await supabase
      .from("orders")
      .select("*")
      .eq("paystack_reference", reference)
      .maybeSingle();

    if (error) {
      console.warn(
        `⚠️ Lookup by paystack_reference failed (${error.message}) — falling back to lookup by id. If this persists, run migrations/002_orders_payment_columns.sql.`,
      );
    }

    if (!orderRow) {
      const fallback = await supabase
        .from("orders")
        .select("*")
        .eq("id", reference)
        .maybeSingle();
      orderRow = fallback.data;
      error = fallback.error;
    }

    if (error) {
      console.error(
        "Failed to look up order for Paystack reference",
        reference,
        error.message,
      );
      throw error;
    }
    if (!orderRow) {
      console.warn(
        `🔴 No order found for Paystack reference ${reference} (checked both paystack_reference and id) — ignoring webhook. Check that the order row's id/paystack_reference actually matches this reference.`,
      );
      return null;
    }

    console.log(
      `✅ Order resolved: id=${orderRow.id} customer_phone=${orderRow.customer_phone || "(none!)"} payment_status=${orderRow.payment_status}`,
    );
    if (!orderRow.customer_phone) {
      console.error(
        "🔴 orderRow.customer_phone is empty — the receipt/confirmation cannot be sent to WhatsApp because there is no phone number on the order row.",
      );
    }

    const alreadyPaid = orderRow.payment_status === "paid";
    const items = Array.isArray(orderRow.items) ? orderRow.items : [];
    const firstItem = items[0] || {};
    const itemTitle = firstItem.title || "your order";
    const qty = firstItem.qty || 1;
    const unitPrice = firstItem.price || 0;
    const deliveryFee = Number(orderRow.delivery_fee ?? DELIVERY_FEE);
    const serviceFee = Number(orderRow.payment_processing_fee) || 0;
    const subtotal =
      Number(orderRow.subtotal) ||
      items.reduce(
        (sum, item) =>
          sum + (Number(item.price) || 0) * (Number(item.qty) || 1),
        0,
      );
    const total =
      Number(orderRow.total) ||
      subtotal + deliveryFee + serviceFee;
    const paidAt = orderRow.paid_at || new Date().toISOString();
    let riderName = orderRow.rider_name || null;
    if (!riderName && orderRow.driver_id) {
      try {
        const { data: rider, error: riderError } = await supabase
          .from("drivers")
          .select("name")
          .eq("id", orderRow.driver_id)
          .maybeSingle();
        if (riderError) throw riderError;
        riderName = rider?.name || null;
      } catch (error) {
        console.warn(
          `Could not load rider name for receipt on order ${orderRow.id}:`,
          error.message || error,
        );
      }
    }
    const receiptData = {
      orderId: String(orderRow.id || ""),
      vendorName: orderRow.restaurant_name || "",
      items: getReceiptItems(items),
      subtotal,
      deliveryFee,
      serviceFee,
      discount:
        orderRow.discount == null ? undefined : Number(orderRow.discount),
      total,
      customerName: orderRow.customer_name || "",
      customerPhone: orderRow.customer_phone || "",
      deliveryAddress: orderRow.delivery_address || "",
      deliveryMethod:
        orderRow.delivery_method ||
        (orderRow.delivery_address ? "delivery" : "pickup"),
      riderName,
      paymentMethod: getPaymentMethod(data),
      paymentReference: reference,
      status: "paid",
      paidAt,
    };
    const receiptText = buildReceiptText({
      orderId: orderRow.id,
      vendorName: orderRow.restaurant_name,
      items,
      subtotal,
      itemTitle,
      qty,
      unitPrice,
      total,
      processingFee: serviceFee,
      deliveryFee,
      address: orderRow.delivery_address,
      reference,
      paidAt,
    });

    if (alreadyPaid) {
      const storedReceipt = await createReceiptIfNeeded(
        orderRow,
        supabase,
        receiptData,
      );
      await sendStoredReceiptToCustomer(
        orderRow,
        supabase,
        storedReceipt,
        receiptText,
      );
      if (orderRow.vendor_notified_at) {
        console.log(
          `ℹ️ Order ${orderRow.id} is already paid and its vendor notification was recorded.`,
        );
        return orderRow;
      }

      console.warn(
        `Paid order ${orderRow.id} has no recorded vendor notification; retrying vendor delivery.`,
      );
      await notifyVendorOfPaidOrder(
        orderRow,
        receiptText,
        null,
        itemTitle,
        supabase,
        ORDER_NOTIFY_NUMBER,
        getVendorPrepTimeButtonsReply,
      );
      return { ...orderRow, vendor_notified_at: new Date().toISOString() };
    }

    const deliveryCode = String(crypto.randomInt(100000, 1000000));
    const deliveryCodeHash = hashDeliveryCode(deliveryCode);
    const { error: updateError } = await supabase
      .from("orders")
      .update({
        payment_status: "paid",
        paid_at: paidAt,
        status: "pending_vendor",
        paystack_reference: reference,
        delivery_code_hash: deliveryCodeHash,
        delivery_code_attempts: 0,
      })
      .eq("id", orderRow.id);

    if (updateError) {
      console.error("Failed to mark order paid:", updateError.message);
      throw updateError;
    }

    orderRow = {
      ...orderRow,
      payment_status: "paid",
      paid_at: paidAt,
      status: "pending_vendor",
      paystack_reference: reference,
      delivery_code_hash: deliveryCodeHash,
      delivery_code_attempts: 0,
    };

    if (orderRow.customer_phone) {
      console.log("→ Sending payment-confirmed text message...");
      await sendWhatsAppMessage(orderRow.customer_phone, {
        type: "text",
        body:
          "✅ Payment Successful! Your order has been confirmed and is now being prepared.\n\n" +
          `🔐 Your delivery confirmation code is *${deliveryCode}*.\n` +
          "Give this code to your rider only after your order is in your hands. The rider must enter it to complete the delivery.",
      });
      console.log("✅ Payment confirmation sent.");

      await saveProfile(orderRow.customer_phone, {
        lastOrder: {
          vendorName: orderRow.restaurant_name,
          comboTitle: itemTitle,
          qty,
          total,
          address: orderRow.delivery_address,
          at: paidAt,
        },
      });
    }

    const storedReceipt = await createReceiptIfNeeded(
      orderRow,
      supabase,
      receiptData,
    );
    let receiptMediaId = null;
    if (storedReceipt?.buffer) {
      try {
        receiptMediaId = await uploadWhatsAppMedia(
          storedReceipt.buffer,
          "image/png",
          `foodie-receipt-${orderRow.id}.png`,
        );
      } catch (error) {
        console.error(
          `Could not upload receipt image for order ${orderRow.id}:`,
          error.message || error,
        );
      }
    }
    await sendStoredReceiptToCustomer(
      orderRow,
      supabase,
      storedReceipt,
      receiptText,
      receiptMediaId,
      true,
    );

    // --- Vendor: receipt + prep-time picker -----------------
    await notifyVendorOfPaidOrder(
      orderRow,
      receiptText,
      receiptMediaId,
      itemTitle,
      supabase,
      ORDER_NOTIFY_NUMBER,
      getVendorPrepTimeButtonsReply,
    );

    return orderRow;
  }

  return {
    getRoundedAmount,
    calculateCustomerPayment,
    createPaystackTransaction,
    isPaystackTestMode,
    generateReceiptPNG,
    uploadWhatsAppMedia,
    buildPaymentSuccessPage,
    buildReceiptText,
    handlePaystackChargeSuccess,
  };
};
