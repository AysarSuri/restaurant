import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  ordersTable,
  orderItemsTable,
  menuItemsTable,
  restaurantTablesTable,
  customersTable,
  employeesTable,
  appSettingsTable,
  devicePrintersTable,
} from "@workspace/db/schema";
import { eq, desc, and, gte, lt, sql, inArray, ne, isNull } from "drizzle-orm";
import { parseBranchScope, branchEq, resolveWriteBranchId } from "../lib/branch-scope";
import {
  ensureSalesDeviceColumns,
  listDeviceBranchSales,
} from "../lib/ensure-sales-columns";
import { ensureVaultColumns } from "../lib/ensure-vault-columns";
import {
  getOpenShiftForBranch,
  requireOpenShiftForBranch,
} from "../lib/require-open-shift";
import {
  isOrderPaymentReceived,
  syncRestaurantSeatFromOrders,
} from "../lib/seat-sync";
import { upsertDeliveryContactFromOrder } from "../lib/upsert-delivery-contact";

function parseOrderCardId(
  paymentMethod: unknown,
  cardIdRaw: unknown
): number | null {
  if (paymentMethod !== "card") return null;
  const id = Number(cardIdRaw);
  return Number.isFinite(id) && id > 0 ? id : null;
}

type SalesPaymentAt = "pos" | "cashier";
type OrderTypeKey = "dine_in" | "takeaway" | "delivery";

function normalizeOrderType(value: unknown): OrderTypeKey {
  const t = String(value ?? "").trim().toLowerCase();
  if (t === "takeaway") return "takeaway";
  if (t === "delivery") return "delivery";
  return "dine_in";
}

function paymentAtFromDevice(
  device: {
    salesPaymentAt?: string | null;
    salesPaymentAtDineIn?: string | null;
    salesPaymentAtTakeaway?: string | null;
    salesPaymentAtDelivery?: string | null;
  },
  orderType: OrderTypeKey
): SalesPaymentAt {
  const legacy = device.salesPaymentAt === "cashier" ? "cashier" : "pos";
  const byType =
    orderType === "takeaway"
      ? device.salesPaymentAtTakeaway
      : orderType === "delivery"
        ? device.salesPaymentAtDelivery
        : device.salesPaymentAtDineIn;
  if (byType == null || String(byType).trim() === "") return legacy;
  return String(byType).trim().toLowerCase() === "cashier" ? "cashier" : "pos";
}

async function resolveDeviceSalesRouting(
  deviceKey?: string | null,
  orderType?: unknown,
  branchId?: number | null
) {
  const type = normalizeOrderType(orderType);
  const key = String(deviceKey ?? "").trim();
  const bid =
    branchId != null && Number.isFinite(Number(branchId)) ? Number(branchId) : null;
  const salesRows = bid == null ? [] : await listDeviceBranchSales();
  const here = salesRows.filter((row) => Number(row.branchId) === bid);
  const own = key ? here.find((row) => row.deviceKey === key) : undefined;
  const device = own ?? (here.length === 1 ? here[0] : undefined);

  if (device) {
    return {
      paymentAt: paymentAtFromDevice(device, type),
      sendToKitchen: device.salesSendToKitchen !== false,
    };
  }

  const paymentCols = {
    branchId: devicePrintersTable.branchId,
    deviceKey: devicePrintersTable.deviceKey,
    salesPaymentAt: devicePrintersTable.salesPaymentAt,
    salesPaymentAtDineIn: devicePrintersTable.salesPaymentAtDineIn,
    salesPaymentAtTakeaway: devicePrintersTable.salesPaymentAtTakeaway,
    salesPaymentAtDelivery: devicePrintersTable.salesPaymentAtDelivery,
    salesSendToKitchen: devicePrintersTable.salesSendToKitchen,
  };
  const printers = await db.select(paymentCols).from(devicePrintersTable);
  const onThisBranch =
    bid == null ? [] : printers.filter((row) => Number(row.branchId) === bid);
  const legacy =
    (key ? onThisBranch.find((row) => row.deviceKey === key) : undefined) ??
    (onThisBranch.length === 1 ? onThisBranch[0] : undefined) ??
    (key ? printers.find((row) => row.deviceKey === key) : undefined) ??
    (printers.length === 1 ? printers[0] : undefined);
  if (legacy) {
    return {
      paymentAt: paymentAtFromDevice(legacy, type),
      sendToKitchen: legacy.salesSendToKitchen !== false,
    };
  }

  const [settings] = await db.select().from(appSettingsTable).limit(1);
  const posSaveTarget = settings?.posSaveTarget === "none" ? "none" : "kitchen";
  return {
    paymentAt: "pos" as SalesPaymentAt,
    sendToKitchen: posSaveTarget !== "none",
  };
}

const router: IRouter = Router();

function generateOrderNumber(): string {
  const now = new Date();
  const y = now.getFullYear().toString().slice(-2);
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const r = Math.floor(Math.random() * 9000) + 1000;
  return `ORD-${y}${m}${d}-${r}`;
}

async function getOrderWithDetails(orderId: number) {
  const [order] = await db
    .select({
      id: ordersTable.id,
      orderNumber: ordersTable.orderNumber,
      type: ordersTable.type,
      status: ordersTable.status,
      branchId: ordersTable.branchId,
      tableId: ordersTable.tableId,
      customerId: ordersTable.customerId,
      employeeId: ordersTable.employeeId,
      driverId: ordersTable.driverId,
      subtotal: ordersTable.subtotal,
      tax: ordersTable.tax,
      discount: ordersTable.discount,
      deliveryFee: ordersTable.deliveryFee,
      total: ordersTable.total,
      paymentMethod: ordersTable.paymentMethod,
      cardId: ordersTable.cardId,
      collectAtCashier: ordersTable.collectAtCashier,
      openedShiftId: ordersTable.openedShiftId,
      paidAt: ordersTable.paidAt,
      paidShiftId: ordersTable.paidShiftId,
      posEditedAt: ordersTable.posEditedAt,
      source: ordersTable.source,
      notes: ordersTable.notes,
      deliveryAddress: ordersTable.deliveryAddress,
      deliveryPhone: ordersTable.deliveryPhone,
      createdAt: ordersTable.createdAt,
      updatedAt: ordersTable.updatedAt,
    })
    .from(ordersTable)
    .where(eq(ordersTable.id, orderId));

  if (!order) return null;

  const items = await db
    .select({
      id: orderItemsTable.id,
      orderId: orderItemsTable.orderId,
      menuItemId: orderItemsTable.menuItemId,
      quantity: orderItemsTable.quantity,
      unitPrice: orderItemsTable.unitPrice,
      totalPrice: orderItemsTable.totalPrice,
      notes: orderItemsTable.notes,
      status: orderItemsTable.status,
      menuItem: menuItemsTable,
    })
    .from(orderItemsTable)
    .leftJoin(menuItemsTable, eq(orderItemsTable.menuItemId, menuItemsTable.id))
    .where(eq(orderItemsTable.orderId, orderId));

  let table = null;
  if (order.tableId) {
    const [t] = await db.select().from(restaurantTablesTable).where(eq(restaurantTablesTable.id, order.tableId));
    table = t;
  }

  let customer = null;
  if (order.customerId) {
    const [c] = await db.select().from(customersTable).where(eq(customersTable.id, order.customerId));
    customer = c;
  }

  return { ...order, items, table, customer };
}

// GET /orders
router.get("/", async (req, res) => {
  const { status, type, date, from, to, limit = "50" } = req.query;
  const scope = parseBranchScope(req);

  const conditions = [];
  type OrderStatus = typeof ordersTable.status.enumValues[number];
  type OrderType = typeof ordersTable.type.enumValues[number];
  const branchCond = branchEq(ordersTable.branchId, scope);
  if (branchCond) conditions.push(branchCond);
  if (status) {
    const statusList = (status as string)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean) as OrderStatus[];
    if (statusList.length === 1) {
      conditions.push(eq(ordersTable.status, statusList[0]));
    } else if (statusList.length > 1) {
      conditions.push(inArray(ordersTable.status, statusList));
    }
  }
  if (type) conditions.push(eq(ordersTable.type, type as OrderType));
  /**
   * Prefer explicit ISO `from`/`to` (client local day). Fallback `date=YYYY-MM-DD`
   * must NOT use `new Date("YYYY-MM-DD")` + server-local getDate() — on Railway UTC
   * that drops Iraq-evening invoices from «تعديل قوائم».
   */
  const fromRaw = typeof from === "string" ? from.trim() : "";
  const toRaw = typeof to === "string" ? to.trim() : "";
  if (fromRaw && toRaw) {
    const start = new Date(fromRaw);
    const end = new Date(toRaw);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
      conditions.push(gte(ordersTable.createdAt, start));
      conditions.push(lt(ordersTable.createdAt, end));
    }
  } else if (date) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date).trim());
    if (match) {
      const y = Number(match[1]);
      const mo = Number(match[2]) - 1;
      const day = Number(match[3]);
      // Wide window so a civil calendar date is visible from any client TZ (±14h)
      const start = new Date(Date.UTC(y, mo, day) - 14 * 60 * 60 * 1000);
      const end = new Date(Date.UTC(y, mo, day + 1) + 14 * 60 * 60 * 1000);
      conditions.push(gte(ordersTable.createdAt, start));
      conditions.push(lt(ordersTable.createdAt, end));
    } else {
      const d = new Date(date as string);
      if (!Number.isNaN(d.getTime())) {
        const start = new Date(d.getFullYear(), d.getMonth(), d.getDate());
        const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
        conditions.push(gte(ordersTable.createdAt, start));
        conditions.push(lt(ordersTable.createdAt, end));
      }
    }
  }

  const orders = await db
    .select({
      id: ordersTable.id,
      orderNumber: ordersTable.orderNumber,
      type: ordersTable.type,
      status: ordersTable.status,
      branchId: ordersTable.branchId,
      tableId: ordersTable.tableId,
      customerId: ordersTable.customerId,
      employeeId: ordersTable.employeeId,
      driverId: ordersTable.driverId,
      subtotal: ordersTable.subtotal,
      tax: ordersTable.tax,
      discount: ordersTable.discount,
      deliveryFee: ordersTable.deliveryFee,
      total: ordersTable.total,
      paymentMethod: ordersTable.paymentMethod,
      cardId: ordersTable.cardId,
      collectAtCashier: ordersTable.collectAtCashier,
      openedShiftId: ordersTable.openedShiftId,
      paidAt: ordersTable.paidAt,
      paidShiftId: ordersTable.paidShiftId,
      posEditedAt: ordersTable.posEditedAt,
      source: ordersTable.source,
      notes: ordersTable.notes,
      deliveryAddress: ordersTable.deliveryAddress,
      deliveryPhone: ordersTable.deliveryPhone,
      createdAt: ordersTable.createdAt,
      updatedAt: ordersTable.updatedAt,
    })
    .from(ordersTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(ordersTable.createdAt))
    .limit(parseInt(limit as string));

  // Enrich with items
  const enriched = await Promise.all(
    orders.map(async (o) => {
      const items = await db
        .select({
          id: orderItemsTable.id,
          orderId: orderItemsTable.orderId,
          menuItemId: orderItemsTable.menuItemId,
          quantity: orderItemsTable.quantity,
          unitPrice: orderItemsTable.unitPrice,
          totalPrice: orderItemsTable.totalPrice,
          notes: orderItemsTable.notes,
          status: orderItemsTable.status,
          menuItem: menuItemsTable,
        })
        .from(orderItemsTable)
        .leftJoin(menuItemsTable, eq(orderItemsTable.menuItemId, menuItemsTable.id))
        .where(eq(orderItemsTable.orderId, o.id));

      let table = null;
      if (o.tableId) {
        const [t] = await db.select().from(restaurantTablesTable).where(eq(restaurantTablesTable.id, o.tableId));
        table = t;
      }
      let customer = null;
      if (o.customerId) {
        const [c] = await db.select().from(customersTable).where(eq(customersTable.id, o.customerId));
        customer = c;
      }

      return { ...o, items, table, customer };
    })
  );

  res.json(enriched);
});

// GET /orders/:id
router.get("/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  const order = await getOrderWithDetails(id);
  if (!order) {
    res.status(404).json({ error: "Order not found" });
    return;
  }
  res.json(order);
});

// POST /orders
router.post("/", async (req, res) => {
  await ensureSalesDeviceColumns();
  await ensureVaultColumns();
  const scope = parseBranchScope(req);
  const {
    type,
    tableId,
    customerId,
    employeeId,
    items,
    discount,
    notes,
    deliveryAddress,
    deliveryPhone,
    deliveryFee,
    driverId,
    branchId,
    paymentMethod,
    cardId,
    deviceKey,
    source,
  } = req.body;

  let resolvedBranchId = resolveWriteBranchId(scope, branchId);
  const orderSource =
    String(source ?? "").trim().toLowerCase() === "table_order" ? "table_order" : null;

  let seatBranchId: number | null = null;
  if (tableId != null && Number.isFinite(Number(tableId))) {
    const [seat] = await db
      .select({ branchId: restaurantTablesTable.branchId })
      .from(restaurantTablesTable)
      .where(eq(restaurantTablesTable.id, Number(tableId)))
      .limit(1);
    if (!seat) {
      res.status(400).json({ error: "الطاولة/الغرفة/الشخص غير موجود" });
      return;
    }
    seatBranchId = seat.branchId ?? null;
  }

  /** Tablet table-order: inherit branch from the seat when client/header omit it */
  if (!resolvedBranchId && seatBranchId != null) {
    resolvedBranchId = seatBranchId;
  }
  if (!resolvedBranchId) {
    res.status(400).json({ error: "اختر فرعاً قبل إنشاء طلب" });
    return;
  }
  /** Seat must belong to the same branch as the order */
  if (tableId != null && seatBranchId != null && seatBranchId !== resolvedBranchId) {
    res.status(400).json({
      error: "الطاولة/الغرفة/الشخص لا يتبع هذا الفرع",
      message: "الطاولة/الغرفة/الشخص لا يتبع هذا الفرع",
    });
    return;
  }
  if (tableId != null && seatBranchId == null) {
    res.status(400).json({
      error: "عيّن فرعاً لهذه الطاولة/الغرفة/الشخص أولاً",
      message: "عيّن فرعاً لهذه الطاولة/الغرفة/الشخص أولاً",
    });
    return;
  }

  /** A new dine-in invoice cannot reuse a seat that still has غير واصل. Edit that invoice instead. */
  if (type === "dine_in" && tableId != null && Number.isFinite(Number(tableId))) {
    const [unpaidOnSeat] = await db
      .select({ id: ordersTable.id })
      .from(ordersTable)
      .where(
        and(
          eq(ordersTable.tableId, Number(tableId)),
          eq(ordersTable.type, "dine_in"),
          ne(ordersTable.status, "cancelled"),
          ne(ordersTable.status, "paid"),
          isNull(ordersTable.paymentMethod)
        )
      )
      .limit(1);
    if (unpaidOnSeat) {
      const unpaidSeatMessage =
        "هذه الطاولة أو الغرفة أو الشخص لديه فاتورة غير واصل. عدّلها من تعديل القوائم.";
      res.status(409).json({
        error: unpaidSeatMessage,
        message: unpaidSeatMessage,
      });
      return;
    }
  }

  /** Cannot create any sales list without an open shift for this branch */
  const openShift = await getOpenShiftForBranch(resolvedBranchId);
  if (!openShift) {
    const shiftErr = await requireOpenShiftForBranch(resolvedBranchId);
    res.status(400).json({
      error: shiftErr || "لا توجد وردية مفتوحة",
      message: shiftErr || "لا توجد وردية مفتوحة",
    });
    return;
  }

  if (type === "delivery") {
    const [salesSettings] = await db.select().from(appSettingsTable).limit(1);
    const requireDriver = salesSettings?.deliveryRequireDriver !== false;
    const requirePhone = salesSettings?.deliveryRequirePhone !== false;
    const requireAddress = salesSettings?.deliveryRequireAddress !== false;
    const phoneDigits = String(deliveryPhone ?? "").replace(/\D/g, "");
    const address = String(deliveryAddress ?? "").trim();
    const driverOk =
      driverId != null && Number.isFinite(Number(driverId)) && Number(driverId) > 0;
    if (requireDriver && !driverOk) {
      res.status(400).json({ error: "اختر السائق لطلب التوصيل" });
      return;
    }
    if (requirePhone && phoneDigits.length < 7) {
      res.status(400).json({ error: "رقم الموبايل مطلوب لطلب التوصيل" });
      return;
    }
    if (requireAddress && !address) {
      res.status(400).json({ error: "عنوان التوصيل مطلوب" });
      return;
    }
  }

  let subtotal = 0;
  const itemsWithPrice: { menuItemId: number; quantity: number; unitPrice: number; notes?: string }[] = [];

  for (const item of items) {
    const [menuItem] = await db.select().from(menuItemsTable).where(eq(menuItemsTable.id, item.menuItemId));
    if (!menuItem) continue;
    const unitPrice = parseFloat(menuItem.price);
    subtotal += unitPrice * item.quantity;
    itemsWithPrice.push({ menuItemId: item.menuItemId, quantity: item.quantity, unitPrice, notes: item.notes });
  }

  const discountAmt = parseFloat(discount ?? 0) || 0;
  const tax = 0;
  let deliveryFeeAmt = 0;
  if (type === "delivery") {
    if (deliveryFee != null && Number.isFinite(Number(deliveryFee))) {
      deliveryFeeAmt = Math.max(0, Number(deliveryFee));
    } else {
      const [settings] = await db.select().from(appSettingsTable).limit(1);
      deliveryFeeAmt = Math.max(0, parseFloat(String(settings?.deliveryFee ?? "0")) || 0);
    }
  }
  const total = subtotal - discountAmt + tax + deliveryFeeAmt;

  const routing = await resolveDeviceSalesRouting(deviceKey, type, resolvedBranchId);
  const validPay =
    paymentMethod === "cash" || paymentMethod === "card" || paymentMethod === "transfer"
      ? paymentMethod
      : undefined;

  /**
   * Table-order, and any type whose device setting is «من شاشة الكاشير»,
   * stays unpaid. A payment method sent from POS must not mark it received.
   */
  const collectAtCashier =
    orderSource === "table_order" || routing.paymentAt === "cashier";
  const resolvedCardId = collectAtCashier
    ? null
    : parseOrderCardId(validPay, cardId);
  let initialStatus: "pending" | "preparing" | "paid" = "pending";
  if (orderSource === "table_order") {
    initialStatus = "pending";
  } else if (collectAtCashier) {
    initialStatus = routing.sendToKitchen ? "preparing" : "pending";
  } else if (routing.sendToKitchen) {
    initialStatus = "preparing";
  } else {
    initialStatus = validPay ? "paid" : "pending";
  }

  const paidImmediately = !collectAtCashier && Boolean(validPay);
  const paidNow = paidImmediately ? new Date() : null;

  const [order] = await db
    .insert(ordersTable)
    .values({
      orderNumber: generateOrderNumber(),
      type,
      status: initialStatus,
      branchId: resolvedBranchId,
      tableId: tableId ?? null,
      customerId: customerId ?? null,
      employeeId: employeeId ?? null,
      openedShiftId: openShift.id,
      subtotal: subtotal.toString(),
      tax: tax.toString(),
      discount: discountAmt.toString(),
      deliveryFee: deliveryFeeAmt.toString(),
      total: total.toString(),
      notes,
      source: orderSource,
      deliveryAddress,
      deliveryPhone,
      driverId:
        type === "delivery" && driverId != null && Number.isFinite(Number(driverId))
          ? Number(driverId)
          : null,
      paymentMethod: collectAtCashier ? null : validPay,
      cardId: resolvedCardId,
      collectAtCashier,
      paidAt: paidNow,
      paidShiftId: paidNow ? openShift.id : null,
    })
    .returning();

  // Insert items
  for (const item of itemsWithPrice) {
    await db.insert(orderItemsTable).values({
      orderId: order.id,
      menuItemId: item.menuItemId,
      quantity: item.quantity,
      unitPrice: item.unitPrice.toString(),
      totalPrice: (item.unitPrice * item.quantity).toString(),
      notes: item.notes,
      status: "pending",
    });
  }

  // Seat: غير واصل dine-in → occupied; واصل at create → available
  if (type === "dine_in" && tableId) {
    await syncRestaurantSeatFromOrders(tableId);
  }

  /** Persist phone + address into «أرقام التوصيل» (shared across all branches) */
  if (type === "delivery") {
    try {
      await upsertDeliveryContactFromOrder({
        phone: deliveryPhone,
        address: deliveryAddress,
      });
    } catch {
      /* order already saved — contact sync failure must not fail checkout */
    }
  }

  const full = await getOrderWithDetails(order.id);
  res.status(201).json(full);
});

// PUT /orders/:id
router.put("/:id", async (req, res) => {
  await ensureSalesDeviceColumns();
  const id = parseInt(req.params.id);
  const { discount, notes, items, deliveryFee } = req.body;

  const [existing] = await db.select().from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
  if (!existing) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const shiftErrPut = await requireOpenShiftForBranch(existing.branchId);
  if (shiftErrPut) {
    res.status(400).json({ error: shiftErrPut, message: shiftErrPut });
    return;
  }

  if (items) {
    await db.delete(orderItemsTable).where(eq(orderItemsTable.orderId, id));
    let subtotal = 0;
    for (const item of items) {
      const [menuItem] = await db.select().from(menuItemsTable).where(eq(menuItemsTable.id, item.menuItemId));
      if (!menuItem) continue;
      const unitPrice = parseFloat(menuItem.price);
      subtotal += unitPrice * item.quantity;
      await db.insert(orderItemsTable).values({
        orderId: id,
        menuItemId: item.menuItemId,
        quantity: item.quantity,
        unitPrice: unitPrice.toString(),
        totalPrice: (unitPrice * item.quantity).toString(),
        notes: item.notes,
        status: "pending",
      });
    }
    const discountAmt =
      discount !== undefined ? parseFloat(discount) || 0 : parseFloat(existing.discount ?? "0") || 0;
    let deliveryFeeAmt = parseFloat(existing.deliveryFee ?? "0") || 0;
    if (existing.type === "delivery") {
      if (deliveryFee != null && Number.isFinite(Number(deliveryFee))) {
        deliveryFeeAmt = Math.max(0, Number(deliveryFee));
      }
    } else {
      deliveryFeeAmt = 0;
    }
    const total = subtotal - discountAmt + deliveryFeeAmt;
    const editedAt = new Date();
    await db.update(ordersTable)
      .set({
        subtotal: subtotal.toString(),
        discount: discountAmt.toString(),
        deliveryFee: deliveryFeeAmt.toString(),
        total: total.toString(),
        notes,
        posEditedAt: editedAt,
        updatedAt: editedAt,
      })
      .where(eq(ordersTable.id, id));
  } else if (discount !== undefined || notes !== undefined || deliveryFee !== undefined) {
    const discountAmt =
      discount !== undefined ? parseFloat(discount) || 0 : parseFloat(existing.discount ?? "0") || 0;
    let deliveryFeeAmt = parseFloat(existing.deliveryFee ?? "0") || 0;
    if (existing.type === "delivery" && deliveryFee != null && Number.isFinite(Number(deliveryFee))) {
      deliveryFeeAmt = Math.max(0, Number(deliveryFee));
    }
    const subtotal = parseFloat(existing.subtotal) || 0;
    const total = subtotal - discountAmt + deliveryFeeAmt;
    const editedAt = new Date();
    await db
      .update(ordersTable)
      .set({
        discount: discountAmt.toString(),
        deliveryFee: deliveryFeeAmt.toString(),
        total: total.toString(),
        notes: notes !== undefined ? notes : existing.notes,
        posEditedAt: editedAt,
        updatedAt: editedAt,
      })
      .where(eq(ordersTable.id, id));
  }

  const full = await getOrderWithDetails(id);
  res.json(full);
});

// PATCH /orders/:id/status
router.patch("/:id/status", async (req, res) => {
  await ensureVaultColumns();
  const id = parseInt(req.params.id);
  const { status, paymentMethod, clearPayment, discount, cardId } = req.body;

  const [order] = await db.select().from(ordersTable).where(eq(ordersTable.id, id));
  if (!order) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const openShiftStatus = await getOpenShiftForBranch(order.branchId);
  if (!openShiftStatus) {
    const shiftErrStatus = await requireOpenShiftForBranch(order.branchId);
    res.status(400).json({
      error: shiftErrStatus || "لا توجد وردية مفتوحة",
      message: shiftErrStatus || "لا توجد وردية مفتوحة",
    });
    return;
  }

  const patch: Record<string, unknown> = { updatedAt: new Date() };

  if (clearPayment === true) {
    // Move invoice back to غير واصل (cashier unpaid board)
    patch.paymentMethod = null;
    patch.cardId = null;
    patch.collectAtCashier = true;
    patch.paidAt = null;
    patch.paidShiftId = null;
    if (typeof status === "string" && status) {
      patch.status = status;
    } else if (order.status === "paid" || order.status === "served") {
      // Keep kitchen-friendly open status when undoing a paid-only mark
      patch.status = "preparing";
    }
  } else {
    if (typeof status === "string" && status) patch.status = status;
    if (paymentMethod === "cash" || paymentMethod === "card" || paymentMethod === "transfer") {
      patch.paymentMethod = paymentMethod;
      patch.cardId = parseOrderCardId(paymentMethod, cardId);
      patch.collectAtCashier = false;
      // Collection counts on the CURRENT open shift (carryover unpaid → new shift)
      patch.paidAt = new Date();
      patch.paidShiftId = openShiftStatus.id;
    }
    // Allow cashier/POS to set invoice discount at collect time (keep signed totals for returns)
    if (discount !== undefined && discount !== null) {
      const subtotal = parseFloat(String(order.subtotal ?? "0")) || 0;
      const deliveryFeeAmt = parseFloat(String(order.deliveryFee ?? "0")) || 0;
      const taxAmt = parseFloat(String(order.tax ?? "0")) || 0;
      const discountAmt = Math.max(0, parseFloat(String(discount)) || 0);
      const capped =
        subtotal > 0 ? Math.min(discountAmt, subtotal) : discountAmt;
      patch.discount = capped.toString();
      patch.total = (subtotal - capped + deliveryFeeAmt + taxAmt).toString();
    }
  }

  await db.update(ordersTable).set(patch).where(eq(ordersTable.id, id));

  const nextStatus = String(patch.status ?? order.status);
  const nextPay =
    clearPayment === true
      ? null
      : paymentMethod === "cash" || paymentMethod === "card" || paymentMethod === "transfer"
        ? paymentMethod
        : order.paymentMethod;
  const paymentChanged =
    clearPayment === true ||
    paymentMethod === "cash" ||
    paymentMethod === "card" ||
    paymentMethod === "transfer";
  const seatRelevant =
    order.tableId != null &&
    order.type === "dine_in" &&
    (paymentChanged ||
      nextStatus === "cancelled" ||
      nextStatus === "paid" ||
      isOrderPaymentReceived({ paymentMethod: nextPay, status: nextStatus }) !==
        isOrderPaymentReceived(order));

  // Do NOT free seat on kitchen "served" alone — only payment / cancel sync
  if (seatRelevant) {
    await syncRestaurantSeatFromOrders(order.tableId);
  }

  const full = await getOrderWithDetails(id);
  res.json(full);
});

// POST /orders/:id/pay
router.post("/:id/pay", async (req, res) => {
  await ensureVaultColumns();
  const id = parseInt(req.params.id);
  const { paymentMethod, discount, cardId } = req.body;

  const [order] = await db.select().from(ordersTable).where(eq(ordersTable.id, id));
  if (!order) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const openShiftPay = await getOpenShiftForBranch(order.branchId);
  if (!openShiftPay) {
    const shiftErrPay = await requireOpenShiftForBranch(order.branchId);
    res.status(400).json({
      error: shiftErrPay || "لا توجد وردية مفتوحة",
      message: shiftErrPay || "لا توجد وردية مفتوحة",
    });
    return;
  }

  const discountAmt = discount !== undefined ? parseFloat(discount) : parseFloat(order.discount ?? "0");
  const subtotal = parseFloat(order.subtotal);
  const deliveryFeeAmt = parseFloat(order.deliveryFee ?? "0") || 0;
  const total = subtotal - discountAmt + deliveryFeeAmt;
  const resolvedCardId = parseOrderCardId(paymentMethod, cardId);
  const paidAt = new Date();

  await db.update(ordersTable)
    .set({
      status: "paid",
      paymentMethod,
      cardId: resolvedCardId,
      collectAtCashier: false,
      discount: discountAmt.toString(),
      total: total.toString(),
      paidAt,
      paidShiftId: openShiftPay.id,
      updatedAt: paidAt,
    })
    .where(eq(ordersTable.id, id));

  // واصل → sync seat (available if no other unpaid dine-in on this seat)
  if (order.tableId && order.type === "dine_in") {
    await syncRestaurantSeatFromOrders(order.tableId);
  }

  // Update customer stats
  if (order.customerId) {
    await db.update(customersTable).set({
      totalOrders: sql`total_orders + 1`,
      totalSpent: sql`total_spent + ${total}`,
      loyaltyPoints: sql`loyalty_points + ${Math.floor(total / 1000)}`,
    }).where(eq(customersTable.id, order.customerId));
  }

  const full = await getOrderWithDetails(id);
  res.json(full);
});

export default router;
