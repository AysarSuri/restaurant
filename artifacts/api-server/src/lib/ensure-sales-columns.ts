import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { logger } from "./logger";

/** Bump when new ALTER COLUMN blocks are added so they run after hot reload / redeploy. */
const ENSURE_VERSION = 9;
let ensuredVersion = 0;
let ensurePromise: Promise<void> | null = null;

/** Idempotent column adds for per-device sales routing. */
export async function ensureSalesDeviceColumns() {
  if (ensuredVersion >= ENSURE_VERSION && ensurePromise) {
    return ensurePromise;
  }
  ensuredVersion = ENSURE_VERSION;
  ensurePromise = (async () => {
      try {
        await db.execute(sql`
          ALTER TABLE device_printers
          ADD COLUMN IF NOT EXISTS sales_payment_at text NOT NULL DEFAULT 'pos'
        `);
        await db.execute(sql`
          ALTER TABLE device_printers
          ADD COLUMN IF NOT EXISTS sales_payment_at_dine_in text NOT NULL DEFAULT 'pos'
        `);
        await db.execute(sql`
          ALTER TABLE device_printers
          ADD COLUMN IF NOT EXISTS sales_payment_at_takeaway text NOT NULL DEFAULT 'pos'
        `);
        await db.execute(sql`
          ALTER TABLE device_printers
          ADD COLUMN IF NOT EXISTS sales_payment_at_delivery text NOT NULL DEFAULT 'pos'
        `);
        // One-time-ish backfill from legacy sales_payment_at when still at default
        await db.execute(sql`
          UPDATE device_printers
          SET
            sales_payment_at_dine_in = sales_payment_at,
            sales_payment_at_takeaway = sales_payment_at,
            sales_payment_at_delivery = sales_payment_at
          WHERE sales_payment_at = 'cashier'
            AND sales_payment_at_dine_in = 'pos'
            AND sales_payment_at_takeaway = 'pos'
            AND sales_payment_at_delivery = 'pos'
        `);
        await db.execute(sql`
          ALTER TABLE device_printers
          ADD COLUMN IF NOT EXISTS sales_send_to_kitchen boolean NOT NULL DEFAULT true
        `);
        await db.execute(sql`
          ALTER TABLE device_printers
          ADD COLUMN IF NOT EXISTS forms_fullscreen boolean NOT NULL DEFAULT false
        `);
        await db.execute(sql`
          ALTER TABLE device_printers
          ADD COLUMN IF NOT EXISTS virtual_numeric_keypad boolean NOT NULL DEFAULT false
        `);
        await db.execute(sql`
          ALTER TABLE device_printers
          ADD COLUMN IF NOT EXISTS virtual_keyboard boolean NOT NULL DEFAULT false
        `);
        await db.execute(sql`
          ALTER TABLE device_printers
          ADD COLUMN IF NOT EXISTS a4_printer_name text NOT NULL DEFAULT ''
        `);
        await db.execute(sql`
          ALTER TABLE device_printers
          ADD COLUMN IF NOT EXISTS click_sound boolean NOT NULL DEFAULT false
        `);
        await db.execute(sql`
          ALTER TABLE orders
          ADD COLUMN IF NOT EXISTS collect_at_cashier boolean NOT NULL DEFAULT false
        `);
        await db.execute(sql`
          ALTER TABLE orders
          ADD COLUMN IF NOT EXISTS pos_edited_at timestamp
        `);
        await db.execute(sql`
          ALTER TABLE orders
          ADD COLUMN IF NOT EXISTS source text
        `);
        await db.execute(sql`
          ALTER TABLE app_settings
          ADD COLUMN IF NOT EXISTS delivery_fee numeric(12, 2) NOT NULL DEFAULT 0
        `);
        await db.execute(sql`
          ALTER TABLE app_settings
          ADD COLUMN IF NOT EXISTS delivery_require_driver boolean NOT NULL DEFAULT true
        `);
        await db.execute(sql`
          ALTER TABLE app_settings
          ADD COLUMN IF NOT EXISTS delivery_require_phone boolean NOT NULL DEFAULT true
        `);
        await db.execute(sql`
          ALTER TABLE app_settings
          ADD COLUMN IF NOT EXISTS delivery_require_address boolean NOT NULL DEFAULT true
        `);
        await db.execute(sql`
          ALTER TABLE app_settings
          ADD COLUMN IF NOT EXISTS receipt_footer text NOT NULL DEFAULT 'شكراً لزيارتكم · نتمنى لكم وجبة شهية'
        `);
        await db.execute(sql`
          ALTER TABLE orders
          ADD COLUMN IF NOT EXISTS delivery_fee numeric(12, 2) NOT NULL DEFAULT 0
        `);
        await db.execute(sql`
          CREATE TABLE IF NOT EXISTS drivers (
            id serial PRIMARY KEY,
            name text NOT NULL,
            phone text,
            vehicle_info text,
            branch_id integer REFERENCES branches(id) ON DELETE SET NULL,
            is_active boolean NOT NULL DEFAULT true,
            notes text,
            created_at timestamp NOT NULL DEFAULT now(),
            updated_at timestamp NOT NULL DEFAULT now()
          )
        `);
        await db.execute(sql`
          ALTER TABLE orders
          ADD COLUMN IF NOT EXISTS driver_id integer REFERENCES drivers(id) ON DELETE SET NULL
        `);
        await db.execute(sql`
          ALTER TABLE shifts
          ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'morning'
        `);
        await db.execute(sql`
          ALTER TABLE shifts
          ADD COLUMN IF NOT EXISTS opened_at timestamp NOT NULL DEFAULT now()
        `);
        await db.execute(sql`
          ALTER TABLE shifts
          ADD COLUMN IF NOT EXISTS closed_at timestamp
        `);
        // Shift accounting: creation shift vs collection shift (غير واصل → وردية جديدة)
        await db.execute(sql`
          ALTER TABLE orders
          ADD COLUMN IF NOT EXISTS opened_shift_id integer REFERENCES shifts(id) ON DELETE SET NULL
        `);
        await db.execute(sql`
          ALTER TABLE orders
          ADD COLUMN IF NOT EXISTS paid_at timestamp
        `);
        await db.execute(sql`
          ALTER TABLE orders
          ADD COLUMN IF NOT EXISTS paid_shift_id integer REFERENCES shifts(id) ON DELETE SET NULL
        `);
        // Backfill opened_shift_id from historical created_at window
        await db.execute(sql`
          UPDATE orders o
          SET opened_shift_id = (
            SELECT s.id
            FROM shifts s
            WHERE s.branch_id = o.branch_id
              AND o.created_at >= s.opened_at
              AND o.created_at < coalesce(s.closed_at, now())
            ORDER BY s.opened_at DESC
            LIMIT 1
          )
          WHERE o.opened_shift_id IS NULL
            AND o.branch_id IS NOT NULL
        `);
        // Backfill paid_* for already-received invoices (keep historical attribution by creation shift)
        await db.execute(sql`
          UPDATE orders
          SET
            paid_at = coalesce(paid_at, updated_at, created_at),
            paid_shift_id = coalesce(paid_shift_id, opened_shift_id)
          WHERE status <> 'cancelled'
            AND (
              payment_method IS NOT NULL
              OR status = 'paid'
            )
            AND (paid_shift_id IS NULL OR paid_at IS NULL)
        `);
        // Sales options (kitchen + payment source) are stored per device and branch.
        await db.execute(sql`
          CREATE TABLE IF NOT EXISTS device_branch_sales (
            id serial PRIMARY KEY,
            device_key text NOT NULL,
            branch_id integer NOT NULL,
            sales_payment_at text NOT NULL DEFAULT 'pos',
            sales_payment_at_dine_in text NOT NULL DEFAULT 'pos',
            sales_payment_at_takeaway text NOT NULL DEFAULT 'pos',
            sales_payment_at_delivery text NOT NULL DEFAULT 'pos',
            sales_send_to_kitchen boolean NOT NULL DEFAULT true,
            updated_at timestamp NOT NULL DEFAULT now(),
            UNIQUE (device_key, branch_id)
          )
        `);
        await db.execute(sql`
          INSERT INTO device_branch_sales (
            device_key,
            branch_id,
            sales_payment_at,
            sales_payment_at_dine_in,
            sales_payment_at_takeaway,
            sales_payment_at_delivery,
            sales_send_to_kitchen,
            updated_at
          )
          SELECT
            device_key,
            branch_id,
            COALESCE(sales_payment_at, 'pos'),
            COALESCE(sales_payment_at_dine_in, sales_payment_at, 'pos'),
            COALESCE(sales_payment_at_takeaway, sales_payment_at, 'pos'),
            COALESCE(sales_payment_at_delivery, sales_payment_at, 'pos'),
            COALESCE(sales_send_to_kitchen, true),
            NOW()
          FROM device_printers
          WHERE branch_id IS NOT NULL
          ON CONFLICT (device_key, branch_id) DO NOTHING
        `);
        // Per-type columns were added as 'pos' and hid an older «كاشير» choice
        // stored only in sales_payment_at. Restore table collection to cashier.
        await db.execute(sql`
          UPDATE device_printers
          SET sales_payment_at_dine_in = 'cashier'
          WHERE lower(coalesce(sales_payment_at, '')) = 'cashier'
            AND lower(coalesce(sales_payment_at_dine_in, 'pos')) = 'pos'
        `);
        await db.execute(sql`
          UPDATE device_branch_sales
          SET
            sales_payment_at_dine_in = 'cashier',
            sales_payment_at = 'cashier'
          WHERE lower(coalesce(sales_payment_at, '')) = 'cashier'
            AND lower(coalesce(sales_payment_at_dine_in, 'pos')) = 'pos'
        `);
        await db.execute(sql`
          UPDATE device_branch_sales s
          SET
            sales_payment_at_dine_in = 'cashier',
            sales_payment_at = CASE
              WHEN lower(coalesce(s.sales_payment_at, '')) = 'pos' THEN 'cashier'
              ELSE s.sales_payment_at
            END
          FROM device_printers p
          WHERE p.device_key = s.device_key
            AND p.branch_id IS NOT DISTINCT FROM s.branch_id
            AND lower(coalesce(p.sales_payment_at_dine_in, '')) = 'cashier'
            AND lower(coalesce(s.sales_payment_at_dine_in, 'pos')) = 'pos'
        `);
      } catch (err) {
        ensurePromise = null;
        ensuredVersion = 0;
        // Empty DB / missing tables: schema push handles create; don't crash the process.
        logger.warn({ err }, "Failed ensuring sales device columns (will retry after schema is ready)");
      }
    })();
  return ensurePromise;
}

export type DeviceBranchSalesRow = {
  deviceKey: string;
  branchId: number;
  salesPaymentAt: "pos" | "cashier";
  salesPaymentAtDineIn: "pos" | "cashier";
  salesPaymentAtTakeaway: "pos" | "cashier";
  salesPaymentAtDelivery: "pos" | "cashier";
  salesSendToKitchen: boolean;
};

function asSalesPlace(value: unknown): "pos" | "cashier" {
  return String(value ?? "").trim().toLowerCase() === "cashier" ? "cashier" : "pos";
}

function rowsOf<T>(result: unknown): T[] {
  const wrapped = (result as { rows?: T[] }).rows;
  if (Array.isArray(wrapped)) return wrapped;
  return Array.isArray(result) ? (result as T[]) : [];
}

export async function listDeviceBranchSales(): Promise<DeviceBranchSalesRow[]> {
  await ensureSalesDeviceColumns();
  const result = await db.execute(sql`
    SELECT
      device_key AS "deviceKey",
      branch_id AS "branchId",
      sales_payment_at AS "salesPaymentAt",
      sales_payment_at_dine_in AS "salesPaymentAtDineIn",
      sales_payment_at_takeaway AS "salesPaymentAtTakeaway",
      sales_payment_at_delivery AS "salesPaymentAtDelivery",
      sales_send_to_kitchen AS "salesSendToKitchen"
    FROM device_branch_sales
  `);
  return rowsOf<{
    deviceKey: string;
    branchId: number;
    salesPaymentAt: string;
    salesPaymentAtDineIn: string;
    salesPaymentAtTakeaway: string;
    salesPaymentAtDelivery: string;
    salesSendToKitchen: boolean | null;
  }>(result).map((row) => ({
    deviceKey: String(row.deviceKey ?? ""),
    branchId: Number(row.branchId),
    salesPaymentAt: asSalesPlace(row.salesPaymentAt),
    salesPaymentAtDineIn: asSalesPlace(row.salesPaymentAtDineIn ?? row.salesPaymentAt),
    salesPaymentAtTakeaway: asSalesPlace(row.salesPaymentAtTakeaway ?? row.salesPaymentAt),
    salesPaymentAtDelivery: asSalesPlace(row.salesPaymentAtDelivery ?? row.salesPaymentAt),
    salesSendToKitchen: row.salesSendToKitchen !== false,
  }));
}

export async function upsertDeviceBranchSales(input: DeviceBranchSalesRow) {
  await ensureSalesDeviceColumns();
  const deviceKey = String(input.deviceKey ?? "").trim();
  const branchId = Number(input.branchId);
  if (!deviceKey || !Number.isFinite(branchId)) return;
  await db.execute(sql`
    INSERT INTO device_branch_sales (
      device_key,
      branch_id,
      sales_payment_at,
      sales_payment_at_dine_in,
      sales_payment_at_takeaway,
      sales_payment_at_delivery,
      sales_send_to_kitchen,
      updated_at
    )
    VALUES (
      ${deviceKey},
      ${branchId},
      ${input.salesPaymentAt},
      ${input.salesPaymentAtDineIn},
      ${input.salesPaymentAtTakeaway},
      ${input.salesPaymentAtDelivery},
      ${input.salesSendToKitchen},
      NOW()
    )
    ON CONFLICT (device_key, branch_id) DO UPDATE SET
      sales_payment_at = EXCLUDED.sales_payment_at,
      sales_payment_at_dine_in = EXCLUDED.sales_payment_at_dine_in,
      sales_payment_at_takeaway = EXCLUDED.sales_payment_at_takeaway,
      sales_payment_at_delivery = EXCLUDED.sales_payment_at_delivery,
      sales_send_to_kitchen = EXCLUDED.sales_send_to_kitchen,
      updated_at = NOW()
  `);
}
