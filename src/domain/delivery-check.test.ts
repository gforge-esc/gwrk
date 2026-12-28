/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import { buildHarvestDeliveryReceipt } from "./delivery-check.js";

describe("buildHarvestDeliveryReceipt (055 FR-003)", () => {
  it("separates SHIPPED from PENDING_DELIVERY_CHECK with an explicit prompt", () => {
    const receipt = buildHarvestDeliveryReceipt({
      featureId: "055-uninterrupted-ship-harvest-delivery",
      prUrl: "https://github.com/gforge-esc/gwrk/pull/321",
      notableFindings: ["Added token budget guard."],
    });
    expect(receipt.shippingStatus).toBe("SHIPPED");
    expect(receipt.deliveryStatus).toBe("PENDING_DELIVERY_CHECK");
    expect(receipt.nextCheckPrompt).toContain(
      "055-uninterrupted-ship-harvest-delivery",
    );
    expect(receipt.prUrl).toBe("https://github.com/gforge-esc/gwrk/pull/321");
  });

  it("allows custom verified delivery status without conflating shipping", () => {
    const receipt = buildHarvestDeliveryReceipt({
      featureId: "054-feature-implementation-report",
      deliveryStatus: "DELIVERED",
    });
    expect(receipt.shippingStatus).toBe("SHIPPED");
    expect(receipt.deliveryStatus).toBe("DELIVERED");
  });
});
