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

/**
 * Payment place for the active sale.
 * Uses this browser's device on any branch. If this branch has no row,
 * the only saved device still applies (دهوك follows a setting stored on زاخو).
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
  const onBranch = (row: DevicePrinter) =>
    bid == null || row.branchId == null || Number(row.branchId) === bid;

  const own = list.filter((row) => row.deviceKey === deviceKey && row.isActive !== false);
  const ownRow = own.find(onBranch) ?? own[0];
  if (ownRow) return paymentPlaceForOrderType(ownRow, orderType);

  const here = list.filter((row) => row.isActive !== false && onBranch(row));
  if (here.length === 1) return paymentPlaceForOrderType(here[0], orderType);

  // Selling on a branch that has no device row yet (دهوك while the only
  // saved «طاولة → كاشير» row belongs to زاخو) still follows that setting.
  const active = list.filter((row) => row.isActive !== false);
  if (active.length === 1) return paymentPlaceForOrderType(active[0], orderType);
  return "pos";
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
