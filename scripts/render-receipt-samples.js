const fs = require("fs");
const path = require("path");
const {
  generateReceiptPNG,
  closeReceiptBrowser,
} = require("../lib/receipt-renderer");

const shortOrder = {
  orderId: "FD-48213",
  vendorName: "Mama Put Kitchen, Yaba",
  items: [
    { name: "Jollof Rice & Chicken", qty: 2, lineTotal: 9000 },
    { name: "Fried Plantain", qty: 1, lineTotal: 1500 },
    { name: "Chapman", qty: 1, lineTotal: 2000 },
  ],
  subtotal: 12500,
  deliveryFee: 1800,
  serviceFee: 700,
  total: 15000,
  customerName: "Ada Okafor",
  customerPhone: "+2348035554521",
  deliveryAddress: "12 Herbert Macaulay Way, Yaba, Lagos",
  deliveryMethod: "delivery",
  paymentMethod: "Bank transfer",
  paymentReference: "FDP-7K2M9XQ4",
  status: "paid",
  paidAt: "2026-11-30T08:10:00.000Z",
};

const samples = [
  ["short-order.png", shortOrder],
  [
    "eight-items.png",
    {
      ...shortOrder,
      orderId: "FD-8ITEMS",
      items: Array.from({ length: 9 }, (_, index) => ({
        name: [
          "Jollof Rice & Chicken",
          "Fried Plantain",
          "Chapman",
          "Peppered Snail",
          "Ofada Rice",
          "Smoky Party Jollof",
          "Grilled Turkey",
          "Fresh Fruit Salad",
          "Zobo",
        ][index],
        qty: index % 2 + 1,
        lineTotal: (index + 1) * 1250,
      })),
      subtotal: 56250,
      total: 58750,
    },
  ],
  [
    "long-items-and-address.png",
    {
      ...shortOrder,
      orderId: "FD-LONG",
      items: [
        {
          name: "Slow-roasted heritage chicken with smoky jollof rice, caramelized plantain, and our chef's special pepper sauce",
          qty: 2,
          lineTotal: 18500,
        },
        {
          name: "Freshly squeezed pineapple, ginger, and hibiscus celebration drink",
          qty: 1,
          lineTotal: 3500,
        },
      ],
      subtotal: 22000,
      total: 25000,
      deliveryAddress:
        "Flat 12B, 4th Floor, 123 Herbert Macaulay Way, beside the old community library, Yaba, Lagos State, Nigeria",
    },
  ],
  [
    "discount.png",
    {
      ...shortOrder,
      orderId: "FD-DISCOUNT",
      subtotal: 12500,
      discount: 1500,
      total: 13500,
    },
  ],
];

async function main() {
  const outputDirectory = path.join(__dirname, "..", "samples");
  fs.mkdirSync(outputDirectory, { recursive: true });

  try {
    for (const [filename, data] of samples) {
      const png = await generateReceiptPNG(data);
      fs.writeFileSync(path.join(outputDirectory, filename), png);
      console.log(`${filename}: ${png.length} bytes`);
    }
  } finally {
    await closeReceiptBrowser();
  }
}

main().catch((error) => {
  console.error("Could not render receipt samples:", error);
  process.exitCode = 1;
});
