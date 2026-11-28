const test = require("node:test");
const assert = require("node:assert/strict");
const {
  shouldProcessWhatsAppMessage,
  hasMenuContent,
  filterVendorsByMeals,
  isOrderCancellation,
} = require("../lib/utils");
const createDatabase = require("../lib/database");
const dispatch = require("../lib/order-dispatch");
const createStageHandlers = require("../lib/handlers-stages");
const createUIHelpers = require("../lib/helpers-ui");
const createDispatchHandlers = require("../lib/handlers-dispatch");

test("shouldProcessWhatsAppMessage ignores duplicate webhook delivery IDs", () => {
  const seen = new Map();

  assert.equal(shouldProcessWhatsAppMessage({ id: "wamid_1" }, seen), true);
  assert.equal(shouldProcessWhatsAppMessage({ id: "wamid_1" }, seen), false);
  assert.equal(shouldProcessWhatsAppMessage({ id: "wamid_2" }, seen), true);
});

test("order cancellation intent recognizes direct and conversational requests", () => {
  for (const message of [
    "cancel",
    "CANCEL",
    "Cancel my order please",
    "I want to cancel the order",
    "I don't want this order anymore",
    "stop ordering",
    "never mind",
  ]) {
    assert.equal(isOrderCancellation(message), true, message);
  }

  assert.equal(isOrderCancellation("I can't decide what to order"), false);
  assert.equal(isOrderCancellation("Don't cancel my order"), false);
  assert.equal(isOrderCancellation("I don't want to cancel"), false);
  assert.equal(isOrderCancellation("Can I order jollof rice?"), false);
});

test("order cancellation clears the in-progress order session", () => {
  const stageHandlers = createStageHandlers({});
  const result = stageHandlers.handleOrderCancellation();

  assert.equal(result.nextStage, null);
  assert.deepEqual(result.sessionData, {});
  assert.match(result.replies.body, /cancelled the current order flow/i);
});

test("cancel stops ordering from menu selection and quantity stages", async () => {
  const stageHandlers = createStageHandlers({
    STAGES: {
      ORDER_ENTER_QTY: "order_enter_qty",
    },
  });
  const session = {
    selectedVendor: { name: "Dukes" },
    menuItems: [{ title: "Rice", price: 100 }],
    selectedComboIdx: 0,
    cart: [],
  };

  const quantityCancellation = await stageHandlers.handleOrderEnterQty(
    "cancel",
    "Jane",
    session,
  );
  const menuCancellation = await stageHandlers.handleOrderSelectCombo(
    "cancel order",
    "Jane",
    session,
  );

  assert.equal(quantityCancellation.nextStage, null);
  assert.equal(menuCancellation.nextStage, null);
  assert.match(quantityCancellation.replies.body, /cancelled/i);
  assert.match(menuCancellation.replies.body, /cancelled/i);
});

test("invalid quantity text asks again instead of silently adding one item", async () => {
  const stageHandlers = createStageHandlers({
    STAGES: {
      ORDER_ENTER_QTY: "order_enter_qty",
    },
    getProfile: async () => ({}),
  });
  const result = await stageHandlers.handleOrderEnterQty(
    "not a number",
    "Jane",
    {
      selectedVendor: { name: "Dukes" },
      menuItems: [{ title: "Rice", price: 100 }],
      selectedComboIdx: 0,
      cart: [],
    },
  );

  assert.equal(result.nextStage, "order_enter_qty");
  assert.match(result.replies.body, /enter a quantity as a number/i);
});

test("driver pickup confirms status and sends the next delivery button", async () => {
  const sentMessages = [];
  const handlers = createDispatchHandlers({
    STAGES: { DRIVER_AWAIT_PHOTO: "driverAwaitPhoto" },
    dispatch: {
      markOrderPickedUp: async () => ({
        id: "550e8400-e29b-41d4-a716-446655440000",
        customer_phone: "2348012345678",
      }),
    },
    getDriverRecordByPhone: async () => ({ id: "driver-1" }),
    getDriverDeliveryButtonsReply: (orderId) => ({
      type: "interactive",
      orderId,
    }),
    sendWhatsAppMessage: async (...args) => sentMessages.push(args),
  });

  const result = await handlers.handleDispatchPayload(
    "driver_picked_up_550e8400-e29b-41d4-a716-446655440000",
    "2348012345678",
    {},
    {},
  );

  assert.equal(result.replies[0].body, "🚚 Order marked as picked up.");
  assert.equal(result.replies[1].type, "interactive");
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0][0], "2348012345678");
});

test("driver receives a retry message when the pickup update throws", async () => {
  const originalError = console.error;
  console.error = () => {};
  const handlers = createDispatchHandlers({
    STAGES: { DRIVER_AWAIT_PHOTO: "driverAwaitPhoto" },
    dispatch: {
      markOrderPickedUp: async () => {
        throw new Error("database unavailable");
      },
    },
    getDriverRecordByPhone: async () => ({ id: "driver-1" }),
  });

  try {
    const result = await handlers.handleDispatchPayload(
      "driver_picked_up_550e8400-e29b-41d4-a716-446655440000",
      "2348012345678",
      {},
      {},
    );
    assert.match(result.replies.body, /tap Picked up again/);
  } finally {
    console.error = originalError;
  }
});

test("getRegisteredVendors includes vendors whose menu is stored in menu_items only", async () => {
  const supabase = {
    from: () => ({
      select: () => ({
        data: [
          {
            name: "Dukes",
            menu: null,
            menu_items: [{ title: "Jollof Rice", price: 2500 }],
            is_active: true,
            is_open: true,
          },
        ],
        error: null,
      }),
    }),
  };

  const db = createDatabase(supabase, new Map(), new Map());
  const vendors = await db.getRegisteredVendors();

  assert.equal(vendors.length, 1);
  assert.equal(vendors[0].name, "Dukes");
});

test("getRegisteredVendors does not drop menu_items-only vendors during the DB query", async () => {
  const supabase = {
    from: () => ({
      select: () => ({
        data: [
          {
            name: "Bistro 77",
            menu: null,
            menu_items: [{ title: "Pasta", price: 3000 }],
            is_active: true,
            is_open: true,
          },
        ],
        error: null,
      }),
    }),
  };

  const db = createDatabase(supabase, new Map(), new Map());
  const vendors = await db.getRegisteredVendors();

  assert.equal(vendors.length, 1);
  assert.equal(vendors[0].name, "Bistro 77");
});

test("hasMenuContent accepts stringified menu_items JSON", () => {
  assert.equal(
    hasMenuContent({
      menu: null,
      menu_items: JSON.stringify([{ title: "Jollof Rice", price: 2500 }]),
    }),
    true,
  );
});

test("createOrderRecord refuses checkout when the vendor is offline", async () => {
  const vendor = {
    id: "vendor-1",
    name: "Dukes",
    phone: "2348012345678",
    is_active: true,
    is_open: false,
  };
  const supabase = {
    from: (table) => {
      assert.equal(table, "vendors");
      return {
        select() {
          return this;
        },
        eq() {
          return this;
        },
        async maybeSingle() {
          return { data: vendor, error: null };
        },
      };
    },
  };

  await assert.rejects(
    dispatch.createOrderRecord(supabase, {
      vendor,
      restaurantName: vendor.name,
      status: "pending_payment",
    }),
    (error) => error.code === "VENDOR_UNAVAILABLE",
  );
});

test("meal matching includes available menu items and legacy text menus only", () => {
  const vendors = [
    {
      name: "Rice House",
      menu_items: [{ title: "Fried Rice and Chicken Stew", available: true }],
    },
    {
      name: "Sold Out",
      menu_items: [{ title: "Pounded Yam and Egusi", available: false }],
    },
    { name: "Moi Moi Spot", menu: "Moi Moi and Pap - 1200" },
    { name: "Yam Spot", menu: "Yam and Egg - 1500" },
  ];
  const meals = [
    { name: "Fried Rice & Chicken" },
    { name: "Pounded Yam & Egusi" },
    { name: "Moi Moi & Pap" },
    { name: "Yam & Egg" },
  ];
  const parseMenu = createUIHelpers({
    MOOD_CATALOG: {},
    PUBLIC_URL: "https://example.com",
  }).parseVendorMenu;

  const matchingVendors = filterVendorsByMeals(vendors, meals, parseMenu);

  assert.deepEqual(
    matchingVendors.map((vendor) => vendor.name),
    ["Rice House", "Moi Moi Spot", "Yam Spot"],
  );
});

test("health-goal recommendations pass the exact meals to restaurant browsing", async () => {
  const recommendedMeals = [{ name: "Beans & Plantain" }];
  let browsedMeals;
  let displayedMeals;
  const stageHandlers = createStageHandlers({
    MOOD_CATALOG: { affordable: recommendedMeals },
    mapMoodToCategory: () => "affordable",
    buildMoodReply: async (category, shortName, lastMeal, meals) => {
      displayedMeals = meals;
      return [];
    },
    handleBrowseRestaurants: async (intro, meals) => {
      browsedMeals = meals;
      return { replies: { type: "text", body: intro }, nextStage: null };
    },
  });

  await stageHandlers.handleAskHealthGoals(
    "I want to eat healthier",
    "Jane",
    { userMood: "affordable" },
    "Jane",
  );

  assert.equal(displayedMeals, recommendedMeals);
  assert.equal(browsedMeals, recommendedMeals);
});

test("parseVendorMenu handles pasted menu lines with extra text and section headers", () => {
  const ui = createUIHelpers({
    MOOD_CATALOG: {},
    PUBLIC_URL: "https://example.com",
  });
  const menu = `BASMATI RICE - 2200 with takeaway
BEANS with takeaway - 1200
VANILLA CAKE - 10000 and 8000
Drinks:
FANTA - 500`;

  const items = ui.parseVendorMenu(menu);

  assert.equal(items.length, 4);
  assert.equal(items[0].title, "BASMATI RICE");
  assert.equal(items[0].price, 2200);
  assert.equal(items[2].title, "VANILLA CAKE");
  assert.equal(items[2].price, 10000);
  assert.equal(items[3].title, "FANTA");
  assert.equal(items[3].price, 500);
});

test("parseVendorMenu preserves numbers in item names and accepts equals prices", () => {
  const ui = createUIHelpers({
    MOOD_CATALOG: {},
    PUBLIC_URL: "https://example.com",
  });
  const items = ui.parseVendorMenu(
    "Bread + 1 egg + salad = 1,900\nBread + 2 eggs, no salad - 2000",
  );

  assert.deepEqual(
    items.map(({ title, price }) => ({ title, price })),
    [
      { title: "Bread + 1 egg + salad", price: 1900 },
      { title: "Bread + 2 eggs, no salad", price: 2000 },
    ],
  );
});

test("menu list paginates long item sets into separate WhatsApp messages", () => {
  const ui = createUIHelpers({
    MOOD_CATALOG: {},
    PUBLIC_URL: "https://example.com",
  });
  const items = Array.from({ length: 25 }, (_, idx) => ({
    title: `Item ${idx + 1}`,
    name: `Item ${idx + 1}`,
    price: 1000 + idx,
    available: true,
  }));

  const replies = ui.getVendorMenuListReply(items, "Menu");

  assert.equal(replies.length, 3);
  assert.deepEqual(
    replies.map((reply) => reply.interactive.action.sections[0].rows.length),
    [10, 10, 5],
  );
  assert.equal(replies[0].interactive.body.text, "Menu (Menu 1/3)");
  assert.equal(replies[2].interactive.action.sections[0].rows[0].id, "item_20");
});

test("restaurant order flow accepts menu_items-only vendors", async () => {
  const vendorRecord = {
    id: "ven_123",
    name: "Dukes",
    phone: "2348012345678",
    menu: null,
    menu_items: [{ title: "Jollof Rice", price: 2500, available: true }],
  };

  const stageHandlers = createStageHandlers({
    STAGES: {
      ORDER_ASK_WHAT: "order_ask_what",
      ORDER_SELECT_RESTAURANT: "order_select_restaurant",
      ORDER_SELECT_COMBO: "order_select_combo",
    },
    STAGE_LABELS: {},
    MOOD_KEYWORDS: {},
    MOOD_CATALOG: {},
    getRegisteredVendors: async () => [],
    findVendorByName: async () => vendorRecord,
    titleCase: (value) => value,
    parseOrderRequest: () => ({ foodItem: "rice", vendorName: "Dukes" }),
    isLikelyValidAddress: () => true,
    mapMoodToCategory: () => "light",
    buildMoodReply: async () => [],
    getMoodButtonsReply: () => ({ type: "text", body: "mood" }),
    hasMenuContent,
    getRegisteredVendorListReply: () => ({ type: "text", body: "list" }),
    getVendorMenuListReply: (items, title) => ({
      type: "text",
      body: `${title} (${items.length})`,
    }),
    getHungryButtonsReply: () => ({ type: "text", body: "hungry" }),
    getNewUserButtonsReply: () => ({ type: "text", body: "new" }),
    getGreetingButtonsReply: () => ({ type: "text", body: "greeting" }),
    getReorderButtonsReply: () => ({ type: "text", body: "reorder" }),
    buildVendorMenuReply: (record, intro) => ({
      replies: [{ type: "text", body: intro }],
      nextStage: "order_select_combo",
      sessionData: { selectedVendor: record, menuItems: record.menu_items },
    }),
    handleBrowseRestaurants: async () => ({
      replies: { type: "text", body: "browse" },
      nextStage: null,
      sessionData: {},
    }),
    saveProfile: async () => {},
    askGrok: async () => "",
    parseVendorMenu: () => [],
    makeItemId: (idx) => `menu_${idx}`,
    createPaystackTransaction: async () => ({}),
    DELIVERY_FEE: 500,
  });

  const result = await stageHandlers.handleOrderAskWhat(
    "rice from Dukes",
    "Jane",
    {},
  );

  assert.equal(result.nextStage, "order_select_combo");
  assert.equal(result.sessionData.selectedVendor.name, "Dukes");
  assert.equal(result.sessionData.menuItems.length, 1);
});

test("order cart keeps items selected from different menu pages", async () => {
  const menuItems = Array.from({ length: 21 }, (_, idx) => ({
    title: `Item ${idx + 1}`,
    name: `Item ${idx + 1}`,
    price: 1000 + idx,
    available: true,
  }));
  const vendor = { name: "Dukes", id: "ven_123", phone: "2348012345678" };
  const stageHandlers = createStageHandlers({
    STAGES: {
      ORDER_SELECT_COMBO: "order_select_combo",
      ORDER_ENTER_QTY: "order_enter_qty",
      ORDER_AWAIT_ADDRESS: "order_await_address",
    },
    STAGE_LABELS: {},
    MOOD_KEYWORDS: {},
    MOOD_CATALOG: {},
    getVendorMenuListReply: (items) => ({
      type: "menu",
      itemCount: items.length,
    }),
    getPreviousLocationsListReply: (locations, body) => ({
      type: "address_list",
      locations,
      body,
    }),
    getProfile: async () => ({}),
  });
  const session = { selectedVendor: vendor, menuItems, cart: [] };

  const firstSelection = await stageHandlers.handleOrderSelectCombo(
    "item_0",
    "Jane",
    session,
  );
  const afterFirst = await stageHandlers.handleOrderEnterQty(
    "2",
    "Jane",
    { ...session, ...firstSelection.sessionData },
    "Jane",
    "2348000000000",
  );
  const secondSelection = await stageHandlers.handleOrderSelectCombo(
    "item_20",
    "Jane",
    { ...session, ...afterFirst.sessionData },
  );
  const afterSecond = await stageHandlers.handleOrderEnterQty(
    "3",
    "Jane",
    { ...session, ...afterFirst.sessionData, ...secondSelection.sessionData },
    "Jane",
    "2348000000000",
  );

  assert.equal(afterSecond.nextStage, "order_select_combo");
  assert.deepEqual(afterSecond.sessionData.cart, [
    { itemIdx: 0, title: "Item 1", price: 1000, qty: 2 },
    { itemIdx: 20, title: "Item 21", price: 1020, qty: 3 },
  ]);
  assert.equal(
    afterSecond.replies.at(-1).interactive.action.buttons[0].reply.id,
    "add_another_item",
  );
  assert.equal(
    afterSecond.replies.at(-1).interactive.action.buttons[1].reply.id,
    "done_selecting",
  );

  const readyForAddress = await stageHandlers.handleOrderSelectCombo(
    "done_selecting",
    "Jane",
    {
      ...afterSecond.sessionData,
      previousLocations: ["12 Ogoja Rd, Abakaliki"],
    },
  );
  assert.equal(readyForAddress.nextStage, "order_await_address");
  assert.equal(readyForAddress.replies[1].type, "address_list");
  assert.deepEqual(readyForAddress.replies[1].locations, [
    "12 Ogoja Rd, Abakaliki",
  ]);

  const addAnother = await stageHandlers.handleOrderSelectCombo(
    "add_another_item",
    "Jane",
    afterSecond.sessionData,
  );
  assert.equal(addAnother.nextStage, "order_select_combo");
  assert.equal(addAnother.replies[1].type, "menu");
});
