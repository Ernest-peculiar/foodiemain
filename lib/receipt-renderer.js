const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
const { chromium } = require("playwright");

/**
 * @typedef {Object} ReceiptItem
 * @property {string} name
 * @property {number} qty
 * @property {number} lineTotal
 */

/**
 * @typedef {Object} ReceiptData
 * @property {string} orderId
 * @property {string} vendorName
 * @property {ReceiptItem[]} items
 * @property {number} subtotal
 * @property {number} deliveryFee
 * @property {number} serviceFee
 * @property {number} [discount]
 * @property {number} total
 * @property {string} [customerName]
 * @property {string} [customerPhone]
 * @property {string} [deliveryAddress]
 * @property {"delivery"|"pickup"} deliveryMethod
 * @property {string} [riderName]
 * @property {string} [paymentMethod]
 * @property {string} [paymentReference]
 * @property {string} [status]
 * @property {string|Date} [paidAt]
 */

const template = fs.readFileSync(
  path.join(__dirname, "receipt.template.html"),
  "utf8",
);
const templateBaseUrl = "http://receipt.local/lib/";
const receiptTimeoutMs = 12000;
let browserPromise;

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatCurrency(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) throw new TypeError("Receipt amounts must be finite numbers.");
  const rounded = Math.round((amount + Number.EPSILON) * 100) / 100;
  const fractionDigits = Number.isInteger(rounded) ? 0 : 2;
  return `₦${rounded.toLocaleString("en-NG", {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: 2,
  })}`;
}

function formatDate(value) {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(date);
  const part = (type) => parts.find((entry) => entry.type === type)?.value;
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Lagos",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(date);
  return {
    date: `${part("day")}/${part("month")}/${part("year")}`,
    time,
  };
}

function maskPhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (!digits) return "";
  return `•••• ${digits.slice(-4).padStart(4, "•")}`;
}

function optionalRow(label, value, valueClass = "") {
  if (value == null || String(value).trim() === "") return "";
  const classAttribute = valueClass ? ` class="${escapeHtml(valueClass)}"` : "";
  return `<div class="row"><span>${escapeHtml(label)}</span><span${classAttribute}>${escapeHtml(value)}</span></div>`;
}

function renderItems(items) {
  if (!Array.isArray(items)) return "";
  return items
    .map((item) => {
      if (!item || String(item.name ?? "").trim() === "") return "";
      const quantity = Number(item.qty);
      const lineTotal = Number(item.lineTotal);
      if (!Number.isFinite(quantity) || !Number.isFinite(lineTotal)) {
        throw new TypeError("Receipt items must have finite quantities and line totals.");
      }
      return `<div class="row"><span>${escapeHtml(quantity)} × ${escapeHtml(item.name)}</span><span>${escapeHtml(formatCurrency(lineTotal))}</span></div>`;
    })
    .filter(Boolean)
    .join("\n");
}

function renderReceiptHtml(data) {
  const total = escapeHtml(formatCurrency(data.total));
  const orderRows = [
    optionalRow("Order ID:", data.orderId ? `#${data.orderId}` : ""),
    optionalRow("Restaurant:", data.vendorName),
    renderItems(data.items),
    optionalRow("Subtotal:", formatCurrency(data.subtotal)),
    optionalRow("Delivery fee:", formatCurrency(data.deliveryFee)),
    optionalRow("Service fee:", formatCurrency(data.serviceFee)),
    data.discount == null
      ? ""
      : optionalRow("Discount:", `-${formatCurrency(Math.abs(Number(data.discount)))}`),
  ]
    .filter(Boolean)
    .join("\n");

  const deliveryRows = [
    optionalRow("Customer:", data.customerName),
    optionalRow("Phone:", maskPhone(data.customerPhone)),
    optionalRow("Address:", data.deliveryAddress),
    optionalRow(
      "Method:",
      data.deliveryMethod === "pickup"
        ? "Pickup"
        : data.deliveryMethod === "delivery"
          ? "Delivery"
          : "",
    ),
    optionalRow("Rider:", data.riderName),
  ]
    .filter(Boolean)
    .join("\n");

  const paymentRows = [
    optionalRow("Payment method:", data.paymentMethod),
    optionalRow("Reference:", data.paymentReference),
    data.status
      ? `<div class="row"><span>Status:</span><span class="pill">${escapeHtml(data.status.toUpperCase())}</span></div>`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  const formattedDate = formatDate(data.paidAt);
  const dateRow = formattedDate
    ? `<div class="row"><span>Date:</span><span>${formattedDate.date}<i class="dot"></i>${formattedDate.time}</span></div>`
    : "";

  return template
    .replaceAll("{{total}}", total)
    .replace("{{orderRows}}", orderRows)
    .replace("{{deliveryRows}}", deliveryRows)
    .replace("{{paymentRows}}", paymentRows)
    .replace("{{dateRow}}", dateRow);
}

async function getBrowser() {
  if (!browserPromise) {
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    browserPromise = chromium
      .launch({
        headless: true,
        timeout: receiptTimeoutMs,
        ...(executablePath ? { executablePath } : {}),
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      })
      .catch((error) => {
        browserPromise = null;
        throw error;
      });
  }
  return browserPromise;
}

async function generateReceiptPNG(data) {
  const browser = await getBrowser();
  const page = await browser.newPage({
    viewport: { width: 540, height: 1400 },
    deviceScaleFactor: 2,
  });
  page.setDefaultTimeout(receiptTimeoutMs);
  page.setDefaultNavigationTimeout(receiptTimeoutMs);

  try {
    const html = renderReceiptHtml(data).replace(
      "<head>",
      `<head><base href="${templateBaseUrl}">`,
    );
    const assets = {
      "/public/assets/foodie-logo-wordmark.jpg": {
        file: path.join(__dirname, "..", "public", "assets", "foodie-logo-wordmark.jpg"),
        contentType: "image/jpeg",
      },
      "/public/assets/fonts/BricolageGrotesque-Variable.ttf": {
        file: path.join(
          __dirname,
          "..",
          "public",
          "assets",
          "fonts",
          "BricolageGrotesque-Variable.ttf",
        ),
        contentType: "font/ttf",
      },
    };
    await page.route("**/*", async (route) => {
      const requestUrl = new URL(route.request().url());
      if (requestUrl.origin !== "http://receipt.local") {
        return route.abort();
      }
      if (requestUrl.pathname === "/render") {
        return route.fulfill({ contentType: "text/html", body: html });
      }
      const asset = assets[requestUrl.pathname];
      if (!asset) return route.abort();
      return route.fulfill({
        path: asset.file,
        contentType: asset.contentType,
      });
    });
    await page.goto("http://receipt.local/render", {
      waitUntil: "load",
      timeout: receiptTimeoutMs,
    });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const screenshot = await page.screenshot({
      type: "png",
      fullPage: true,
      animations: "disabled",
      timeout: receiptTimeoutMs,
    });
    return sharp(screenshot)
      .png({ compressionLevel: 9, palette: true, quality: 90, effort: 8 })
      .toBuffer();
  } finally {
    await page.close();
  }
}

async function closeReceiptBrowser() {
  if (!browserPromise) return;
  const browser = await browserPromise;
  browserPromise = null;
  await browser.close();
}

module.exports = {
  escapeHtml,
  formatCurrency,
  formatDate,
  maskPhone,
  optionalRow,
  renderReceiptHtml,
  generateReceiptPNG,
  closeReceiptBrowser,
};
