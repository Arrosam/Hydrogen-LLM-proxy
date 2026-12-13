/**
 * core/envelope/records.ts restates three core/ir constants because ARCH §1.1
 * lets core/envelope import core/ir types only. tsc enforces exact equality;
 * this asserts the runtime values are equal too.
 */
import { describe, expect, it } from "vitest";
import { ENVELOPE_IR_MIRROR } from "../src/core/envelope/records";
import { GENERATION_TURN_BYTES } from "../src/core/ir/content";
import { FAMILIES } from "../src/core/ir/params";
import { REPLAY_PROTOCOL } from "../src/core/ir/producer";

describe("envelope mirror of core/ir constants (ARCH §1.1)", () => {
  it("equals the core/ir runtime values", () => {
    expect({ ...ENVELOPE_IR_MIRROR, FAMILIES: [...ENVELOPE_IR_MIRROR.FAMILIES].sort() })
      .toEqual({ FAMILIES: [...FAMILIES].sort(), REPLAY_PROTOCOL, GENERATION_TURN_BYTES });
  });
});
