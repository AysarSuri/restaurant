import { useMemo } from "react";
import {
  getGetDevicePrintersQueryKey,
  useGetDevicePrinters,
  type DevicePrinter,
} from "@workspace/api-client-react";
import { getOrCreateDeviceKey } from "@/lib/device-id";

/** Shared with Settings + virtual pad hosts so toggles apply immediately. */
export const DEVICE_PRINTERS_QUERY_KEY = [
  ...getGetDevicePrintersQueryKey(),
  "all-devices",
] as const;

export const DEVICE_PRINTERS_REQUEST = {
  headers: { "x-branch-id": "all" },
} as const;

/**
 * Resolve the thermal printer for this browser device, preferring the row
 * that matches the active branch (Settings → Printers · branch + device).
 */
export function resolveDevicePrinter(
  printers: DevicePrinter[] | null | undefined,
  deviceKey: string,
  branchId?: number | "all" | null
): DevicePrinter | null {
  const list = printers ?? [];
  const forDevice = list.filter((p) => p.deviceKey === deviceKey);
  if (forDevice.length === 0) return null;

  const active = forDevice.filter((p) => p.isActive !== false);
  const pool = active.length > 0 ? active : forDevice;
  const bid = typeof branchId === "number" ? branchId : null;

  if (bid != null) {
    const byBranch = pool.find((p) => p.branchId === bid);
    if (byBranch) return byBranch;
  }

  return pool[0] ?? null;
}

export type SalesOrderType = "dine_in" | "takeaway" | "delivery";
export type SalesPaymentPlace = "pos" | "cashier";

/** Where this order type collects the received amount, from a device row. */
export function paymentPlaceForOrderType(
  row: Pick<
    DevicePrinter,
    | "salesPaymentAt"
    | "salesPaymentAtDineIn"
    | "salesPaymentAtTakeaway"
    | "salesPaymentAtDelivery"
  >,
  orderType: SalesOrderType
): SalesPaymentPlace {
  const legacy = row.salesPaymentAt === "cashier" ? "cashier" : "pos";
  const byType =
    orderType === "takeaway"
      ? row.salesPaymentAtTakeaway
      : orderType === "delivery"
        ? row.salesPaymentAtDelivery
        : row.salesPaymentAtDineIn;
  if (byType == null || String(byType).trim() === "") return legacy;
  return String(byType).trim().toLowerCase() === "cashier" ? "cashier" : "pos";
}

export type BranchSalesOptions = {
  salesPaymentAt: SalesPaymentPlace;
  salesPaymentAtDineIn: SalesPaymentPlace;
  salesPaymentAtTakeaway: SalesPaymentPlace;
  salesPaymentAtDelivery: SalesPaymentPlace;
  salesSendToKitchen: boolean;
};

function salesPlace(value: unknown): SalesPaymentPlace {
  return String(value ?? "").trim().toLowerCase() === "cashier" ? "cashier" : "pos";
}

/** Sales options saved for this device on this branch only. */
export function salesOptionsForBranch(
  row: DevicePrinter | null | undefined,
  branchId: number | "all" | null | undefined
): BranchSalesOptions | null {
  if (!row) return null;
  const bid =
    branchId == null || branchId === "all" || !Number.isFinite(Number(branchId))
      ? null
      : Number(branchId);
  if (bid == null) return null;
  const hit = row.salesByBranch?.[String(bid)];
  if (hit) {
    const legacy = salesPlace(hit.salesPaymentAt);
    return {
      salesPaymentAt: salesPlace(hit.salesPaymentAtDineIn ?? legacy),
      salesPaymentAtDineIn: salesPlace(hit.salesPaymentAtDineIn ?? legacy),
      salesPaymentAtTakeaway: salesPlace(hit.salesPaymentAtTakeaway ?? legacy),
      salesPaymentAtDelivery: salesPlace(hit.salesPaymentAtDelivery ?? legacy),
      salesSendToKitchen: hit.salesSendToKitchen !== false,
    };
  }
  if (Number(row.branchId) === bid) {
    const legacy = salesPlace(row.salesPaymentAt);
    return {
      salesPaymentAt: salesPlace(row.salesPaymentAtDineIn ?? legacy),
      salesPaymentAtDineIn: salesPlace(row.salesPaymentAtDineIn ?? legacy),
      salesPaymentAtTakeaway: salesPlace(row.salesPaymentAtTakeaway ?? legacy),
      salesPaymentAtDelivery: salesPlace(row.salesPaymentAtDelivery ?? legacy),
      salesSendToKitchen: row.salesSendToKitchen !== false,
    };
  }
  return null;
}

/**
 * Payment place for the active sale.
 * A row saved for this branch wins. Otherwise the device's own saved
 * طاولة / سفري / توصيل choice is used, so «من شاشة الكاشير» is not dropped
 * when the device row's branch differs from the branch selected on POS.
 */
export function resolveSalesPaymentPlace(
  printers: DevicePrinter[] | null | undefined,
  deviceKey: string,
  branchId: number | "all" | null | undefined,
  orderType: SalesOrderType
): SalesPaymentPlace {
  const list = Array.isArray(printers) ? printers : [];
  const bid =
    branchId == null || branchId === "all" || !Number.isFinite(Number(branchId))
      ? null
      : Number(branchId);
  if (bid == null) return "pos";

  const own = list.find((row) => row.deviceKey === deviceKey && row.isActive !== false);
  const ownOptions = salesOptionsForBranch(own, bid);
  if (ownOptions) return paymentPlaceForOrderType(ownOptions, orderType);
  if (own) return paymentPlaceForOrderType(own, orderType);

  const here = list.filter(
    (row) => row.isActive !== false && salesOptionsForBranch(row, bid) != null
  );
  if (here.length === 1) {
    const only = salesOptionsForBranch(here[0], bid);
    if (only) return paymentPlaceForOrderType(only, orderType);
  }
  const active = list.filter((row) => row.isActive !== false);
  if (active.length === 1) return paymentPlaceForOrderType(active[0], orderType);
  return "pos";
}

/** Kitchen flag for the selected branch. Null when this branch has no saved sales row. */
export function resolveSalesSendToKitchen(
  printers: DevicePrinter[] | null | undefined,
  deviceKey: string,
  branchId: number | "all" | null | undefined
): boolean | null {
  const list = Array.isArray(printers) ? printers : [];
  const bid =
    branchId == null || branchId === "all" || !Number.isFinite(Number(branchId))
      ? null
      : Number(branchId);
  if (bid == null) return null;
  const own = list.find((row) => row.deviceKey === deviceKey && row.isActive !== false);
  const ownOptions = salesOptionsForBranch(own, bid);
  if (ownOptions) return ownOptions.salesSendToKitchen;
  if (own) return own.salesSendToKitchen !== false;
  const here = list.filter(
    (row) => row.isActive !== false && salesOptionsForBranch(row, bid) != null
  );
  if (here.length === 1) {
    return salesOptionsForBranch(here[0], bid)?.salesSendToKitchen ?? null;
  }
  const active = list.filter((row) => row.isActive !== false);
  if (active.length === 1) return active[0].salesSendToKitchen !== false;
  return null;
}

/** A4 printer name from Settings → Printers for this device (A4 reports only). */
export function useDeviceA4PrinterName(branchId?: number | "all" | null) {
  const deviceKey = useMemo(() => getOrCreateDeviceKey(), []);
  const { data: printers } = useGetDevicePrinters({
    query: { queryKey: DEVICE_PRINTERS_QUERY_KEY },
    request: DEVICE_PRINTERS_REQUEST,
  });
  return useMemo(() => {
    const row = resolveDevicePrinter(printers, deviceKey, branchId ?? null);
    return row?.a4PrinterName?.trim() || null;
  }, [printers, deviceKey, branchId]);
}
