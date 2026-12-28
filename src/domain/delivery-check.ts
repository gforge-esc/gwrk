/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

export type ShippingStatus = "SHIPPED";
export type DeliveryStatus =
  | "PENDING_DELIVERY_CHECK"
  | "DELIVERED"
  | "NOT_DELIVERED";

export interface HarvestDeliveryReceiptInput {
  featureId: string;
  prUrl?: string;
  deliveryStatus?: DeliveryStatus;
  notableFindings?: readonly string[];
}

export interface HarvestDeliveryReceipt {
  featureId: string;
  shippingStatus: ShippingStatus;
  deliveryStatus: DeliveryStatus;
  nextCheckPrompt: string;
  prUrl?: string;
  notableFindings: string[];
}

/**
 * Separate Shipping (PR merged and trunk reconciled) from real Delivery verification (Spec 055).
 */
export function buildHarvestDeliveryReceipt(
  input: HarvestDeliveryReceiptInput,
): HarvestDeliveryReceipt {
  const deliveryStatus: DeliveryStatus =
    input.deliveryStatus ?? "PENDING_DELIVERY_CHECK";
  const nextCheckPrompt =
    deliveryStatus === "DELIVERED"
      ? `Delivery verified for ${input.featureId}.`
      : `Verify real user outcomes for ${input.featureId} against its spec acceptance criteria before marking delivered.`;

  return {
    featureId: input.featureId,
    shippingStatus: "SHIPPED",
    deliveryStatus,
    nextCheckPrompt,
    ...(input.prUrl ? { prUrl: input.prUrl } : {}),
    notableFindings: [...(input.notableFindings ?? [])],
  };
}
