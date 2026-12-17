import { test } from "node:test";
import assert from "node:assert/strict";
import * as fc from "fast-check";
import { isDue, zoned, type Schedule } from "../server/automation.ts";
import { propertyOptions } from "./property.ts";

const instant = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2040, 11, 31, 23, 59, 59) }).map((ms) => new Date(ms));
const timeZone = fc.constantFrom("UTC", "Asia/Seoul", "America/New_York", "Europe/Berlin");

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
    fc.property(instant, timeZone, (at, tz) => {
      const z = zoned(at, tz);
      const due = base({ time: z.time, once: z.date });
      const stamp = `${z.date} ${z.time}`;
      assert.equal(isDue(due, at, tz), true);
      assert.equal(isDue({ ...due, lastRun: stamp }, at, tz), false, "not twice in the same minute");
      assert.equal(isDue({ ...due, lastRun: "1999-01-01 00:00" }, at, tz), true, "an older run does not block this minute");
      assert.equal(isDue({ ...due, once: "1999-01-01" }, at, tz), false, "a different date does not match");
      assert.equal(isDue(due, new Date(at.getTime() + 60_000), tz), false, "the next minute is not this schedule's minute");
    }),
    propertyOptions(200),
  );
});

test("property: disabled schedules and malformed times are never due", () => {
  const badTimes = ["", "x", "9:00", "09:0", "24:00", "24:60", "aa:bb", "09:000", "09:00x", " 09:00"];
  fc.assert(
    fc.property(instant, timeZone, fc.string({ maxLength: 20 }), (at, tz, suffix) => {
      const z = zoned(at, tz);
      assert.equal(isDue(base({ enabled: false, time: z.time, once: z.date }), at, tz), false);
      for (const bad of badTimes) assert.equal(isDue(base({ time: bad, once: z.date }), at, tz), false, `bad time ${JSON.stringify(bad)}`);
      // A leading non-digit guarantees the generated string cannot accidentally form a valid HH:MM.
      assert.equal(isDue(base({ time: `x${suffix}`, once: z.date }), at, tz), false);
    }),
    propertyOptions(200),
  );
});

test("property: weekday filter accepts only listed weekdays", () => {
  fc.assert(
    fc.property(instant, timeZone, fc.uniqueArray(fc.integer({ min: 0, max: 6 })), (at, tz, days) => {
      const z = zoned(at, tz);
      const schedule = base({ time: z.time, days });
      assert.equal(isDue(schedule, at, tz), days.length === 0 || days.includes(z.day));
    }),
    propertyOptions(200),
  );
});
