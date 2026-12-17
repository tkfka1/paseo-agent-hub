import { test } from "node:test";
import assert from "node:assert/strict";
import * as fc from "fast-check";
import { isDue, zoned, type Schedule } from "../server/automation.ts";

const instant = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2040, 11, 31, 23, 59, 59) }).map((ms) => new Date(ms));

const base = (patch: Partial<Schedule> = {}): Schedule => ({
  id: "s",
  enabled: true,
  agent: "h:a",
  text: "보고해",
  time: "09:00",
  days: [],
  mode: "queue",
  ...patch,
});

test("property: a schedule is due at most once per minute and only at its own local minute", () => {
  fc.assert(
    fc.property(instant, (at) => {
      const z = zoned(at, "UTC");
      const due = base({ time: z.time, once: z.date });
      const stamp = `${z.date} ${z.time}`;
      assert.equal(isDue(due, at, "UTC"), true);
      assert.equal(isDue({ ...due, lastRun: stamp }, at, "UTC"), false, "not twice in the same minute");
      assert.equal(isDue({ ...due, lastRun: "1999-01-01 00:00" }, at, "UTC"), true, "an older run does not block this minute");
      assert.equal(isDue({ ...due, once: "1999-01-01" }, at, "UTC"), false, "a different date does not match");
    }),
    { numRuns: 200 },
  );
});

test("property: disabled schedules and malformed times are never due", () => {
  fc.assert(
    fc.property(
      instant,
      fc.string({ maxLength: 20 }),
      fc.constantFrom("", "x", "9:00", "09:0", "24:00", "aa:bb"),
      (at, suffix, bad) => {
        const z = zoned(at, "UTC");
        assert.equal(isDue(base({ enabled: false, time: z.time, once: z.date }), at, "UTC"), false);
        assert.equal(isDue(base({ time: `${bad}${suffix}`, once: z.date }), at, "UTC"), false);
      },
    ),
    { numRuns: 300 },
  );
});

test("property: weekday filter accepts only listed weekdays", () => {
  fc.assert(
    fc.property(
      instant,
      fc.uniqueArray(fc.integer({ min: 0, max: 6 })),
      (at, days) => {
        const z = zoned(at, "UTC");
        const schedule = base({ time: z.time, days });
        assert.equal(isDue(schedule, at, "UTC"), days.length === 0 || days.includes(z.day));
      },
    ),
    { numRuns: 200 },
  );
});
